/** Fetch remote input once, before choosing text reading or document conversion. */
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const MAX_DOWNLOAD = 20 * 1024 * 1024;
const DOCUMENT_MIME: Record<string, string> = {
	"text/html": ".html", "application/xhtml+xml": ".html", "application/pdf": ".pdf",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
	"application/vnd.oasis.opendocument.text": ".odt", "application/vnd.oasis.opendocument.presentation": ".odp",
	"application/vnd.oasis.opendocument.spreadsheet": ".ods",
};

export async function readRemote(
	url: string, convert: (file: string, key: string, signal?: AbortSignal) => Promise<string>, signal?: AbortSignal,
): Promise<string> {
	const controller = new AbortController();
	const abort = () => controller.abort(signal?.reason);
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	const timer = setTimeout(() => controller.abort(new Error("URL read timed out after 30 seconds.")), 30_000);
	try {
		let target = new URL(url);
		let response: Response | undefined;
		for (let redirects = 0; redirects <= 5; redirects++) {
			if (!["http:", "https:"].includes(target.protocol) || target.username || target.password)
				throw new Error("URL reads require HTTP(S) without embedded credentials.");
			response = await fetch(target, { redirect: "manual", signal: controller.signal });
			if (![301, 302, 303, 307, 308].includes(response.status)) break;
			await response.body?.cancel();
			const location = response.headers.get("location");
			if (!location || redirects === 5) throw new Error("URL redirect limit exceeded or Location missing.");
			target = new URL(location, target);
		}
		if (!response?.ok) {
			await response?.body?.cancel();
			const status = response?.status;
			const github = ["github.com", "api.github.com", "raw.githubusercontent.com"].includes(target.hostname.toLowerCase());
			const advice = github && [401, 403, 404].includes(status ?? 0)
				? "For missing or private GitHub resources, verify the path and use authenticated read-only gh commands."
				: status === 404 ? "Resource not found; verify the URL path and revision."
				: status === 401 || status === 403 ? "Authentication or access permission is required for this host; use its supported authenticated client."
				: "Check the URL and host response before retrying.";
			throw new Error("HTTP " + status + ". " + advice);
		}
		const size = Number(response.headers.get("content-length"));
		if (size > MAX_DOWNLOAD) { await response.body?.cancel(); throw new Error("URL exceeds the 20 MiB download limit."); }
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		const reader = response.body?.getReader();
		if (reader) {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					bytes += value.byteLength;
					if (bytes > MAX_DOWNLOAD) { await reader.cancel(); throw new Error("URL exceeds the 20 MiB download limit."); }
					chunks.push(value);
				}
			} finally { reader.releaseLock(); }
		}
		const body = Buffer.concat(chunks);
		const mime = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
		const ext = DOCUMENT_MIME[mime];
		if (!ext) {
			if (body.includes(0)) throw new Error("Unsupported binary URL content type: " + (mime || "unknown"));
			return body.toString("utf8");
		}
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-read-url-"));
		try {
			const file = path.join(directory, "document" + ext);
			await fs.writeFile(file, body, { mode: 0o600 });
			return await convert(file, createHash("sha256").update(body).digest("hex"), controller.signal);
		} finally { await fs.rm(directory, { recursive: true, force: true }); }
	} finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}
