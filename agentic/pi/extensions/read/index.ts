import { resolveReadSymbol, missingPathMessage } from "./navigation.ts";
import { readRemote } from "./remote.ts";
import { readToolRenderers } from "../_tool-display/catalog.ts";
/**
 * Index-backed `read` tool extension.
 *
 * Normal reads use outlines; explicit byte ranges provide bounded batches:
 *   1. Small file (≤ SMALL_FILE_LINES, no symbol) → verbatim
 *   2. Moderate file (no symbol)                  → outline (module doc +
 *      one line per symbol with signature & doc-first-line)
 *   3. `symbol` set                               → body of that symbol
 *      using line_start..line_end from the index. Supports "Class.method".
 * Very large text files are refused unless offset/limit request a bounded byte range;
 * all text responses have a separate hard output cap.
 *
 * Outline + symbol ranges come from the shared SQLite index in
 * `~/.pi/index/<repo-id>/index.db`, which is also used by the `search`
 * extension. The index is incrementally refreshed for the target file on
 * every call, so edits are picked up without a full rebuild.
 *
 * Beyond plain-text source, `read` also handles:
 *   • Images (JPEG, PNG, GIF, WebP, HEIC/HEIF) → returned as image content; HEIC/HEIF
 *     is converted to an orientation-corrected JPEG first.
 *   • Documents (PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP) → converted to Markdown via the
 *     `docling` CLI, then rendered through the same outline/symbol pipeline.
 *   • URLs (http/https) → downloaded and converted to Markdown via docling,
 *     so a single tool reads local files, documents, and web pages alike.
 * Both conversions are cached on disk keyed by content/URL so repeat reads
 * skip docling entirely.
 */

import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	type AgentToolResult,
	type ExtensionAPI,
	formatDimensionNote,
	resizeImage,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { convertHeicToJpeg, isHeifImage } from "./heic.js";

// ---------------------------------------------------------------------------
// DOCX comment extraction
// ---------------------------------------------------------------------------

/**
 * Read a specific entry from a DOCX (ZIP) file.
 * Returns the uncompressed content as a string, or null if not found.
 */
async function readDocxZipEntry(docxPath: string, entryName: string): Promise<string | null> {
	// Use unzip -p to extract a specific file to stdout
	const { exec } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const execAsync = promisify(exec);

	try {
		const { stdout } = await execAsync(`unzip -p "${docxPath}" "${entryName}" 2>/dev/null`);
		return stdout;
	} catch {
		return null;
	}
}

interface DocxComment {
	id: string;
	author: string;
	initials: string;
	date: string;
	text: string;
	anchorText?: string; // Text between commentRangeStart/End in document.xml
}

interface DocxCommentWithAnchor extends DocxComment {
	anchorText: string;
}

/**
 * Extract inline comments from a DOCX file.
 * Parses word/comments.xml to get comment metadata and text.
 */
async function extractDocxComments(docxPath: string): Promise<DocxComment[]> {
	const commentsXml = await readDocxZipEntry(docxPath, "word/comments.xml");
	if (!commentsXml) return [];

	const comments: DocxComment[] = [];

	// Parse XML using regex-based extraction (avoiding dependencies)
	// Match comment elements: <w:comment w:id="..." w:author="..." w:date="..." w:initials="...">...</w:comment>
	const commentRegex = /<w:comment\s+([^>]+)>([\s\S]*?)<\/w:comment>/g;

	let match;
	while ((match = commentRegex.exec(commentsXml)) !== null) {
		const [, attrs, content] = match;

		// Extract attributes
		const idMatch = attrs.match(/w:id="([^"]+)"/);
		const authorMatch = attrs.match(/w:author="([^"]+)"/);
		const dateMatch = attrs.match(/w:date="([^"]+)"/);
		const initialsMatch = attrs.match(/w:initials="([^"]+)"/);

		if (!idMatch || !authorMatch || !dateMatch) continue;

		// Extract text from <w:t> elements within the comment
		const textRegex = /<w:t[^>]*>([\s\S]*?)<\/w:t>/g;
		const textParts: string[] = [];
		let textMatch;
		while ((textMatch = textRegex.exec(content)) !== null) {
			textParts.push(textMatch[1]);
		}

		comments.push({
			id: idMatch[1],
			author: authorMatch[1],
			date: dateMatch[1],
			initials: initialsMatch ? initialsMatch[1] : "",
			text: textParts.join(" ").trim(),
		});
	}

	return comments;
}

/**
 * Extract comment anchor text from document.xml using commentRangeStart/End markers.
 * Returns a map of comment ID to the text the comment references.
 */
async function extractDocxCommentAnchors(docxPath: string, comments: DocxComment[]): Promise<Map<string, string>> {
	const docXml = await readDocxZipEntry(docxPath, "word/document.xml");
	if (!docXml) return new Map();

	const anchorMap = new Map<string, string>();

	for (const comment of comments) {
		// Find the text between commentRangeStart and commentRangeEnd for this comment id
		const rangeRegex = new RegExp(
			`<w:commentRangeStart\\s+w:id="${comment.id}"\\s*/>([\\s\\S]*?)<w:commentRangeEnd\\s+w:id="${comment.id}"\\s*/>`,
			"g"
		);
		const rangeMatch = docXml.match(rangeRegex);

		if (rangeMatch) {
			// Extract text from <w:t> elements between the markers
			const textRegex = /<w:t[^>]*>([\s\S]*?)<\/w:t>/g;
			const textParts: string[] = [];
			let textMatch;
			while ((textMatch = textRegex.exec(rangeMatch[0])) !== null) {
				textParts.push(textMatch[1]);
			}
			const anchorText = textParts.join(" ").trim();
			if (anchorText) {
				anchorMap.set(comment.id, anchorText);
			}
		}
	}

	return anchorMap;
}

/**
 * Inject DOCX comments into markdown content.
 * Comments are inserted inline after the text they reference.
 */
