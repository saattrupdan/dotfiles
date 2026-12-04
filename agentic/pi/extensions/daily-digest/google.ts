/** Narrow Google Workspace adapter: reads and unsent drafts, never sending. */
import { spawn } from "node:child_process";
import timers from "node:timers/promises";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

class ProcessFailure extends Error {
	readonly rateLimited: boolean = false;
	constructor(output: string) {
		super("Request failed; check authentication and permissions");
		try {
			const { error } = JSON.parse(output) as { error?: { code?: number; reason?: string } };
			this.rateLimited = error?.code === 429 || (error?.code === 403 && ["rateLimitExceeded", "userRateLimitExceeded"].includes(error.reason ?? ""));
		} catch { /* Non-JSON failures are not known quota rejections. */ }
	}
}

export type GoogleMethod = "gmail.users.getProfile" | "gmail.users.threads.list" | "gmail.users.threads.get" | "gmail.users.drafts.create" | "calendar.calendarList.list" | "calendar.events.list";
export interface Message { id: string; threadId?: string; labelIds?: string[]; snippet?: string; internalDate?: string; payload?: { headers?: { name: string; value: string }[]; mimeType?: string; body?: { data?: string }; parts?: Message["payload"][] } }
export interface Thread { id: string; messages?: Message[] }
export interface Calendar { id: string; summary?: string; accessRole?: string }
export interface CalendarEvent { id: string; created?: string; iCalUID?: string; summary?: string; description?: string; location?: string; htmlLink?: string; status?: string; start?: { date?: string; dateTime?: string }; end?: { date?: string; dateTime?: string }; attendees?: { self?: boolean; responseStatus?: string }[] }
export type Google = <T>(method: GoogleMethod, params: Record<string, unknown>, body?: unknown, signal?: AbortSignal) => Promise<T>;

/** Bounded process execution, no shell; input is piped rather than interpolated. */
export function runProcess(command: string, args: string[], options: { signal?: AbortSignal; input?: string; cwd?: string; timeout?: number; maxOutput?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) { reject(new Error("Request cancelled")); return; }
		const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], cwd: options.cwd, env: options.env });
		let output = "", bytes = 0, settled = false;
		const stop = (error: Error) => { child.kill("SIGKILL"); finish(error); };
		const cancel = () => stop(new Error("Request cancelled"));
		const timer = setTimeout(() => stop(new Error("Request timed out")), options.timeout ?? 30_000);
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true; clearTimeout(timer); options.signal?.removeEventListener("abort", cancel);
			if (error) reject(error); else resolve(output.trim());
		};
		options.signal?.addEventListener("abort", cancel, { once: true });
		child.stdout.on("data", (part: Buffer) => { bytes += part.length; if (bytes > (options.maxOutput ?? 8_000_000)) stop(new Error("Response exceeded size limit")); else output += part.toString("utf8"); });
		// Drain stderr without returning possible account data or credentials.
		child.stderr.resume();
		child.stdin.on("error", () => {});
		child.on("error", () => finish(new Error("Could not start required executable")));
		child.on("close", (code) => finish(code === 0 ? undefined : new ProcessFailure(output)));
		child.stdin.end(options.input);
	});
}

export const google: Google = async <T>(method: GoogleMethod, params: Record<string, unknown>, body?: unknown, signal?: AbortSignal): Promise<T> => {
	const args = [...method.split("."), "--params", JSON.stringify(params), "--format", "json"];
	// The union above is the complete operation allowlist. No caller supplies a shell command.
	if (body !== undefined) args.push("--json", JSON.stringify(body));
	try { return JSON.parse(await runProcess("gws", args, { signal })) as T; }
	catch (error) {
		if (method === "gmail.users.drafts.create" || !(error instanceof ProcessFailure) || !error.rateLimited) throw error;
		// Google enforces per-minute quotas. Give the window time to clear, once.
		// Never replay a write whose first acknowledgement may have been lost.
		await timers.setTimeout(65_000, undefined, { signal });
		return JSON.parse(await runProcess("gws", args, { signal })) as T;
	}
};

/** The login must survive the scheduled digest exiting with failure. */
export async function openGoogleSignIn(): Promise<void> {
	const login = spawn(process.execPath, [fileURLToPath(new URL("../../services/google-login.mjs", import.meta.url))], { detached: true, stdio: "ignore" });
	await once(login, "spawn");
	login.unref();
}

export function header(message: Message, name: string): string {
	return message.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}
export function messageText(message: Message): string {
	const parts: string[] = [];
	function visit(payload: Message["payload"]) {
		if (payload?.mimeType === "text/plain" && payload.body?.data) parts.push(Buffer.from(payload.body.data, "base64url").toString("utf8"));
		for (const part of payload?.parts ?? []) visit(part);
	}
	visit(message.payload);
	return (parts.join("\n") || message.snippet || "").slice(0, 3_000);
}
