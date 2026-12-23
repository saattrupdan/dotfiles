import { ToolProgressQueue } from "../_remote_bridge/progress.ts";
import { expandCommandInput, isInputCommand } from "../_remote_bridge/command-input.ts";
import {
	hasRemoteCommand,
	invokeRemoteCommand,
	clearRemoteCommands,
} from "../_remote_bridge/commands.ts";
/** Control the existing main-profile process over authenticated local IPC. */
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { NativeEnvelope, type CommandStatus } from "../../remote/packages/protocol/src/index.ts";
import { dataDirectory } from "../_remote_bridge/local.ts";
import { currentPrompt, configurePrompts, respondPrompt } from "../_remote_bridge/prompts.ts";
import { missingGuards, clearGuards } from "../_remote_bridge/guards.ts";
import { isIncognito, incognitoRequested } from "../_incognito_state/state.ts";
import { currentLoopCompletion, isLoopActive, onLoopCompletion, suspendLoopForHandoff } from "../_loop_state/state.ts";

import { captureDelivery, PersistenceVerifier, type Delivery } from "./persistence.ts";
import { createLatencyLog, LatencyTelemetry } from "./telemetry.ts";

const required = ["file-protection", "caffeinate", "question", "conversation-name", "incognito"];
type Journal = Record<string, { fingerprint: string; status: CommandStatus; delivery?: Delivery }>;
export default function (pi: ExtensionAPI) {
	if (
		process.env.PI_SUBAGENT_CHILD === "1" ||
		process.argv.includes("-p") ||
		process.argv.includes("--print")
	)
		return;
	const processState = globalThis as typeof globalThis & {
		__piRemoteInstance?: string;
		__piRemoteReload?: { sessionId: string; id: string; failed?: boolean };
	};
	let receipt = processState.__piRemoteReload;
	delete processState.__piRemoteReload;
	if (process.env.PI_REMOTE_RELOAD) {
		const value = process.env.PI_REMOTE_RELOAD;
		delete process.env.PI_REMOTE_RELOAD;
		try {
			const { id, sessionId } = JSON.parse(value);
			if (typeof id === "string" && typeof sessionId === "string") receipt = { id, sessionId };
		} catch {
			receipt = undefined;
		}
	}
	const instanceId = (processState.__piRemoteInstance ??= randomUUID());
	let ctx: ExtensionContext;
	let socket: net.Socket | undefined;
	let reconnect: ReturnType<typeof setTimeout> | undefined;
	const inFlight = new Set<string>();
	let operations = 0;
	let queued = 0;
	let commands = Promise.resolve();
	let epoch = 0;
	let stopped = false;
	let lifecycle = 0;
	let stopping = false;
	let settled = true;
	const background = new Map<string, string[]>();
	const hasBackgroundJobs = () => background.size > 0;
	const isIdle = () => ctx.isIdle() && settled && !hasBackgroundJobs();
	const publishActivity = () => {
		if (registered && visible()) send({
			type: "heartbeat",
			data: { idle: isIdle(), loop: isLoopActive(), prompt: currentPrompt(), runningJobs: [...background.values()].flat().slice(0, 100) },
		});
	};
	let loopIteration = false;
	let retries = 0;
	let registered = false;
	let privateSession = "";
	const dir = dataDirectory();
	const latencyLog = createLatencyLog(path.join(dir, "latency"), instanceId);
	const telemetry = new LatencyTelemetry(record => latencyLog.write(record));
	const journalDir = path.join(dir, "commands");
	fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
	const journalFile = path.join(journalDir, `${instanceId}.json`);
	const journalRoot = globalThis as typeof globalThis & {
		__piRemoteJournals?: Map<string, Journal>;
	};
	const journals = (journalRoot.__piRemoteJournals ??= new Map<string, Journal>());
	let journal: Journal = journals.get(instanceId) ?? {};
	if (!journals.has(instanceId)) {
		try {
			journal = JSON.parse(fs.readFileSync(journalFile, "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT")
				throw new Error("Remote delivery journal cannot be read safely", { cause: error });
		}
		journals.set(instanceId, journal);
	}
	const save = (next = journal) => {
		if (stopped) throw new Error("session_stopped");
		const temp = journalFile + ".tmp";
		fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
		fs.renameSync(temp, journalFile);
		journal = next;
		journals.set(instanceId, next);
	};
	let resync = false;
	const send = (data: unknown) => {
		if (stopped || !socket || socket.destroyed) return;
		if (socket.writableLength > 16 * 1024 * 1024) {
			resync = true;
			return;
		}
		let line = JSON.stringify(data) + "\n";
		if (Buffer.byteLength(line) > 16 * 1024 * 1024)
			line = JSON.stringify({ type: "event", kind: "resnapshot", data: null }) + "\n";
		socket.write(line);
	};
	const visible = () =>
		Boolean(
			ctx &&
			!isIncognito(ctx.sessionManager) &&
			!incognitoRequested() &&
			ctx.sessionManager.getSessionFile(),
		);
	const event = (kind: string, data: unknown) => {
		if (visible() && registered) send({ type: "event", kind, data });
	};
	const publishLoopCompletion = () => {
		const completion = currentLoopCompletion();
		if (!stopped && ctx && completion?.sessionId === ctx.sessionManager.getSessionId())
			event("loop_completed", { id: completion.id, outcome: completion.outcome });
	};
	const unsubscribeCompletion = onLoopCompletion("remote-control", publishLoopCompletion);
	const progress = new ToolProgressQueue((block) => event("tool_progress", block));
	const ack = (id: string, status: CommandStatus, error?: string) => {
		if (stopped) return;
		if (journal[id]?.status === "persisted") {
			status = "persisted";
			error = undefined;
		}
		if (!journal[id]) return;
		save({ ...journal, [id]: { ...journal[id]!, status } });
		if (status === "persisted" || status === "rejected") inFlight.delete(id);
		send({ type: "ack", commandId: id, status, error });
	};
	const reloadBridge = "pi-remote-reload";
	let requestedReload: string | undefined;
	let shellStart: number | undefined;
	pi.on("user_bash", (_event, current) => {
		shellStart = current.sessionManager.getEntries().length;
	});
	const shellActive = () => {
		if (shellStart === undefined) return false;
		const finished = ctx.sessionManager.getEntries().slice(shellStart).some(entry =>
			entry.type === "message" && entry.message.role === "bashExecution");
		if (finished) shellStart = undefined;
		return !finished;
	};
	const canReload = () => registered && !stopping && visible() && ctx.mode === "tui" && isIdle() &&
		!ctx.ui.getEditorText() && !shellActive() &&
		!ctx.hasPendingMessages() && !currentPrompt() && !isLoopActive() && !inFlight.size && queued <= 1;
	pi.registerCommand(reloadBridge, {
		description: "Internal Pi Remote reload handoff",
		async handler(args, command) {
			const id = requestedReload;
			if (!id || args || !canReload() || command.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId()) return;
			requestedReload = undefined;
			try {
				ack(id, "accepted_by_owner");
				processState.__piRemoteReload = { sessionId: ctx.sessionManager.getSessionId(), id };
				await command.reload();
			} finally {
				if (!stopped) {
					delete processState.__piRemoteReload;
					ack(id, "rejected", "reload_failed");
				}
			}
		},
	});
	const capabilities = () => {
		const commands = pi.getCommands();
		const result = commands.filter(c => c.name !== reloadBridge && c.name !== "reload").map((c) => ({
			name: c.name,
			supported: hasRemoteCommand(c.name) || isInputCommand(c),
			reason:
				hasRemoteCommand(c.name) || isInputCommand(c)
					? undefined
					: c.name === "incognito"
						? "Incognito sessions are local-only"
						: "No remote adapter; use the local terminal",
		}));
		for (const name of [
			"resume",
			"new",
			"fork",
			"import",
			"export",
			"login",
			"logout",
			"settings",
			"model",
			"thinking",
			"name",
			"compact",
			"copy",
			"share",
			"session",
			"help",
		])
			if (!result.some((c) => c.name === name))
				result.push({
					name,
					supported: false,
					reason: ["model", "thinking", "name", "compact", "new", "resume"].includes(name)
						? "Use the dedicated Pi Remote control"
						: "Requires local terminal interaction",
				});
		const supported = ctx.mode === "tui" && commands.some(c => c.name === reloadBridge && c.source === "extension");
		result.push({ name: "reload", supported, reason: supported ? undefined : "Reload requires an interactive Pi session" });
		return result;
	};
	const register = () => {
		registered = false;
		if (!visible()) {
			if (
				ctx && isIncognito(ctx.sessionManager) &&
				privateSession !== ctx.sessionManager.getSessionId()
			) {
				privateSession = ctx.sessionManager.getSessionId();
				send({ type: "private", sessionId: privateSession });
			}
			return;
		}
		privateSession = "";
		const missing = missingGuards(required);
		if (missing.length) {
			ctx.ui.setStatus("remote-control", `Remote disabled: missing ${missing.join(", ")}`);
			return;
		}
		send({
			type: "register",
			data: {
				version: 1,
				instanceId: instanceId,
				sessionId: ctx.sessionManager.getSessionId(),
				nativeSessionEnvelope: 1,
				sessionFile: ctx.sessionManager.getSessionFile(),
				cwd: ctx.cwd,
				name: pi.getSessionName() ?? "Untitled",
				pid: process.pid,
				managed: Boolean(process.env.PI_REMOTE_MANAGED),
				tmux: process.env.PI_REMOTE_MANAGED,
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "",
				availableModels: ctx.modelRegistry.getAvailable().map(({ provider, id, name }) => ({ provider, id, name })),
				thinking: pi.getThinkingLevel(),
				capabilities: capabilities(),
				idle: isIdle(),
				loop: isLoopActive(),
				prompt: currentPrompt(),
			},
		});
	};
	const verifier = new PersistenceVerifier();
	let verification: Promise<void> | undefined;
	let verifyAgain = false;
	const persisted = (): Promise<void> => {
		if (verification) { verifyAgain = true; return verification; }
		verification = (async () => {
			do {
				verifyAgain = false;
				if (stopped || !ctx || !visible()) return;
				const generation = lifecycle;
				const pending = Object.entries(journal).flatMap(([id, entry]) =>
					entry.delivery?.session === ctx.sessionManager.getSessionId() &&
					entry.delivery.file === ctx.sessionManager.getSessionFile() &&
					(entry.status === "delivery_unknown" || entry.status === "accepted_by_owner")
						? [{ id, delivery: entry.delivery }] : []);
				const started = performance.now();
				const result = await verifier.verify(pending);
				if (stopped || generation !== lifecycle || !visible()) return;
				if (pending.length) telemetry.persistence(performance.now() - started, result.bytesRead);
				for (const id of result.persisted) ack(id, "persisted");
				drain();
			} while (verifyAgain);
		})().catch(() => { if (!stopped && ctx && visible()) telemetry.persistence(0); }).finally(() => { verification = undefined; });
		return verification;
	};
	const expire = (prompt: { id: string; title: string }) => {
		suspendLoopForHandoff();
		pi.sendMessage(
			{
				customType: "remote:answer-needed",
				content: `Answer needed: ${prompt.title}`,
				display: true,
				details: { promptId: prompt.id },
			},
			{ triggerTurn: false },
		);
		ctx.abort();
		event("prompt.expired", { id: prompt.id, title: prompt.title });
	};
	const drain = () => {
		if (
			stopping &&
			queued === 0 &&
			operations === 0 &&
			inFlight.size === 0 &&
			settled &&
			ctx.isIdle() &&
			!ctx.hasPendingMessages() &&
			!isLoopActive() &&
			!currentPrompt()
		)
			ctx.shutdown();
	};
	const inject = async (id: string, input: string, session: string, images: unknown = []) => {
		const generation = lifecycle;
		const file = ctx.sessionManager.getSessionFile();
		if (!file || session !== ctx.sessionManager.getSessionId()) throw new Error("session_changed");
		if (!ctx.model) throw new Error("no_model_selected");
		const finishAuth = telemetry.remoteAuth();
		let authenticated: boolean;
		try { authenticated = (await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model)).ok; }
		finally { if (!stopped && generation === lifecycle && visible()) finishAuth(); }
		if (!authenticated) throw new Error("model_authentication_missing");
		const delivery = await captureDelivery(file, session);
		if (stopped || generation !== lifecycle || !visible() || session !== ctx.sessionManager.getSessionId()) throw new Error("session_changed");
		save({ ...journal, [id]: { ...journal[id]!, delivery } });
		const text = `<!-- pi-remote-command:${id} -->\n${input}`;
		const parsedImages = Array.isArray(images)
			? images.filter((p): p is { type: "image"; data: string; mimeType: string } =>
					Boolean(p && typeof p === "object" && (p as { type: string }).type === "image"),
				)
			: [];
		inFlight.add(id);
		pi.sendUserMessage([{ type: "text", text }, ...parsedImages], {
			deliverAs: "steer",
			expandPromptTemplates: false,
		});
	};
	const dispatch = async (raw: unknown, images: unknown) => {
		if (stopped) return;
		const envelope = NativeEnvelope.parse(raw);
		const id = envelope.commandId;
		if (!visible() || envelope.sessionId !== ctx.sessionManager.getSessionId()) {
			send({ type: "ack", commandId: id, status: "rejected", error: "not_owner" });
			return;
		}
		if (envelope.epoch !== epoch) {
			send({ type: "ack", commandId: id, status: "rejected", error: "stale_epoch" });
			return;
		}
		telemetry.remoteDispatch();
		const fingerprint = createHash("sha256").update(JSON.stringify(envelope)).digest("hex");
		if (journal[id]) {
			if (journal[id]!.fingerprint !== fingerprint) {
				send({ type: "ack", commandId: id, status: "rejected", error: "command_id_conflict" });
				return;
			}
			await persisted();
			send({ type: "ack", commandId: id, status: journal[id]!.status });
			return;
		}
		save({ ...journal, [id]: { fingerprint, status: "delivery_unknown" } });
		const command = envelope.command;
		if (processState.__piRemoteReload || (stopping && !["stop_run", "answer"].includes(command.action))) {
			ack(id, "rejected", "session_stopping");
			return;
		}
		operations++;
		try {
			switch (command.action) {
				case "message":
					await inject(id, command.text, envelope.sessionId, images);
					break;
				case "stop_run":
					suspendLoopForHandoff();
					ctx.abort();
					ack(id, "accepted_by_owner");
					break;
				case "stop_session":
					suspendLoopForHandoff();
					stopping = true;
					ack(id, "accepted_by_owner");
					drain();
					break;
				case "answer":
					respondPrompt(command.promptId, command.answer);
					ack(id, "accepted_by_owner");
					break;
				case "rename":
					pi.setSessionName(command.name);
					ack(id, "persisted");
					register();
					break;
				case "thinking":
					pi.setThinkingLevel(command.level);
					ack(id, "persisted");
					register();
					break;
				case "model": {
					const model = ctx.modelRegistry.find(command.provider, command.model);
					if (!model || !(await pi.setModel(model))) throw new Error("unsupported_model");
					ack(id, "persisted");
					register();
					break;
				}
				case "reload":
					if (!canReload()) throw new Error("agent_busy");
					if (!capabilities().some(c => c.name === "reload" && c.supported)) throw new Error("unsupported_command");
					requestedReload = id;
					try {
						pi.sendUserMessage("/" + reloadBridge, { expandPromptTemplates: true });
						if (requestedReload) throw new Error("reload_unavailable");
					} finally {
						requestedReload = undefined;
					}
					break;
				case "compact":
					if (!isIdle()) throw new Error("agent_busy");
					ctx.compact({
						onComplete: () => {
							ack(id, "persisted");
							event("snapshot", ctx.sessionManager.buildSessionProjection().messages);
						},
						onError: () => ack(id, "rejected", "compact_failed"),
					});
					ack(id, "accepted_by_owner");
					break;
				case "slash":
					if ([reloadBridge, "reload"].includes(command.name)) throw new Error("unsupported_command");
					if (!hasRemoteCommand(command.name)) {
						const input = await expandCommandInput(pi, ctx, command.name, command.args);
						if (input === undefined) throw new Error("unsupported_command");
						await inject(id, input, envelope.sessionId);
						break;
					}
					if (
						["fast", "allow-long-context"].includes(command.name) &&
						!["", "off"].includes(command.args.trim())
					)
						throw new Error("invalid_command_arguments");
					if (
						command.name === "fast" &&
						command.args.trim() !== "off" &&
						ctx.model?.provider !== "openai-codex"
					)
						throw new Error("unsupported_model");
					if (
						command.name === "caffeinate" &&
						!["", "on", "off", "status"].includes(command.args.trim())
					)
						throw new Error("invalid_command_arguments");
					await invokeRemoteCommand(command.name, command.args, ctx);
					ack(id, "accepted_by_owner");
					break;
			}
		} catch (error) {
			ack(
				id,
				stopped ? "delivery_unknown" : "rejected",
				error instanceof Error ? error.message : "command_failed",
			);
		} finally {
			operations--;
			if (!stopped) drain();
		}
	};
	const connect = () => {
		if (stopped) return;
		let buffer = "";
		const next = net.connect(path.join(dir, "broker.sock"));
		socket = next;
		next.setEncoding("utf8");
		next.on("connect", () => {
			try {
				send({ secret: fs.readFileSync(path.join(dir, "ipc.key"), "utf8").trim() });
			} catch {
				next.destroy();
			}
		});
		next.on("data", (chunk) => {
			buffer += chunk;
			if (buffer.length > 20 * 1024 * 1024) {
				next.destroy();
				return;
			}
			let index: number;
			while ((index = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				try {
					const value = JSON.parse(line);
					if (value.type === "ready") {
						retries = 0;
						privateSession = "";
						register();
					}
					if (value.type === "registered") {
						epoch = value.epoch;
						registered = true;
						const reload = receipt;
						if (reload && reload.sessionId === ctx.sessionManager.getSessionId()) {
							const status = reload.failed ? "rejected" : "persisted";
							if (journal[reload.id]) {
								ack(reload.id, status);
								receipt = undefined;
							} else send({ type: "ack", commandId: reload.id, status });
						}
						if (hasBackgroundJobs()) publishActivity();
						ctx.ui.setStatus("remote-control", undefined);
						persisted();
						for (const [id, entry] of Object.entries(journal))
							send({ type: "ack", commandId: id, status: entry.status });
						event("snapshot", ctx.sessionManager.buildSessionProjection().messages);
						progress.replay();
						publishLoopCompletion();
					}
					if (value.type === "command") {
						queued++;
						commands = commands
							.then(() => dispatch(value.envelope, value.images))
							.catch(() => {
								next.destroy();
							})
							.finally(() => {
								queued--;
								if (!stopped) drain();
							});
					}
				} catch {
					next.destroy();
				}
			}
		});
		next.on("drain", () => {
			if (resync && !stopped) {
				resync = false;
				event("resnapshot", null);
				for (const [id, entry] of Object.entries(journal))
					send({ type: "ack", commandId: id, status: entry.status });
			}
		});
		next.on("error", () => {});
		next.on("close", () => {
			registered = false;
			if (!stopped) {
				reconnect = setTimeout(
					connect,
					Math.min(30000, 500 * 2 ** Math.min(retries++, 6)) + Math.random() * 300,
				);
				reconnect.unref();
			}
		});
	};
	const heartbeat = setInterval(() => {
		if (!ctx) return;
		if (!visible()) {
			progress.clear();
			if (registered) {
				send({ type: "unregister" });
				registered = false;
			}
			register();
			return;
		}
		if (socket && !socket.destroyed && !registered) register();
		publishActivity();
		drain();
	}, 5000);
	heartbeat.unref();
	pi.on("session_start", (_e, next) => {
		ctx = next;
		lifecycle++;
		telemetry.reset();
		shellStart = undefined;
		inFlight.clear();
		for (const [id, entry] of Object.entries(journal)) {
			if (entry.delivery?.session === ctx.sessionManager.getSessionId() && (entry.status === "delivery_unknown" || entry.status === "accepted_by_owner")) inFlight.add(id);
		}
		settled = true;
		background.clear();
		pi.events.emit("background:request-state", undefined);
		loopIteration = isLoopActive();
		progress.clear();
		configurePrompts({ publish: (prompt) => event("prompt", prompt), expire });
		if (!socket) connect();
		else register();
	});
	pi.on("session_before_switch", () => {
		if (operations || inFlight.size) return { cancel: true };
		progress.clear();
		if (registered) {
			send({ type: "unregister" });
			registered = false;
		}
	});
	pi.on("session_before_fork", () => {
		if (operations || inFlight.size) return { cancel: true };
		progress.clear();
		if (registered) {
			send({ type: "unregister" });
			registered = false;
		}
	});
	pi.on("before_agent_start", (event) => { if (visible()) telemetry.preflight(event.messageType === "user"); else telemetry.reset(); });
	pi.on("before_provider_request", () => { if (visible()) telemetry.request(); else telemetry.reset(); });
	pi.on("before_provider_headers", () => { if (visible()) telemetry.headers(); else telemetry.reset(); });
	pi.on("after_provider_response", (event) => { if (visible()) telemetry.response(event.status); else telemetry.reset(); });
	pi.on("provider_stream_event", () => { if (visible()) telemetry.providerEvent(); else telemetry.reset(); });
	pi.on("input", (event) => {
		if (!visible()) { telemetry.reset(); return; }
		telemetry.input(event.source, event.streamingBehavior !== undefined || !ctx.isIdle());
		if (stopping && event.source !== "extension") return { action: "handled" };
		// Input observation precedes native model/auth validation; it is not acceptance.
	});
	pi.on("agent_start", (_e, next) => {
		ctx = next;
		settled = false;
		loopIteration = isLoopActive();
		progress.clear();
		if (visible()) telemetry.started();
		event("agent_start", null);
	});
	pi.on("agent_settled", async (_e, next) => {
		ctx = next;
		settled = true;
		progress.clear();
		await persisted();
		if (stopped || next !== ctx) return;
		telemetry.settled();
		event("agent_settled", { loopIteration, backgroundJobs: hasBackgroundJobs() });
		event("snapshot", next.sessionManager.buildSessionProjection().messages);
		drain();
	});
	pi.events.on("background:state", (value) => {
		const data = value as { owner: string; sessionId: string; count: number; labels?: string[] };
		if (!ctx || data.sessionId !== ctx.sessionManager.getSessionId()) return;
		if (data.count > 0) background.set(data.owner, Array.from({ length: Math.min(100, data.count) }, (_, index) =>
			data.labels?.[index]?.trim().slice(0, 120) || "Background job"));
		else background.delete(data.owner);
		publishActivity();
	});
	pi.events.on("thinking-status:override", (data) => {
		const label =
			data && typeof data === "object" ? (data as { label?: unknown }).label : undefined;
		event("working_override", { label: typeof label === "string" ? label : null });
	});
	pi.on("message_update", (eventData) => {
		if (visible()) telemetry.delta(eventData.assistantMessageEvent.type); else telemetry.reset();
		event("message_update", eventData.message);
	});
	pi.on("message_end", (eventData) => {
		event("message_end", eventData.message);
		setImmediate(() => {
			if (!stopped && ctx && visible()) void persisted();
		});
	});
	pi.on("tool_execution_start", (e) =>
		event("tool_execution_start", { toolCallId: e.toolCallId, name: e.toolName }),
	);
	pi.on("tool_execution_update", (e) => {
		if (e.toolName !== "subagent" && e.toolName !== "codemode") return;
		if (!visible()) {
			progress.clear();
			return;
		}
		progress.update(e.toolCallId, e.toolName, e.args, e.partialResult, ctx.ui.theme);
	});
	pi.on("tool_execution_end", (e) => {
		progress.end(e.toolCallId);
		event("tool_execution_end", { toolCallId: e.toolCallId, name: e.toolName, isError: e.isError });
	});
	pi.on("session_tree", (_e, next) => {
		ctx = next;
		event("snapshot", next.sessionManager.buildSessionProjection().messages);
	});
	pi.on("session_compact", (_e, next) => {
		ctx = next;
		event("snapshot", next.sessionManager.buildSessionProjection().messages);
	});
	pi.on("model_select", (_e, next) => {
		ctx = next;
		register();
	});
	pi.on("thinking_level_select", (_e, next) => {
		ctx = next;
		register();
	});
	pi.on("session_info_changed", (e) => event("session_info_changed", e));
	pi.on("session_shutdown", async () => {
		stopped = true;
		lifecycle++;
		unsubscribeCompletion();
		progress.clear();
		clearGuards();
		clearRemoteCommands();
		clearInterval(heartbeat);
		if (reconnect) clearTimeout(reconnect);
		configurePrompts();
		socket?.destroy();
		ctx?.ui.setStatus("remote-control", undefined);
		await verification;
		await latencyLog.flush();
	});
}