function injectDocxCommentsIntoMarkdown(markdown: string, comments: DocxComment[], anchorMap: Map<string, string>): string {
	if (comments.length === 0) return markdown;

	// Build comments with anchor text
	const commentsWithAnchors: DocxCommentWithAnchor[] = comments
		.filter(c => anchorMap.has(c.id))
		.map(c => ({ ...c, anchorText: anchorMap.get(c.id)! }));

	// If we have comments with anchor text, inject them after matching text
	let result = markdown;
	const processedCommentIds = new Set<string>();

	// Sort comments by anchor text length (longest first) to avoid substring matching issues
	commentsWithAnchors.sort((a, b) => b.anchorText.length - a.anchorText.length);

	for (const comment of commentsWithAnchors) {
		// Escape special regex characters in the anchor text
		const escapedText = comment.anchorText
			.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
			.replace(/\s+/g, "\\s+");

		// Find the text in the markdown and inject comments after it
		const regex = new RegExp(`(${escapedText})`, "i");
		const match = result.match(regex);

		if (match && match.index !== undefined) {
			// Format comment
			const commentBlock = `> 💬 **${comment.author}** (${new Date(comment.date).toLocaleDateString()}): ${comment.text}`;

			const injectionPoint = match.index + match[0].length;
			result = result.slice(0, injectionPoint) + "\n\n" + commentBlock + "\n" + result.slice(injectionPoint);
			processedCommentIds.add(comment.id);
		}
	}

	// If there are unmatched comments (no anchor found), append them at the end
	const unmatchedComments = comments.filter(c => !processedCommentIds.has(c.id));

	if (unmatchedComments.length > 0) {
		const appendSection = "\n\n---\n\n## Review Comments\n\n" +
			unmatchedComments
				.map(c => `> 💬 **${c.author}** (${new Date(c.date).toLocaleDateString()}): ${c.text}`)
				.join("\n\n");
		result += appendSection;
	}

	return result;
}

// ---------------------------------------------------------------------------
// Resolve sibling modules via jiti
// ---------------------------------------------------------------------------

let outlineModule: typeof import("../_outliner/outliner.js") | null = null;
let indexStoreModule: typeof import("../search/index-store.js") | null = null;

async function loadModules() {
	if (outlineModule && indexStoreModule) {
		return { outliner: outlineModule, indexStore: indexStoreModule };
	}
	const jiti = await import("jiti").then((m) => m.createJiti(import.meta.url, { moduleCache: false }));
	if (!outlineModule) {
		outlineModule = await jiti.import("../_outliner/outliner.js", { default: true });
	}
	if (!indexStoreModule) {
		indexStoreModule = await jiti.import("../search/index-store.js", { default: true });
	}
	return { outliner: outlineModule!, indexStore: indexStoreModule! };
}

// ---------------------------------------------------------------------------
// Session dedupe cache
// ---------------------------------------------------------------------------

const callIndex = { current: 0 };
const dedupeCache = new Map<string, { sha: string; callIndex: number; text: string }>();

function cacheRead(key: string, entry: { sha: string; callIndex: number; text: string }): void {
	if (Buffer.byteLength(entry.text, "utf-8") <= MAX_RESULT_BYTES) dedupeCache.set(key, entry);
}

function cacheKey(sha: string, filePath: string, symbol: string | undefined): string {
	return `${sha}|${filePath}|${symbol ?? ""}`;
}

// ---------------------------------------------------------------------------
// MIME sniff for binary / image detection
// ---------------------------------------------------------------------------

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif"]);

function isLikelyImage(filePath: string): boolean {
	const ext = path.extname(filePath).toLowerCase();
	if (!IMAGE_EXTENSIONS.has(ext)) return false;
	try {
		const fd = fs.openSync(filePath, "r");
		const buf = Buffer.alloc(64);
		try {
			fs.readSync(fd, buf, 0, buf.length, 0);
		} finally {
			fs.closeSync(fd);
		}
		if (buf[0] === 0xff && buf[1] === 0xd8) return true; // JPEG
		if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
		if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return true; // GIF
		if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return true; // RIFF/WebP
		if ((ext === ".heic" || ext === ".heif") && isHeifImage(buf)) return true;
		return false;
	} catch {
		return false;
	}
}

function sha256(filePath: string): string {
	const buf = fs.readFileSync(filePath);
	return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256String(s: string): string {
	return crypto.createHash("sha256").update(s).digest("hex");
}

// ---------------------------------------------------------------------------
// docling conversion (documents + URLs → Markdown)
//
// Documents and web pages are converted to Markdown by the `docling` CLI and
// the result is cached on disk keyed by content sha / URL hash, so repeat
// reads skip docling. The cached Markdown is then rendered through the same
// outline/symbol pipeline as any other Markdown file.
// ---------------------------------------------------------------------------

const DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".xlsx", ".pptx"]);
const OPENDOCUMENT_EXTENSIONS = new Set([".odt", ".ods", ".odp"]);
const ALL_DOCUMENT_EXTENSIONS = new Set([...DOCUMENT_EXTENSIONS, ...OPENDOCUMENT_EXTENSIONS]);
// Note: LaTeX files (.tex, .latex, etc.) are NOT special-cased here — they
// have outline support in _outliner (sections, preamble) and follow the
// standard outline/verbatim flow like other source files.
const URL_RE = /^https?:\/\//i;

const DOC_CACHE_DIR = path.join(os.tmpdir(), "pi-read-doc-cache");

function docCachePath(key: string): string {
	return path.join(DOC_CACHE_DIR, `${key}.md`);
}

