import { codeTreeRenderers } from "../_tool-display/renderers.ts";
/**
 * `code_tree` tool.
 *
 * Shows a directory tree of the repo (or a subdirectory). Token-efficient by
 * default: prints directories only, depth-limited, with the recursive file
 * count per directory. The agent probes deeper by passing `path` and/or
 * `depth` explicitly.
 *
 * Source of truth for the file list is `git ls-files` so .gitignore is honored
 * with no extra config. Outside-repository paths are redirected to the directory reader.
 */

import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { Type } from "typebox";

const DEFAULT_DEPTH = 2;
const MAX_DEPTH = 6;
const MAX_LINES = 200;

const Params = Type.Object({
	path: Type.Optional(
		Type.String({
			description:
				"Subdirectory to show (relative to cwd or absolute). Default: cwd.",
		}),
	),
	depth: Type.Optional(
		Type.Integer({
			description: `How many levels below the starting path to show (1-${MAX_DEPTH}). Default ${DEFAULT_DEPTH}.`,
			minimum: 1,
			maximum: MAX_DEPTH,
			default: DEFAULT_DEPTH,
		}),
	),
	include_files: Type.Optional(
		Type.Boolean({
			description:
				"If false, show directories only with recursive file counts. Default true (include files at each level).",
			default: true,
		}),
	),
});

interface DirNode {
	name: string;
	dirs: Map<string, DirNode>;
	files: string[];
	fileCountRecursive: number;
}

function emptyDir(name: string): DirNode {
	return { name, dirs: new Map(), files: [], fileCountRecursive: 0 };
}

function repoRoot(cwd: string): string | null {
	try {
		const out = childProcess
			.execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
			.trim();
		return out || null;
	} catch {
		return null;
	}
}

function listGitFiles(root: string): string[] | null {
	try {
		const out = childProcess.execFileSync(
			"git",
			["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
			{ cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
		);
		return out.split("\0").filter(Boolean);
	} catch {
		return null;
	}
}

function buildTree(files: string[]): DirNode {
	const root = emptyDir("");
	for (const file of files) {
		const parts = file.split("/");
		let node = root;
		for (let i = 0; i < parts.length - 1; i++) {
			const name = parts[i];
			let child = node.dirs.get(name);
			if (!child) {
				child = emptyDir(name);
				node.dirs.set(name, child);
			}
			node = child;
		}
		node.files.push(parts[parts.length - 1]);
	}
	const countFiles = (n: DirNode): number => {
		let c = n.files.length;
		for (const d of n.dirs.values()) c += countFiles(d);
		n.fileCountRecursive = c;
		return c;
	};
	countFiles(root);
	return root;
}

function renderTree(node: DirNode, depth: number, includeFiles: boolean): string[] {
	const lines: string[] = [];
	const render = (n: DirNode, prefix: string, level: number) => {
		const dirNames = Array.from(n.dirs.keys()).sort();
		for (const name of dirNames) {
			const child = n.dirs.get(name)!;
			lines.push(`${prefix}${name}/  (${child.fileCountRecursive})`);
			if (level + 1 < depth) render(child, `${prefix}  `, level + 1);
		}
		if (includeFiles && level < depth) {
			for (const f of n.files.sort()) lines.push(`${prefix}${f}`);
		}
		if (lines.length > MAX_LINES) return;
	};
	render(node, "", 0);
	return lines;
}

function resolveSubtree(root: DirNode, relPath: string): DirNode | null {
	if (!relPath || relPath === "." || relPath === "./") return root;
	const parts = relPath.replace(/^\/+/, "").split("/").filter(Boolean);
	let node = root;
	for (const p of parts) {
		const next = node.dirs.get(p);
		if (!next) return null;
		node = next;
	}
	return node;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "code_tree",
		exposure: "codemode",
		label: "code tree",
		description:
			"Show a minimal directory tree of the repo (.gitignore-honoring). " +
			"Includes files by default, with a recursive file count per directory, " +
			`${DEFAULT_DEPTH} levels deep from the repo root. ` +
			"Use `path` to drill into a subdirectory, `depth` to go further, `include_files=true` to list files at the deepest shown level. " +
			"Repository paths only; for directories outside the repo use read({path: directory}). Keep it small: probe one subtree at a time.",
		parameters: Params,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const cwd = ctx.cwd;
			const repo = repoRoot(cwd);
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true, details: undefined });
			if (!repo) return fail("Not in a Git repository. Use read({path: directory}) for a bounded directory listing.");
			const root = fs.realpathSync(repo);
			const requested = params.path ?? "";
			let abs = requested ? path.resolve(fs.realpathSync(cwd), requested) : root;
			const outside = (target: string) => { const rel = path.relative(root, target); return rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel); };
			if (outside(abs)) return fail("Path is outside the repository. Use read({path: " + JSON.stringify(abs) + "}) for a bounded directory listing.");
			try { abs = fs.realpathSync(abs); } catch { return fail("Path is missing or inaccessible. Use read({path: " + JSON.stringify(path.dirname(abs)) + "}) to inspect its parent."); }
			if (outside(abs)) return fail("Path resolves outside the repository. Use read({path: " + JSON.stringify(abs) + "}) for a bounded directory listing.");
			const files = listGitFiles(root);
			if (!files) return fail("Git file enumeration failed; no filesystem traversal was attempted. Use read({path: directory}) for a bounded listing.");
			const tree = buildTree(files);
			const relToRoot = path.relative(root, abs);
			const subtree = resolveSubtree(tree, relToRoot);
			if (!subtree) {
				return {
					content: [
						{ type: "text", text: `No such path in tree: ${requested || "."} (relative to repo root ${root})` },
					],
					isError: true,
					details: undefined,
				};
			}

			const depth = params.depth ?? DEFAULT_DEPTH;
			const lines = renderTree(subtree, depth, params.include_files ?? true);
			const truncated = lines.length > MAX_LINES;
			const view = truncated ? lines.slice(0, MAX_LINES) : lines;
			const header = `# tree ${relToRoot || "."} (${subtree.fileCountRecursive} files, depth ${depth})`;
			const footer = truncated
				? `# ... truncated at ${MAX_LINES} lines — narrow with \`path\` or reduce \`depth\``
				: "# pass `path=<subdir>` to drill down, `include_files=true` to list files";
			return {
				content: [{ type: "text", text: `${header}\n${view.join("\n")}\n${footer}` }],
				details: undefined,
			};
		},

		...codeTreeRenderers,


	});
}
