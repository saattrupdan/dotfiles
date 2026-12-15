import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

type Stage = "submit_observed" | "preflight_reached" | "agent_started" | "request_prepared" | "first_stream_delta" | "remote_dispatch" | "remote_auth_start" | "remote_auth_finished" | "persistence_checked" | "persistence_failed" | "request_headers_prepared" | "provider_response" | "first_provider_event";
export type LatencyRecord = {
	stage: Stage; atMs: number; trace: string; elapsedMs?: number;
	submission?: string; run?: string; request?: string;
	source?: "interactive" | "rpc" | "extension" | "unknown"; queued?: boolean; bytesRead?: number; attempt?: string; status?: number;
};

export class LatencyTelemetry {
	private trace = randomUUID();
	private inputs: { id: string; at: number }[] = [];
	private run?: string;
	private preflightAt?: number;
	private activeRequest?: { id: string; at: number; streamed: boolean };
	private attempt?: { id: string; at: number; streamed: boolean };

	constructor(private write: (record: LatencyRecord) => void, private clock = () => performance.now()) {}

	reset() {
		this.trace = randomUUID(); this.inputs = []; this.run = undefined;
		this.preflightAt = undefined; this.activeRequest = undefined; this.attempt = undefined;
	}

	input(source: string, queued: boolean) {
		const input = { id: randomUUID(), at: this.clock() };
		if (!queued && !this.run) this.inputs = [...this.inputs, input].slice(-2);
		this.emit("submit_observed", { submission: input.id, queued, source: source === "interactive" || source === "rpc" || source === "extension" ? source : "unknown" });
	}

	preflight(userMessage = true) {
		this.run = randomUUID(); this.activeRequest = undefined; this.preflightAt = this.clock();
		const input = userMessage && this.inputs.length === 1 ? this.inputs[0] : undefined;
		this.emit("preflight_reached", { submission: input?.id, elapsedMs: input ? this.preflightAt - input.at : undefined });
		this.inputs = [];
	}

	started() { this.emit("agent_started"); }

	request() {
		this.run ??= randomUUID();
		this.activeRequest = { id: randomUUID(), at: this.clock(), streamed: false };
		this.attempt = undefined;
		this.emit("request_prepared", { elapsedMs: this.preflightAt === undefined ? undefined : this.clock() - this.preflightAt });
		this.preflightAt = undefined;
	}

	headers() {
		if (!this.activeRequest) return;
		this.attempt = { id: randomUUID(), at: this.clock(), streamed: false };
		this.emit("request_headers_prepared");
	}
	response(status: number) {
		if (!this.attempt) return;
		this.emit("provider_response", { status, elapsedMs: this.clock() - this.attempt.at });
	}
	providerEvent() {
		if (!this.attempt || this.attempt.streamed) return;
		this.attempt.streamed = true;
		this.emit("first_provider_event", { elapsedMs: this.clock() - this.attempt.at });
	}
	delta(type: string) {
		if (!this.activeRequest || this.activeRequest.streamed || !["thinking_delta", "text_delta", "toolcall_delta"].includes(type)) return;
		this.activeRequest.streamed = true;
		this.emit("first_stream_delta", { elapsedMs: this.clock() - this.activeRequest.at });
	}

	remoteDispatch() { this.emit("remote_dispatch"); }
	remoteAuth() {
		const at = this.clock();
		this.emit("remote_auth_start");
		return () => this.emit("remote_auth_finished", { elapsedMs: this.clock() - at });
	}
	persistence(elapsedMs: number, bytesRead?: number) {
		this.emit(bytesRead === undefined ? "persistence_failed" : "persistence_checked", { elapsedMs, bytesRead });
	}
	settled() { this.inputs = []; this.run = undefined; this.activeRequest = undefined; this.preflightAt = undefined; this.attempt = undefined; }

	private emit(stage: Stage, fields: Partial<LatencyRecord> = {}) {
		try {
			this.write({ stage, atMs: this.clock(), trace: this.trace, run: this.run, request: this.activeRequest?.id, attempt: this.attempt?.id, ...fields });
		} catch { return; }
	}
}

export function createLatencyLog(directory: string, instance: string) {
	const file = path.join(directory, instance + ".jsonl");
	let initialized = false;
	let queued: string[] = [];
	let writing: Promise<void> | undefined;
	const initialize = async () => {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await chmod(directory, 0o700);
		const files = await readdir(directory);
		const old = await Promise.all(files.filter(name => /^[0-9a-f-]{36}\.jsonl(?:\.1)?$/.test(name)).map(async name => ({ name, info: await stat(path.join(directory, name)) })));
		old.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
		for (const [index, entry] of old.entries()) {
			if (index >= 62 || Date.now() - entry.info.mtimeMs > 7 * 86400000) await unlink(path.join(directory, entry.name)).catch(() => {});
		}
		initialized = true;
	};
	const start = () => {
		if (writing) return;
		writing = (async () => {
			if (!initialized) await initialize();
			while (queued.length) {
				const text = queued.splice(0).join("");
				const size = await stat(file).then(info => info.size, () => 0);
				if (size + Buffer.byteLength(text) > 512 * 1024) await rename(file, file + ".1").catch(() => {});
				await appendFile(file, text, { mode: 0o600 });
				await chmod(file, 0o600);
			}
		})().catch(() => { queued = []; }).finally(() => { writing = undefined; if (queued.length) start(); });
	};
	return {
		write(record: LatencyRecord) {
			if (queued.length >= 128) return;
			const { stage, atMs, trace, elapsedMs, submission, run, request, source, queued: pending, bytesRead, attempt, status } = record;
			queued.push(JSON.stringify({ version: 1, timestamp: Date.now(), stage, atMs, trace, elapsedMs, submission, run, request, source, queued: pending, bytesRead, attempt, status }) + "\n");
			start();
		},
		async flush() { while (writing) await writing; },
	};
}