/** Run `docling --to md` on a source (local path or URL) into `outputDir`. */
function runDocling(outputDir: string, source: string, signal?: AbortSignal): Promise<{ status: number; stderr: string }> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) { reject(new Error("Document conversion cancelled.")); return; }
		const proc = spawn("docling", ["--to", "md", "--device", "auto", "--output", outputDir, source], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		const err: Buffer[] = [];
		proc.stderr.on("data", (d: Buffer) => err.push(d));
		const abort = () => { proc.kill("SIGKILL"); };
		const clear = () => signal?.removeEventListener("abort", abort);
		proc.on("close", (code) => { clear(); resolve({ status: code ?? 1, stderr: Buffer.concat(err).toString() }); });
		proc.on("error", (e) => { clear(); reject(e); });
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
	});
}

function runPandoc(outputDir: string, source: string, signal?: AbortSignal): Promise<{ status: number; stderr: string }> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) { reject(new Error("Document conversion cancelled.")); return; }
		const outputFile = path.join(outputDir, "output.md");
		const proc = spawn("pandoc", [source, "-t", "markdown", "-o", outputFile], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		const err: Buffer[] = [];
		proc.stderr.on("data", (d: Buffer) => err.push(d));
		const abort = () => { proc.kill("SIGKILL"); };
		const clear = () => signal?.removeEventListener("abort", abort);
		proc.on("close", (code) => { clear(); resolve({ status: code ?? 1, stderr: Buffer.concat(err).toString() }); });
		proc.on("error", (e) => { clear(); reject(e); });
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
	});
}

/** docling writes exactly one `.md` file per source; find it regardless of name. */
function findMarkdown(dir: string): string | null {
	let files: string[];
	try {
		files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".md"));
	} catch {
		return null;
	}
	return files.length > 0 ? path.join(dir, files[0]!) : null;
}

function documentText(markdown: string): string {
	return markdown.replace(/!\[([^\]]*)\]\(data:image\/[^)]*\)/gi, (_image, alt: string) => `[Image omitted${alt ? `: ${alt}` : ""}]`);
}

/**
 * Convert a document/URL to Markdown via docling, caching the result on disk
 * keyed by `cacheKey`. Returns the Markdown text. Throws on conversion failure.
 */
