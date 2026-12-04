/** Session-owned localhost briefing with capability-authenticated, draft-only actions. */
import { createServer, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { localDate, spokenBrief, validateDigest, type Bundle, type Digest, type Source } from "./digest.ts";
import { renderPage } from "./page.ts";
import { UncertainDraftError, type DraftResult } from "./draft.ts";
import { synthesizeBriefing } from "./speech.ts";
import type { TaskOutcome } from "./todoist.ts";

type ActionResult = DraftResult | { error: string };
export type DraftLedger = Map<string, Promise<ActionResult>>;
export type DraftAction = (source: Source, nextStep: string, signal: AbortSignal) => Promise<DraftResult>;
export interface DigestServer { url: string; fileUrl: string; directory: string; closed: Promise<void>; close(): Promise<void> }

export async function startDigestServer(bundle: Bundle, digest: Digest, draft: DraftAction, ledger: DraftLedger = new Map(), options: { idleMs?: number; lifetimeMs?: number; now?: () => Date; synthesize?: typeof synthesizeBriefing; signal?: AbortSignal; speechTimeoutMs?: number; tasks?: TaskOutcome[]; tabCloseMs?: number } = {}): Promise<DigestServer> {
	validateDigest(bundle, digest);
	const token = randomBytes(32).toString("hex"), nonce = randomBytes(24).toString("base64");
	const controller = new AbortController();
	let audio: Buffer | undefined;
	try {
		const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.speechTimeoutMs ?? 120_000)]);
		audio = await (options.synthesize ?? synthesizeBriefing)(spokenBrief(bundle, digest), signal);
	} catch { options.signal?.throwIfAborted(); /* Audio failure must not hide the briefing. */ }
	options.signal?.throwIfAborted();
	const directory = fs.mkdtempSync("/tmp/pi-daily-digest-"); fs.chmodSync(directory, 0o700);
	const actions = new Map<string, { source: Source; nextStep: string }>();
	const actionRefs = new Map<string, string>();
	for (const item of [...digest.attention, ...digest.preparation, ...digest.extras]) {
		if (!item.draftRef || actionRefs.has(item.draftRef)) continue;
		const source = bundle.sources.find((s) => s.ref === item.draftRef)!;
		const id = randomUUID(); actionRefs.set(item.draftRef, id);
		actions.set(id, { source, nextStep: item.title + ": " + item.reason });
	}
	const html = renderPage(bundle, digest, actionRefs, nonce, options.tasks, audio);
	const file = path.join(directory, "digest.html"); fs.writeFileSync(file, html, { mode: 0o600 });
	let origin = "", closed = false, active = false;
	const tabs = new Set<ServerResponse>();
	let tabTimer: ReturnType<typeof setTimeout> | undefined;
	let lastInteraction = Date.now(); const started = Date.now();
	const idleMs = options.idleMs ?? 60 * 60_000, lifetimeMs = options.lifetimeMs ?? 4 * 60 * 60_000;
	const now = options.now ?? (() => new Date());
	const server = createServer(async (req, res) => {
		res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'; connect-src 'self'; media-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
		const respond = (status: number, data: unknown) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(data)); };
		try {
			const url = new URL(req.url ?? "/", origin);
			if (req.headers.host !== new URL(origin).host) { respond(403, { error: "Invalid host" }); return; }
			const key = req.headers.authorization?.replace(/^Bearer /, "") ?? (req.method === "GET" && ["/", "/presence"].includes(url.pathname) ? url.searchParams.get("key") : "");
			if (!key || Buffer.byteLength(key) !== Buffer.byteLength(token) || !timingSafeEqual(Buffer.from(key), Buffer.from(token))) { respond(403, { error: "Unauthorised" }); return; }
			if (closed) { respond(410, { error: "Server expired" }); return; }
			if (req.method === "GET" && url.pathname === "/") { lastInteraction = Date.now(); res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); return; }
			if (req.method === "GET" && url.pathname === "/presence") {
				if (tabTimer) clearTimeout(tabTimer); tabTimer = undefined;
				tabs.add(res);
				res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
				res.write("retry: 1000\ndata: connected\n\n");
				res.on("close", () => {
					tabs.delete(res);
					if (!closed && tabs.size === 0) {
						// Reloads/reconnections can reclaim ownership during this grace period.
						tabTimer = setTimeout(() => { void close(); }, options.tabCloseMs ?? 5000);
						tabTimer.unref();
					}
				});
				return;
			}
			if (req.method === "GET" && url.pathname === "/health") { respond(200, { active: true }); return; }
			if (req.method !== "POST") { respond(405, { error: "Use POST for actions" }); return; }
			if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json") { respond(403, { error: "Invalid action origin or content type" }); return; }
			// No browser-supplied action parameters are accepted, including prompts or commands.
			if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) > 2) { respond(400, { error: "Actions do not accept parameters" }); return; }
			let body = "";
			for await (const part of req) { body += String(part); if (body.length > 2) { respond(400, { error: "Actions do not accept parameters" }); return; } }
			if (body !== "" && body !== "{}") { respond(400, { error: "Actions do not accept parameters" }); return; }
			if (url.pathname === "/close") { respond(200, { closed: true }); void close(); return; }
			const action = actions.get(url.pathname.startsWith("/actions/") ? url.pathname.slice(9) : "");
			if (!action) { respond(404, { error: "Unknown action" }); return; }
			if (localDate(now(), bundle.timezone) !== bundle.date) { respond(409, { error: "Briefing is from another day; regenerate it" }); return; }
			const target = action.source.account + "/" + action.source.thread?.id;
			const threadKey = "thread:" + target;
			const versionKey = "version:" + target + "/" + action.source.thread?.messages?.map((message) => message.id).join("/");
			let pending = ledger.get(threadKey) ?? ledger.get(versionKey);
			if (!pending) {
				if (active) { respond(429, { error: "Another draft is being prepared" }); return; }
				active = true; lastInteraction = Date.now();
				pending = Promise.resolve().then(() => draft(action.source, action.nextStep, controller.signal)).then((result) => {
					ledger.delete(threadKey); // Confirmed success belongs to this message version only.
					return result;
				}).catch((error: unknown) => {
					if (!(error instanceof UncertainDraftError)) { ledger.delete(threadKey); ledger.delete(versionKey); }
					// An uncertain save stays locked across all later versions of this thread.
					return { error: error instanceof UncertainDraftError ? error.message : "Could not prepare this draft. Review the thread in Gmail and regenerate the digest." };
				}).finally(() => { active = false; lastInteraction = Date.now(); });
				ledger.set(threadKey, pending); ledger.set(versionKey, pending);
			}
			respond(200, await pending);
		} catch { if (!res.headersSent) respond(500, { error: "Action failed; check Gmail Drafts before trying again" }); else res.end(); }
	});
	server.requestTimeout = 190_000; server.headersTimeout = 10_000; server.timeout = 190_000;
	let timer: ReturnType<typeof setInterval> | undefined;
	let closing: Promise<void> | undefined;
	let markClosed: () => void;
	const closedPromise = new Promise<void>(resolve => { markClosed = resolve; });
	function close(): Promise<void> {
		if (closing) return closing;
		closed = true; controller.abort(); if (timer) clearInterval(timer); if (tabTimer) clearTimeout(tabTimer);
		closing = new Promise((resolve) => {
			server.close(() => { fs.rmSync(directory, { recursive: true, force: true }); markClosed(); resolve(); });
			server.closeAllConnections();
		});
		return closing;
	}
	try {
		await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
		const address = server.address(); if (!address || typeof address === "string") throw new Error("No local listener");
		origin = "http://127.0.0.1:" + address.port;
		timer = setInterval(() => {
			for (const tab of tabs) tab.write(": keepalive\n\n");
			if ((!active && Date.now() - lastInteraction >= idleMs) || Date.now() - started >= lifetimeMs) void close();
		}, Math.min(25_000, idleMs));
		timer.unref(); server.unref();
		return { url: origin + "/?key=" + token, fileUrl: pathToFileURL(file).href, directory, closed: closedPromise, close };
	} catch (error) { fs.rmSync(directory, { recursive: true, force: true }); throw error; }
}