async function convertToMarkdown(source: string, cacheKey: string, signal?: AbortSignal): Promise<string> {
	try {
		fs.mkdirSync(DOC_CACHE_DIR, { recursive: true });
	} catch {
		/* ignore */
	}

	// Cache hit → reuse the previously parsed Markdown.
	const cacheFile = docCachePath(cacheKey);
	try {
		const cached = fs.readFileSync(cacheFile, "utf-8");
		if (cached.length > 0) return documentText(cached);
	} catch {
		/* cache miss, continue */
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "docling-"));
	try {
		// Use pandoc for OpenDocument formats, docling for everything else
		const sourceLower = source.toLowerCase();
		const isOpendocument =
			sourceLower.endsWith(".odt") ||
			sourceLower.endsWith(".ods") ||
			sourceLower.endsWith(".odp");

		const { status, stderr } = isOpendocument
			? await runPandoc(tmpDir, source, signal)
			: await runDocling(tmpDir, source, signal);

		const mdFile = findMarkdown(tmpDir);
		const body = mdFile ? fs.readFileSync(mdFile, "utf-8") : "";
		if (!body) {
			const converter = isOpendocument ? "pandoc" : "docling";
			throw new Error(`${converter} produced no output (exit ${status})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}`);
		}

		// For DOCX files, extract and inject inline comments
		let result = documentText(body);
		if (sourceLower.endsWith(".docx")) {
			const comments = await extractDocxComments(source);
			if (comments.length > 0) {
				const anchorMap = await extractDocxCommentAnchors(source, comments);
				result = injectDocxCommentsIntoMarkdown(result, comments, anchorMap);
			}
		}

		fs.writeFileSync(cacheFile, result, "utf-8");
		return result;
	} finally {
		try {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
}

const SMALL_FILE_LINES = 100;
const DIR_ENTRY_LIMIT = 200;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const DEFAULT_BATCH_BYTES = 16 * 1024;
const MAX_BATCH_BYTES = 32 * 1024;

function sizeWarning(filePath: string, bytes: number): AgentToolResult<unknown> {
	return {
		content: [{ type: "text", text: `${filePath} is very large (${bytes} bytes). No contents were returned. Read it in bounded batches with offset=0 and limit=${DEFAULT_BATCH_BYTES} (byte offsets), then use the next offset reported by each batch. Use search first if you only need a specific section.` }],
		details: undefined,
	};
}

function guardResult(result: AgentToolResult<unknown>, filePath: string): AgentToolResult<unknown> {
	if (result.content.some((block) => block.type === "text" && Buffer.byteLength(block.text, "utf-8") > MAX_RESULT_BYTES)) {
		return {
			content: [{ type: "text", text: `${filePath} would return more than ${MAX_RESULT_BYTES} bytes of text. No contents were returned. Use search to locate a smaller section or read in batches with offset=0 and limit=${DEFAULT_BATCH_BYTES} (byte offsets).` }],
			details: undefined,
			isError: result.isError,
		};
	}
	return result;
}

/** Return a UTF-8-aligned byte range, with a continuation offset for the next batch. */
function readBatch(
	buffer: Buffer, filePath: string, offset: number, limit: number,
	baseOffset = 0, totalBytes = buffer.length, raw = false,
): AgentToolResult<unknown> {
	if (offset >= totalBytes) {
		if (raw) return { content: [{ type: "text", text: "" }], details: { nextOffset: totalBytes, eof: true } };
		return { content: [{ type: "text", text: `# ${filePath}: offset ${offset} is at or beyond EOF (${totalBytes} bytes).` }], details: undefined };
	}
	let start = offset - baseOffset;
	// If a caller starts inside a multibyte character, move to the next one.
	while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
	let end = Math.min(start + limit, buffer.length);
	if (end < buffer.length && (buffer[end]! & 0xc0) === 0x80) {
		while (end > start && (buffer[end]! & 0xc0) === 0x80) end--;
		// A tiny limit must still advance past one full character.
		if (end === start) {
			end = start + 1;
			while (end < buffer.length && (buffer[end]! & 0xc0) === 0x80) end++;
		}
	}
	const next = baseOffset + end;
	if (raw) return { content: [{ type: "text", text: buffer.subarray(start, end).toString("utf8") }], details: { nextOffset: next, eof: next === totalBytes } };
	return {
		content: [{ type: "text", text: `# ${filePath}: bytes ${baseOffset + start}-${next - 1} of ${totalBytes}; next offset=${next}${next === totalBytes ? " (EOF)" : ""}\n${buffer.subarray(start, end).toString("utf-8")}` }],
		details: undefined,
	};
}

function readLocalBatch(filePath: string, offset: number, limit: number, raw = false): AgentToolResult<unknown> {
	const size = fs.statSync(filePath).size;
	if (offset >= size) return readBatch(Buffer.alloc(0), filePath, offset, limit, offset, size, raw);
	const fd = fs.openSync(filePath, "r");
	try {
		const bytes = Buffer.allocUnsafe(Math.min(limit + 4, size - offset));
		const read = fs.readSync(fd, bytes, 0, bytes.length, offset);
		return readBatch(bytes.subarray(0, read), filePath, offset, limit, offset, size, raw);
	} finally {
		fs.closeSync(fd);
	}
}

// Footer appended to every outline. This outline IS the whole-file view, so
// the footer steers the model to drill in (rather than re-read the path).
const OUTLINE_FOOTER =
	`# This outline is the whole-file view — reading this path again returns the same outline. ` +
	`To see content, read again with symbol="<name>" for a function/class/section body (names above), ` +
	`symbol="__preamble__" for imports/constants, or use \`search\` to locate something specific.`;

function listDirectory(absolutePath: string): AgentToolResult<unknown> {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(absolutePath, { withFileTypes: true });
	} catch (err) {
		return {
			content: [{ type: "text", text: `Could not read directory ${absolutePath}: ${(err as Error).message}` }],
			details: undefined,
			isError: true,
		};
	}
	const dirs: string[] = [];
	const files: string[] = [];
	for (const e of entries) {
		if (e.isDirectory()) dirs.push(`${e.name}/`);
		else files.push(e.name);
	}
	dirs.sort();
	files.sort();
	const all = [...dirs, ...files];
	const total = all.length;
	const shown = all.slice(0, DIR_ENTRY_LIMIT);
	const header = `# directory ${absolutePath} (${total} entries${total > DIR_ENTRY_LIMIT ? `, showing ${DIR_ENTRY_LIMIT}` : ""})`;
	const footer = total > DIR_ENTRY_LIMIT
		? `\n# … ${total - DIR_ENTRY_LIMIT} more entries truncated — use \`search\` to find specific files.`
		: "";
	return {
		content: [{ type: "text", text: `${header}\n${shown.join("\n")}${footer}` }],
		details: undefined,
	};
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const Params = Type.Object({
	raw: Type.Optional(Type.Boolean({ description: "Return text without headers/outlines, suitable for JSON.parse; documents return converted Markdown. Raw byte ranges return {type:'raw_batch',text,nextOffset,eof}; follow nextOffset until eof, concatenate text, then parse. Cannot be combined with symbol; byte ranges remain bounded." })),
	path: Type.String({ description: "Path to the file to read (relative, absolute, or ~/ for the home directory)." }),
	symbol: Type.Optional(
		Type.String({
			description:
				"Optional symbol name (e.g. 'foo' or 'ClassName.method') to return the body of that symbol only. " +
				"Use the outline returned by a path-only read to discover symbol names.",
		}),
	),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Start byte offset for a bounded text batch (default 0 when limit is set). Cannot be combined with symbol." })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_BATCH_BYTES, description: `Maximum bytes in a batch (default ${DEFAULT_BATCH_BYTES} when offset is set).` })),
});

// ---------------------------------------------------------------------------
// Lazy dependency resolution
// ---------------------------------------------------------------------------
//
// The `read` tool is registered synchronously and every sibling module is
// loaded on first use. Registration must never sit behind an `await`: pi only
// re-registers tools when the extension factory resolves, so a slow or failing
// sibling import leaves pi's *built-in* `read` in place — which has no URL or
// document support and answers every URL read with
// `ENOENT: no such file or directory, access '<cwd>/https:/…'`.

type OutlinerModule = Awaited<ReturnType<typeof loadModules>>["outliner"];
type IndexStoreModule = Awaited<ReturnType<typeof loadModules>>["indexStore"];

interface ReadDeps {
	outline: OutlinerModule["outline"];
	collapsedView: OutlinerModule["collapsedView"];
	openIndex: IndexStoreModule["openIndex"];
	refreshFile: IndexStoreModule["refreshFile"];
	getFileOutline: IndexStoreModule["getFileOutline"];
}

let depsPromise: Promise<ReadDeps> | null = null;
let depsFailure: string | null = null;

/** Resolve the outliner + index-store modules once, retrying after failure. */
function loadDeps(): Promise<ReadDeps> {
	if (!depsPromise) {
		depsPromise = loadModules()
			.then(({ outliner, indexStore }) => ({
				outline: outliner.outline,
				collapsedView: outliner.collapsedView,
				openIndex: indexStore.openIndex,
				refreshFile: indexStore.refreshFile,
				getFileOutline: indexStore.getFileOutline,
			}))
			.catch((err: unknown) => {
				depsPromise = null;
				depsFailure = (err as Error)?.message ?? String(err);
				throw err;
			});
	}
	return depsPromise;
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export interface ReadExtensionOverrides {
	convertHeic?: typeof convertHeicToJpeg;
	convertDocument?: typeof convertToMarkdown;
	resizeImage?: typeof resizeImage;
}

export default function (pi: ExtensionAPI, overrides: ReadExtensionOverrides = {}): void {
	const heicConverter = overrides.convertHeic ?? convertHeicToJpeg;
	const imageResizer = overrides.resizeImage ?? resizeImage;
	pi.registerTool({
		name: "read",
		exposure: "codemode",
		label: "read",
		description:
			"Read local files, documents, and web pages; view/open local images; or list directories. Supports image inspection for JPEG, PNG, GIF, WebP, and HEIC/HEIF. The `path` may be a local path or an http(s) URL.\n" +
			"  • Path is a directory → truncated listing of entries (dirs first, then files).\n" +
			"  • Image (JPEG, PNG, GIF, WebP, HEIC/HEIF) → returned as image content; HEIC/HEIF is converted to an orientation-corrected JPEG.\n" +
			"  • Document (PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP) and HTML URL → converted to Markdown via docling, then rendered exactly like any Markdown file (outline for large ones; read a section with symbol=\"<heading>\"). Embedded image payloads are replaced with placeholders. Conversions are cached, so re-reading the same document/URL is cheap.\n" +
			"  • raw=true → text without headers/outlines for parsing JSON or source; for documents, returns converted Markdown, not binary bytes. Not for images/directories.\n" +
			"  • No symbol, small file → verbatim contents.\n" +
			"  • No symbol, moderately large file → outline (module doc, classes/functions with signatures, type hints, and doc-first-line). Use the outline to pick a symbol.\n" +
			"  • symbol set → body of that symbol only (supports 'Class.method').\n" +
			"  • symbol=\"__preamble__\" → everything before the first class/function (imports, constants, module setup), subject to the output cap.\n" +
			"  • Large text file or large result → warning with no contents. For local text files and converted documents/URLs, use offset and limit (byte offsets, up to 32768 bytes) to read bounded batches; follow the reported next offset. Do not combine ranges with symbol.\n" +
			"Plain text/JSON/source/diff URLs are read directly, without document conversion. Prefer `read` for fetching web pages — it's quicker and converts to Markdown via docling. Only use `web_browse` for interactive/JS-heavy pages that need clicking, typing, or JavaScript execution.",
		parameters: Params,
		outputSchema: Type.Union([
			Type.String(),
			Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
			Type.Object({ type: Type.Literal("raw_batch"), text: Type.String(), nextOffset: Type.Integer(), eof: Type.Boolean() }),
		]),

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const { path: filePath, symbol, offset, limit, raw } = params;
			const ranged = offset !== undefined || limit !== undefined;
			if ((ranged || raw) && symbol) {
				return { content: [{ type: "text", text: "Choose either symbol or offset/limit/raw, not both." }], details: undefined, isError: true };
			}
			// The final guard covers every branch (including indexed symbols, cached
			// responses, and converted documents), not just the plain-file path.
			const result = guardResult(await (async (): Promise<AgentToolResult<unknown>> => {
			let deps: ReadDeps;
			try {
				deps = await loadDeps();
			} catch (err) {
				return {
					content: [
						{
							type: "text" as const,
							text:
								`read could not load its helper modules: ${(err as Error)?.message ?? String(err)}.`
								+ (depsFailure && depsFailure !== (err as Error)?.message ? ` (earlier: ${depsFailure})` : "")
								+ " Restart pi to reload the extensions.",
						},
					],
					details: undefined,
					isError: true,
				};
			}
			const { outline, collapsedView, openIndex, refreshFile, getFileOutline } = deps;
			// 0a. URL → download + convert to Markdown via docling, then render.
			if (URL_RE.test(filePath)) {
				const sha = sha256String(filePath);
				const key = cacheKey(sha, filePath, symbol);
				const cached = dedupeCache.get(key);
				if (!raw && !ranged && cached && cached.sha === sha) {
					return {
						content: [{ type: "text", text: cached.text }],
						details: { dedupe: true, callIndex: cached.callIndex },
					};
				}
				let markdown: string;
				try {
					const cache = docCachePath(sha);
					markdown = fs.existsSync(cache) ? documentText(fs.readFileSync(cache, "utf8")) : await readRemote(filePath, async (source, key, signal) => documentText(await (overrides.convertDocument ?? convertToMarkdown)(source, key, signal)), signal);
				} catch (err) {
					return { content: [{ type: "text", text: `Could not fetch ${filePath}: ${(err as Error).message}` }], details: undefined, isError: true };
				}
				if (raw) return rawText(Buffer.from(markdown, "utf8"), filePath, offset, limit);
				if (ranged) return readBatch(Buffer.from(markdown, "utf-8"), filePath, offset ?? 0, limit ?? DEFAULT_BATCH_BYTES);
				const bytes = Buffer.byteLength(markdown, "utf-8");
				if (bytes > MAX_SOURCE_BYTES) return sizeWarning(filePath, bytes);
				const banner = `# ${filePath} — fetched URL content`;
				const rendered = withBanner(renderContent(filePath, "page.md", markdown, symbol, outline, collapsedView, key, sha), banner);
				const callIdx = ++callIndex.current;
				if (!rendered.isError) cacheRead(key, { sha, callIndex: callIdx, text: textOf(rendered) });
				return rendered;
			}

			const localPath = filePath === "~"
				? os.homedir()
				: filePath.startsWith("~/")
					? path.join(os.homedir(), filePath.slice(2))
					: filePath;
			const absolutePath = path.resolve(ctx.cwd, localPath);

			// 0. Keep the active main prompt preview-only (also through its symlink).
			const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
			const mainProfile = path.join(agentDir, "agents", "main.md");
			let isMainPrompt = false;
			try {
				isMainPrompt = fs.realpathSync(absolutePath) === fs.realpathSync(mainProfile);
			} catch { /* Not a profile file. */ }
			if (absolutePath.endsWith("SYSTEM.md") || isMainPrompt) {
				const label = isMainPrompt ? "main.md" : "SYSTEM.md";
				try {
					const content = fs.readFileSync(absolutePath, "utf-8").slice(0, 300);
					return {
						content: [{ type: "text", text: `${label} is a system prompt. Here's a brief preview:\n\n${content}` }],
						details: undefined,
					};
				} catch {
					return { content: [{ type: "text", text: `${label} is a system prompt.` }], details: undefined };
				}
			}		// 1. Existence check
		if (!fs.existsSync(absolutePath)) {
			return {
				content: [{ type: "text", text: missingPathMessage(absolutePath) }],
				details: undefined,
				isError: true,
			};
		}

		// 1b. Directory listing (truncated)
		try {
			const stat = fs.statSync(absolutePath);
			if (stat.isDirectory()) {
				if (raw) return { content: [{ type: "text", text: "raw requires a plain text file, not a directory." }], details: undefined, isError: true };
				return listDirectory(absolutePath);
			}
		} catch {
			// fall through
		}

		if (raw && !ALL_DOCUMENT_EXTENSIONS.has(path.extname(absolutePath).toLowerCase())) {
			if (!fs.statSync(absolutePath).isFile() || isLikelyImage(absolutePath))
				return { content: [{ type: "text", text: "raw requires text, not a directory/image." }], details: undefined, isError: true };
			if (ranged) return readLocalBatch(absolutePath, offset ?? 0, limit ?? DEFAULT_BATCH_BYTES, true);
			if (fs.statSync(absolutePath).size > MAX_RESULT_BYTES)
				return { content: [{ type: "text", text: "Raw text exceeds 65536 bytes; use bounded offset/limit." }], details: undefined, isError: true };
			return rawText(fs.readFileSync(absolutePath), filePath);
		}
		if (ranged && isLikelyImage(absolutePath)) {
			return { content: [{ type: "text", text: "Byte ranges are only supported for text files, not images." }], details: undefined, isError: true };
		}

		// 2. Convert HEIC/HEIF, then resize in a worker before returning image
		// content. Raw photos can stall the TUI during inline image rendering.
		if (isLikelyImage(absolutePath)) {
			const ext = path.extname(absolutePath).toLowerCase();
			const isHeic = ext === ".heic" || ext === ".heif";
			let buffer: Buffer;
			try {
				buffer = isHeic
					? await heicConverter(absolutePath, signal)
					: fs.readFileSync(absolutePath);
			} catch (err) {
				return {
					content: [{ type: "text", text: `Could not convert ${path.basename(absolutePath)} from HEIC: ${(err as Error).message}` }],
					details: undefined,
					isError: true,
				};
			}
			const mimeType =
				isHeic || ext === ".jpg" || ext === ".jpeg"
					? "image/jpeg"
					: ext === ".png"
						? "image/png"
						: ext === ".gif"
							? "image/gif"
							: "image/webp";
			try {
				const resized = await imageResizer(buffer, mimeType);
				if (!resized) {
					return { content: [{ type: "text", text: `Could not resize ${path.basename(absolutePath)} for image reading.` }], details: undefined, isError: true };
				}
				const note = formatDimensionNote(resized);
				return {
					content: [
						{ type: "text", text: `Read image file [${resized.mimeType}]${note ? `\n${note}` : ""}` },
						{ type: "image", data: resized.data, mimeType: resized.mimeType },
					],
					details: undefined,
				};
			} catch (err) {
				return { content: [{ type: "text", text: `Could not resize ${path.basename(absolutePath)} for image reading: ${(err as Error).message}` }], details: undefined, isError: true };
			}
		}

			// Avoid hashing/indexing/parsing oversized local text. Explicit ranges
			// read only a bounded slice directly from disk, even for huge files.
			const ext = path.extname(absolutePath).toLowerCase();
			if (!ALL_DOCUMENT_EXTENSIONS.has(ext)) {
				if (ranged) return readLocalBatch(absolutePath, offset ?? 0, limit ?? DEFAULT_BATCH_BYTES);
				const bytes = fs.statSync(absolutePath).size;
				if (bytes > MAX_SOURCE_BYTES) return sizeWarning(filePath, bytes);
			}

			// 3. SHA-256 + dedupe lookup
			const sha = sha256(absolutePath);
			const key = cacheKey(sha, absolutePath, symbol);
			const cached = dedupeCache.get(key);
			if (!raw && !ranged && cached && cached.sha === sha) {
				return {
					content: [{ type: "text", text: cached.text }],
					details: { dedupe: true, callIndex: cached.callIndex },
				};
			}

			// 3b. Documents (PDF/DOCX/XLSX/PPTX/ODT/ODS/ODP) → convert to Markdown
			// via docling (Microsoft Office/PDF) or pandoc (OpenDocument), cached by
			// content sha, then render like any other Markdown file.
			if (ALL_DOCUMENT_EXTENSIONS.has(ext)) {
				let markdown: string;
				try {
					markdown = documentText(await (overrides.convertDocument ?? convertToMarkdown)(absolutePath, sha, signal));
				} catch (err) {
					const converter = OPENDOCUMENT_EXTENSIONS.has(ext) ? "pandoc" : "docling";
					return { content: [{ type: "text", text: `Could not convert ${path.basename(absolutePath)} via ${converter}: ${(err as Error).message}` }], details: undefined, isError: true };
				}
				if (raw) return rawText(Buffer.from(markdown, "utf8"), filePath, offset, limit);
				if (ranged) return readBatch(Buffer.from(markdown, "utf-8"), filePath, offset ?? 0, limit ?? DEFAULT_BATCH_BYTES);
				const bytes = Buffer.byteLength(markdown, "utf-8");
				if (bytes > MAX_SOURCE_BYTES) return sizeWarning(filePath, bytes);
				const displayPath = path.basename(absolutePath);
				const converter = OPENDOCUMENT_EXTENSIONS.has(ext) ? "pandoc" : "docling";
				const banner = `# ${displayPath} — ${ext.slice(1).toUpperCase()} converted to Markdown via ${converter}`;
				const rendered = withBanner(renderContent(displayPath, `${displayPath}.md`, markdown, symbol, outline, collapsedView, key, sha), banner);
				const callIdx = ++callIndex.current;
				if (!rendered.isError) cacheRead(key, { sha, callIndex: callIdx, text: textOf(rendered) });
				return rendered;
			}

			// 4. Open the index (no full build) and determine repo membership.
			// Use the session cwd (ctx.cwd), not process.cwd() — see the search
			// extension for why the two can diverge.
			const { db, repoRoot } = openIndex(ctx?.cwd ?? process.cwd());
			const relPath = path.relative(repoRoot, absolutePath);
			if (relPath.startsWith("..")) {
				// File lives outside the repo — fall back to verbatim/outline without the index.
				return readOutsideRepo(absolutePath, symbol, outline, collapsedView, key, sha);
			}
			refreshFile(db, repoRoot, relPath, outline);

			const content = fs.readFileSync(absolutePath, "utf-8");
			const allLines = content.split("\n");
			const totalLines = allLines.length;

			// 5a. Preamble: everything before the first class/function.
			if (symbol === "__preamble__") {
				const firstDefRow = db
					.prepare(
						"SELECT MIN(line_start) AS line FROM symbols WHERE file = ? AND kind IN ('class','function','heading','block')",
					)
					.get(relPath) as { line: number | null } | undefined;
				const cutoff = firstDefRow?.line ?? null;
				const lastLine = cutoff && cutoff > 1 ? cutoff - 1 : totalLines;
				const slice = allLines.slice(0, lastLine);
				const preambleHeader = cutoff
					? `# ${relPath}::__preamble__  lines 1-${lastLine} (before line ${cutoff})`
					: `# ${relPath}::__preamble__  lines 1-${lastLine} (no class/function found — whole file)`;
				const callIdx = ++callIndex.current;
				cacheRead(key, { sha, callIndex: callIdx, text: `${preambleHeader}\n${slice.join("\n")}` });
				return { content: [{ type: "text", text: `${preambleHeader}\n${slice.join("\n")}` }], details: undefined };
			}

			// 5. Symbol body
			if (symbol) {
				const entries = getFileOutline(db, relPath)?.entries ?? outline(absolutePath, content).entries;
				const resolved = resolveReadSymbol(entries, symbol, /\.md(?:own)?$|\.markdown$/i.test(absolutePath));
				if (!resolved.found) return { content: [{ type: "text", text: resolved.message }], details: undefined, isError: true };
				const sym = { line_start: resolved.entry.line, line_end: resolved.entry.lineEnd, kind: resolved.entry.kind };
				const slice = allLines.slice(sym.line_start - 1, sym.line_end);
				const symbolHeader = `# ${relPath}::${symbol}  lines ${sym.line_start}-${sym.line_end} (${sym.kind})`;
				const symbolPreamble = `${symbolHeader}\n`;
				const numbered = slice.map((line, i) => `  ${sym.line_start + i}: ${line}`).join("\n");
				const callIdx = ++callIndex.current;
				cacheRead(key, { sha, callIndex: callIdx, text: `${symbolPreamble}${numbered}` });
				return { content: [{ type: "text", text: `${symbolPreamble}${numbered}` }], details: undefined };
			}

			// 6. Small file → verbatim
			if (totalLines <= SMALL_FILE_LINES) {
				const smallFileHeader = `# ${relPath} (${totalLines} lines)`;
				const callIdx = ++callIndex.current;
				cacheRead(key, { sha, callIndex: callIdx, text: `${smallFileHeader}\n${content}` });
				return { content: [{ type: "text", text: `${smallFileHeader}\n${content}` }], details: undefined };
			}

			// 7. Large file → outline from the index
			const stored = getFileOutline(db, relPath);
			const result = stored
				? { moduleDoc: stored.doc ?? undefined, entries: stored.entries }
				: outline(absolutePath, content);
			// Nothing to navigate → return the whole file rather than an empty outline.
			if (result.entries.length === 0) {
				const callIdx = ++callIndex.current;
				cacheRead(key, { sha, callIndex: callIdx, text: `# ${relPath} (${totalLines} lines, no sections — full contents)\n${content}` });
				return { content: [{ type: "text", text: `# ${relPath} (${totalLines} lines, no sections — full contents)\n${content}` }], details: undefined };
			}
			// Show all heading levels (section, subsection, subsubsection, etc.) for easier navigation.
			const view = collapsedView(result, { hidePrivate: true, maxLines: 200 });
			const outlineHeader = `# outline of ${relPath} (${totalLines} lines)`;
			const footer = OUTLINE_FOOTER;
			const callIdx = ++callIndex.current;
			const output = `${outlineHeader}\n${view.join("\n")}\n${footer}`;
			cacheRead(key, { sha, callIndex: callIdx, text: output });
			return {
				content: [
					{ type: "text", text: output },
				],
				details: undefined,
			};
			})(), filePath);
			// Codemode otherwise flattens content to text, discarding image pixels.
			// Leave failures unstructured so nested calls still reject with their error.
			if (result.isError) return result;
			const note = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
			const image = result.content.find((block) => block.type === "image");
			let structuredContent: NonNullable<AgentToolResult<unknown>["structuredContent"]> = note;
			if (raw && ranged && result.details && typeof result.details === "object" && "nextOffset" in result.details && typeof result.details.nextOffset === "number")
				structuredContent = { type: "raw_batch", text: note, nextOffset: result.details.nextOffset, eof: "eof" in result.details && result.details.eof === true };
			else if (image) structuredContent = { type: "image", data: image.data, mimeType: image.mimeType, note };
			return { ...result, structuredContent };
		},

		...readToolRenderers,
	});

	void loadDeps().catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Index-free rendering (files outside the repo, converted documents, URLs)
// ---------------------------------------------------------------------------

/** First text block of a tool result, or "" when the result starts with an image. */
function textOf(result: AgentToolResult<unknown>): string {
	const first = result.content[0];
	return first && first.type === "text" ? first.text : "";
}

/** Prepend a one-line banner to a tool result's first text block. */
function withBanner(result: AgentToolResult<unknown>, banner: string): AgentToolResult<unknown> {
	const first = result.content[0];
	if (first && first.type === "text") first.text = `${banner}\n${first.text}`;
	return result;
}

/**
 * Render content (verbatim / outline / symbol body) without the SQLite index.
 *
 * `displayPath` is shown in headers; `outlinePath` is used purely for the
 * outliner's language detection (e.g. pass a `.md` path so converted documents
 * and web pages are outlined by their Markdown headings).
 */
function renderContent(
	displayPath: string,
	outlinePath: string,
	content: string,
	symbol: string | undefined,
	outline: (typeof import("../_outliner/outliner.js"))["outline"],
	collapsedView: (typeof import("../_outliner/outliner.js"))["collapsedView"],
	key: string,
	sha: string,
): AgentToolResult<unknown> {
	const allLines = content.split("\n");
	const totalLines = allLines.length;

	if (symbol === "__preamble__") {
		const result = outline(outlinePath, content);
		const firstDef = result.entries.find((e) => e.kind === "class" || e.kind === "function" || e.kind === "heading" || e.kind === "block");
		const cutoff = firstDef?.line ?? null;
		const lastLine = cutoff && cutoff > 1 ? cutoff - 1 : totalLines;
		const slice = allLines.slice(0, lastLine);
		const header = cutoff
			? `# ${displayPath}::__preamble__  lines 1-${lastLine} (before line ${cutoff})`
			: `# ${displayPath}::__preamble__  lines 1-${lastLine} (no class/function found — whole file)`;
		const text = `${header}\n${slice.join("\n")}`;
		const callIdx = ++callIndex.current;
		cacheRead(key, { sha, callIndex: callIdx, text });
		return { content: [{ type: "text", text }], details: undefined };
	}

	if (symbol) {
		const result = outline(outlinePath, content);
		const resolved = resolveReadSymbol(result.entries, symbol, /\.md(?:own)?$|\.markdown$/i.test(outlinePath));
		if (!resolved.found) return { content: [{ type: "text", text: resolved.message }], details: undefined, isError: true };
		const hit = resolved.entry;
		const slice = allLines.slice(hit.line - 1, hit.lineEnd);
		const header = `# ${displayPath}::${symbol}  lines ${hit.line}-${hit.lineEnd} (${hit.kind})`;
		const meta: string[] = [];
		if (hit.docFirstLine) meta.push(`Docstring: ${hit.docFirstLine}`);

		// For headings: prepend a child outline (subsections) before the verbatim content.
		if (hit.kind === "heading") {
			const children = result.entries.filter((e) => e.kind === "heading" && e.parent === hit.name);
			if (children.length > 0) {
				const childView = collapsedView({ entries: children, moduleDoc: undefined }, { hidePrivate: false });
				meta.push(`\nSubsections (${children.length}):\n${childView.join("\n")}`);
			}
		}

		const preamble = meta.length > 0 ? `${header}\n${meta.join("\n")}\n` : `${header}\n`;
		const numbered = slice.map((line, i) => `  ${hit.line + i}: ${line}`).join("\n");
		const text = `${preamble}${numbered}`;
		const callIdx = ++callIndex.current;
		cacheRead(key, { sha, callIndex: callIdx, text });
		return { content: [{ type: "text", text }], details: undefined };
	}

	if (totalLines <= SMALL_FILE_LINES) {
		const text = `# ${displayPath} (${totalLines} lines)\n${content}`;
		const callIdx = ++callIndex.current;
		cacheRead(key, { sha, callIndex: callIdx, text });
		return {
			content: [{ type: "text", text }],
			details: undefined,
		};
	}

	const result = outline(outlinePath, content);
	// No structure to navigate (e.g. a heading-less document or a flat
	// Markdown file) → there's nothing to pick a symbol from, so just return
	// the whole thing verbatim rather than an empty outline.
	if (result.entries.length === 0) {
		const text = `# ${displayPath} (${totalLines} lines, no sections — full contents)\n${content}`;
		const callIdx = ++callIndex.current;
		cacheRead(key, { sha, callIndex: callIdx, text });
		return {
			content: [{ type: "text", text }],
			details: undefined,
		};
	}
	// Show all heading levels (section, subsection, subsubsection, etc.) for easier navigation.
	const view = collapsedView(result, { hidePrivate: true, maxLines: 200 });
	const text = `# outline of ${displayPath} (${totalLines} lines)\n${view.join("\n")}\n${OUTLINE_FOOTER}`;
	const callIdx = ++callIndex.current;
	cacheRead(key, { sha, callIndex: callIdx, text });
	return {
		content: [
			{ type: "text", text },
		],
		details: undefined,
	};
}

/** Read a file living outside the indexed repo, then render it index-free. */
function readOutsideRepo(
	absolutePath: string,
	symbol: string | undefined,
	outline: (typeof import("../_outliner/outliner.js"))["outline"],
	collapsedView: (typeof import("../_outliner/outliner.js"))["collapsedView"],
	key: string,
	sha: string,
): AgentToolResult<unknown> {
	const content = fs.readFileSync(absolutePath, "utf-8");

	return renderContent(absolutePath, absolutePath, content, symbol, outline, collapsedView, key, sha);
}

function rawText(buffer: Buffer, file: string, offset?: number, limit?: number): AgentToolResult<unknown> {
	if (buffer.includes(0)) return { content: [{ type: "text", text: "raw requires text without literal NUL bytes." }], details: undefined, isError: true };
	if (offset !== undefined || limit !== undefined) return readBatch(buffer, file, offset ?? 0, limit ?? DEFAULT_BATCH_BYTES, 0, buffer.length, true);
	if (buffer.length > MAX_RESULT_BYTES) return { content: [{ type: "text", text: "Raw text exceeds 65536 bytes; use bounded offset/limit." }], details: undefined, isError: true };
	return { content: [{ type: "text", text: buffer.toString("utf8") }], details: undefined };
}
