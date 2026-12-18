/**
 * Desktop notifications for attention-worthy agent events.
 *
 * Fires a macOS Notification Center alert (with a gentle sound) when the
 * orchestrator agent:
 *
 *  - asked the user a question (the `question` tool is about to run),
 *  - finished the entire workflow normally with no errors (agent loop ended,
 *    ready for next prompt),
 *  - failed or was aborted with a non-retryable error (last assistant message
 *    has stopReason "error" or "aborted").
 *
 * Note:
 *  - The "finished" notification is suppressed if any tool errors occurred
 *    during the turn, even if the agent recovered and finished anyway.
 *  - The "failed" notification is suppressed for transient/retryable errors
 *    (rate limits, Codex overloads, tool timeouts, network errors, Node version mismatches)
 *    that Pi automatically recovers from.
 *  - Notifications fire after native settlement, not on intermediate `turn_end`
 *    events within multi-step workflows (e.g., planner → builders → reviewer).
 *  - Finished notifications are suppressed while background jobs remain in this session.
 *  - Completion and failure notifications are suppressed while `/loop` is active.
 *    Extension-injected retry loops (e.g., rate-limit-retry's 429/WebSocket
 *    retries, double-check's nudge turns) are suppressed via the retry state
 *    signal or their injected user prompts.
 *
 * The notification reaches the user even when the terminal is not focused
 * (that's the whole point — macOS surfaces it system-wide). In iTerm2, the
 * terminal-notifier helper makes alerts clickable: a click runs AppleScript
 * that reveals the originating window, tab, and pane. Alerts are suppressed
 * when that iTerm2 pane is already active and iTerm2 is frontmost; pending
 * alerts are dismissed when the user returns to that pane. In Holi, the
 * existing `holi agent notify` command delivers inbox entries and native
 * banners, with session links when Holi accepts interactive Pi session ids.
 * Holi handles focus suppression and click-to-open. Other terminal hosts remain silent.
 *
 * Orchestrator-only: subagent processes never have a UI and their question
 * dialogs are bridged to the parent — the parent's own listeners already
 * see those, so subagent-side notifications would just duplicate noise.
 *
 * Non-interactive mode: when Pi runs with `-p` (print/headless mode), there
 * is no UI and notifications are suppressed to avoid unwanted noise in
 * scripted / CI contexts.
 *
 * macOS-only. On other platforms the extension loads but does nothing.
 */

import { spawn } from "node:child_process";
import * as os from "node:os";
import { isAbsolute } from "node:path";

import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isLoopActive, onLoopCompletion } from "../_loop_state/state.ts";
import { createNotificationDelivery, type NotificationDelivery, type NotificationOrigin, type NotificationSender, type NotificationTrace } from "./delivery.ts";
import { isTransientCodexError, isTransientWebSocketClosure, RETRY_STATE_EVENT } from "../rate-limit-retry/index.ts";

const IS_MACOS = os.platform() === "darwin";

// Built-in /System/Library/Sounds/*.aiff names. All chosen to be short and
// gentle; Basso is the lowest-pitched of the bunch, used for failures.
const SOUND_FINISHED = "Glass";
const SOUND_QUESTION = "Tink";
const SOUND_FAILED = "Basso";

const ORIGIN_ENTRY = "notify-holi-origin";
// A new conversation has no entries yet; keep its physical host across /new and /reload.
const hostState = (globalThis as typeof globalThis & {
	__piNotifyHost?: { origin?: NotificationOrigin };
}).__piNotifyHost ??= {};
let delivery: NotificationDelivery | undefined;
let hasUI = false;
let sessionManager: { getSessionName(): string | undefined } | undefined;

function getSessionName(): string {
	if (!sessionManager) return "";
	try {
		return sessionManager.getSessionName() || "";
	} catch {
		return "";
	}
}

function quoteForShell(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function isOriginatingITermPaneFocused(sessionID: string, callback: (focused: boolean) => void): void {
	const script = `
		on run argv
			set targetID to item 1 of argv
			tell application "System Events"
				if not (exists application process "iTerm2") then return "false"
				if not frontmost of application process "iTerm2" then return "false"
			end tell
			tell application "iTerm2"
				try
					if id of current session of current window is targetID then return "true"
				end try
			end tell
			return "false"
		end run
	`.trim();

	let settled = false;
	let output = "";
	const finish = (focused: boolean) => {
		if (settled) return;
		settled = true;
		callback(focused);
	};

	try {
		const p = spawn("/usr/bin/osascript", ["-e", script, sessionID], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		const timeout = setTimeout(() => {
			p.kill();
			finish(false);
		}, 1_000);
		p.stdout?.setEncoding("utf8");
		p.stdout?.on("data", (chunk: string) => {
			output += chunk;
		});
		p.on("error", () => {
			clearTimeout(timeout);
			finish(false);
		});
		p.on("close", (code) => {
			clearTimeout(timeout);
			finish(code === 0 && output.trim() === "true");
		});
	} catch {
		finish(false);
	}
}

type FocusCheck = (sessionID: string, callback: (focused: boolean) => void) => void;

// Poll only while this session has alerts in Notification Center. iTerm2 does
// not send Pi a pane-focus event, so use the same focused-pane check that
// suppresses alerts at delivery time.
export function createDismissalTracker(
	sessionID: string,
	isFocused: FocusCheck,
	remove: (group: string) => void,
	schedule: (poll: () => void) => () => void = (poll) => {
		const timer = setInterval(poll, 1_500);
		timer.unref();
		return () => clearInterval(timer);
	},
): (group: string) => void {
	const groups = new Set<string>();
	let cancelPolling: (() => void) | undefined;
	let checking = false;
	const poll = () => {
		if (checking || groups.size === 0) return;
		checking = true;
		isFocused(sessionID, (focused) => {
			checking = false;
			if (!focused) return;
			const toRemove = [...groups];
			groups.clear();
			cancelPolling?.();
			cancelPolling = undefined;
			for (const group of toRemove) remove(group);
		});
	};
	return (group) => {
		groups.add(group);
		cancelPolling ??= schedule(poll);
	};
}

const dismissalTrackers = new Map<string, ReturnType<typeof createDismissalTracker>>();
let notificationSequence = 0;

function removeNotification(group: string): void {
	try {
		const p = spawn("terminal-notifier", ["-remove", group], { stdio: "ignore", detached: true });
		p.on("error", () => {});
		p.unref();
	} catch {
		// Notification removal is best-effort.
	}
}

export function createITermNotifier(
	isFocused: FocusCheck = isOriginatingITermPaneFocused,
	launch: typeof spawn = spawn,
	trace?: NotificationTrace,
): NotificationSender {
	return (title, body, sound, signal) => {
		if (signal?.aborted) return;
		if (process.env.TERM_PROGRAM !== "iTerm.app") return;
		const rawSessionID = process.env.ITERM_SESSION_ID;
		if (!rawSessionID) return;
		const sessionID = rawSessionID.slice(rawSessionID.indexOf(":") + 1);

		const focusScript = `
			on run argv
				set targetID to item 1 of argv
				tell application "iTerm2"
					repeat with aWindow in windows
						repeat with aTab in tabs of aWindow
							repeat with aSession in sessions of aTab
								if id of aSession is targetID then
									activate
									select aTab
									select aSession
									-- Selecting the window last gives it keyboard focus.
									-- Selecting a session alone only activates its pane within the tab.
									select aWindow
									return
								end if
							end repeat
						end repeat
					end repeat
				end tell
			end run
		`.trim();
		const clickCommand = `/usr/bin/osascript -e ${quoteForShell(focusScript)} ${quoteForShell(sessionID)}`;

		const sendNotification = () => {
			try {
				// terminal-notifier treats leading JSON/quote/bracket characters as
				// argument syntax unless escaped (e.g. {"detail":"Rate limit exceeded"}).
				const message = /^[{[('"]/.test(body) ? `\\${body}` : body;
				const group = `pi-${process.pid}-${Date.now()}-${++notificationSequence}`;
				trace?.("delivery_attempted", { transport: "iterm" });
				const p = launch(
					"terminal-notifier",
					["-title", title, "-message", message, "-sound", sound, "-execute", clickCommand, "-group", group],
					{ stdio: "ignore", detached: true },
				);
				p.on("error", () => { trace?.("delivery_failed", { transport: "iterm" }); });
				p.unref();
				let track = dismissalTrackers.get(sessionID);
				if (!track) {
					track = createDismissalTracker(sessionID, isOriginatingITermPaneFocused, removeNotification);
					dismissalTrackers.set(sessionID, track);
				}
				track(group);
			} catch {
				trace?.("delivery_failed", { transport: "iterm" });
				// Best-effort: don't fail the agent when terminal-notifier is unavailable.
			}
		};

		// Treat the focus check as best-effort. If AppleScript fails or times out,
		// show the notification rather than risk silently losing an alert.
		isFocused(sessionID, (focused) => {
			if (focused || signal?.aborted) trace?.("delivery_skipped", { transport: "iterm", reason: signal?.aborted ? "cancelled" : "focused" });
			else sendNotification();
		});
	};
}

function savedOrigin(ctx: ExtensionContext): NotificationOrigin | undefined {
	for (const entry of [...ctx.sessionManager.getEntries()].reverse()) {
		if (entry.type !== "custom" || entry.customType !== ORIGIN_ENTRY) continue;
		const origin = entry.data as Partial<NotificationOrigin> | null;
		if (origin && typeof origin.cwd === "string" && isAbsolute(origin.cwd) &&
			typeof origin.conversationId === "string" && origin.conversationId.length > 0) {
			return { cwd: origin.cwd, conversationId: origin.conversationId };
		}
	}
	return undefined;
}

async function notify(title: string, body: string, sound: string, signal?: AbortSignal): Promise<void> {
	if (!IS_MACOS || !hasUI) return;
	// Prefix the title with the session name if available (format: "Session — Title")
	const name = getSessionName();
	const fullTitle = name ? `${name} — ${title}` : title;
	await delivery?.send(fullTitle, body, sound, signal);
}

function truncate(s: string, max = 120): string {
	const clean = s.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function isInjectedContinuationPrompt(text: string): boolean {
	return (
		text.startsWith("you hit a rate limit") ||
		text.includes("http 429") ||
		text.startsWith("your last turn ended on a tool call") ||
		text.startsWith("stop — this tool call was deliberately blocked") ||
		text.includes("the original tool call was blocked once") ||
		text.includes("retry the exact original tool call now") ||
		text.startsWith("re-reading the same path won't show more") ||
		text.startsWith("you already have the body of") ||
		(text.startsWith("you just called `") && text.includes("with identical arguments")) ||
		text.startsWith("alternating loop detected:")
	);
}

function isRetryableBlockedAbort(stopReason: string | undefined, errorMessage: string | undefined): boolean {
	if (stopReason !== "aborted") return false;
	const msg = errorMessage?.toLowerCase() ?? "";
	return (
		msg.length === 0 ||
		msg === "operation aborted" ||
		msg.includes("block") ||
		msg.includes("tool call")
	);
}

export default function (
	pi: ExtensionAPI,
	send: NotificationSender = notify,
	makeDelivery = createNotificationDelivery,
) {
	// Subagent children don't drive a UI; the orchestrator gets the events
	// that actually matter to the human.
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	if (!IS_MACOS) return;

	let activeSessionId: string | undefined;
	let run = 0;
	const trace: NotificationTrace = (phase, fields) => {
		try { pi.appendEntry("notify:trace", { phase, pid: process.pid, run, ...fields }); } catch { return; }
	};
	const tracedSend: NotificationSender = (title, body, sound, signal) => {
		trace("selected", { kind: title === "Pi finished" ? "finished" : title === "Pi failed" ? "failed" : "question" });
		return send(title, body, sound, signal);
	};
	let completionAlerts = new AbortController();
	const cancelCompletion = () => { completionAlerts.abort(); completionAlerts = new AbortController(); };
	const background = new Map<string, number>();
	pi.events.on("background:state", (value) => {
		const data = value as { owner: string; sessionId: string; count: number };
		if (data.sessionId !== activeSessionId) return;
		if (data.count > 0) background.set(data.owner, data.count);
		else background.delete(data.owner);
	});

	const unsubscribeCompletion = onLoopCompletion("notify", (completion, ctx) => {
		hasUI = ctx.hasUI;
		sessionManager = ctx.sessionManager;
		trace("loop_completed", { outcome: completion.outcome, backgroundOwners: background.size });
		if (completion.outcome === "finished") {
			if (!background.size) tracedSend("Pi finished", "Ready for your next prompt.", SOUND_FINISHED, completionAlerts.signal);
		} else tracedSend("Pi failed", "Loop stopped before completion.", SOUND_FAILED, completionAlerts.signal);
	});
	pi.on("session_shutdown", () => { completionAlerts.abort(); unsubscribeCompletion(); });
	let loopIteration = false;
	let ending: AgentEndEvent | undefined;
	pi.on("agent_start", () => { run++; cancelCompletion(); loopIteration = isLoopActive(); ending = undefined; });
	let retrying = false;
	pi.events.on(RETRY_STATE_EVENT, (data) => {
		retrying = (data as { retrying: boolean }).retrying;
	});

	pi.on("session_start", async (_event, ctx) => {
		cancelCompletion();
		ending = undefined;
		activeSessionId = ctx.sessionManager.getSessionId();
		background.clear();
		pi.events.emit("background:request-state", undefined);
		// In non-interactive / print mode (pi -p "..."), there's no UI and
		// notifications would be unwanted noise. Gate on ctx.hasUI.
		hasUI = ctx.hasUI;
		sessionManager = ctx.sessionManager;
		if (hasUI && send === notify) {
			const saved = savedOrigin(ctx);
			const origin = saved ?? hostState.origin ?? { cwd: ctx.cwd, conversationId: ctx.sessionManager.getSessionId() };
			delivery = makeDelivery(origin, {
				sendITerm: createITermNotifier(undefined, undefined, trace),
				trace,
				rememberOrigin: (verified) => {
					hostState.origin = verified;
					if (saved?.cwd !== verified.cwd || saved.conversationId !== verified.conversationId) {
						pi.appendEntry(ORIGIN_ENTRY, verified);
					}
				},
			});
			await delivery.ready;
		}
		retrying = false;
		loopIteration = isLoopActive();
	});

	pi.on("tool_call", async (event) => {
		if (event.toolName !== "question") return;
		const input = event.input as { questions?: Array<{ question?: unknown }> } | undefined;
		const first = input?.questions?.[0]?.question;
		const preview = typeof first === "string" && first.length > 0 ? truncate(first) : "Pi needs your input.";
		await tracedSend("Pi has a question", preview, SOUND_QUESTION);
	});

	// Capture endings, but notify only after native repair/retry continuations settle.
	// Background work suppresses that candidate until its result-handling run settles.
	// /loop completion still belongs to the loop owner's asynchronous terminal verdict.
	pi.on("agent_end", (event) => { ending = event; });
	pi.on("agent_settled", async (settlement) => {
		const event = ending;
		ending = undefined;
		const msgs = event?.messages ?? [];
		const last = msgs.at(-1);
		const handoff = last?.role === "toolResult" && !last.isError &&
			(last.details as { worktreeHandoff?: boolean } | undefined)?.worktreeHandoff === true;
		trace("settled", {
			handoff, aborted: settlement.aborted, ending: Boolean(event), retrying,
			loopIteration, loopActive: isLoopActive(), backgroundOwners: background.size,
			cleanupContinuation: msgs.some(message => message.role === "custom" && message.customType === "git-worktree-isolation:cleanup-complete"),
		});
		if (!event || settlement.aborted) return;
		// A quiet retry can finish its low-level agent run before continuing.
		// Loop iterations also end agent runs without needing user attention.
		if (retrying || loopIteration || isLoopActive()) return;
		// Cleanup deliberately terminates this run before the launcher resumes it
		// on main. The accepted tool result marks that handoff, not completion.
		if (handoff) return;

		// Skip notifications for extension-injected nudge/block loops. The retry
		// extension uses the state signal above; other extensions are detected by
		// their injected user prompts.
		let lastUserMsg: { role?: string; content?: string | Array<{ text?: string }> } | undefined;
		for (let i = msgs.length - 1; i >= 0; i--) {
			const msg = msgs[i] as { role?: string; content?: string | Array<{ text?: string }> };
			if (msg?.role === "user") {
				lastUserMsg = msg;
				break;
			}
		}
		if (lastUserMsg) {
			const content = Array.isArray(lastUserMsg.content)
				? lastUserMsg.content.map((b) => b.text ?? "").join("\n")
				: lastUserMsg.content ?? "";
			const text = typeof content === "string" ? content.toLowerCase() : "";
			if (isInjectedContinuationPrompt(text))
				return;
		}

		// Walk from the end to find the most recent assistant message — tool
		// results may have been appended after it.
		let stopReason: string | undefined;
		let errorMessage: string | undefined;
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i] as { role?: string; stopReason?: string; errorMessage?: string };
			if (m?.role === "assistant") {
				stopReason = m.stopReason;
				errorMessage = m.errorMessage;
				break;
			}
		}
		if (stopReason === "error" || stopReason === "aborted") {
			if (isRetryableBlockedAbort(stopReason, errorMessage)) return;

			// Skip notifications for transient/retryable errors:
			// - "terminated" = Node.js version mismatch (Node 26 undici bug), auto-recovers
			// - rate-limit and Codex overload errors, Pi retries automatically
			// - tool_call_timeout = tool call timed out, Pi retries automatically
			// - http_error = transient network errors, Pi retries automatically
			// Only notify for blocking errors where no retries are attempted.
			const msg = errorMessage?.toLowerCase() ?? "";
			if (
				msg === "terminated" ||
				msg.includes("429") ||
				msg.includes("rate limit") ||
				msg.includes("rate-limited") ||
				msg.includes("rate_limited") ||
				msg.includes("too many requests") ||
				msg.includes("our servers are currently overloaded. please try again later.") ||
				isTransientCodexError(errorMessage) ||
				msg.includes("tool_call_timeout") ||
				msg.includes("http_error") ||
				isTransientWebSocketClosure(errorMessage)
			)
				return;
			const detail = errorMessage ? truncate(errorMessage) : stopReason;
			await tracedSend("Pi failed", detail, SOUND_FAILED, completionAlerts.signal);
		} else {
			// Only notify on success if no errors occurred during the turn.
			// Check for any tool results with isError: true — if the agent
			// recovered and finished anyway, skip the "finished" notification.
			const hadToolErrors = msgs.some((m) => {
				const toolMsg = m as { role?: string; isError?: boolean };
				return toolMsg?.role === "toolResult" && toolMsg.isError === true;
			});
			if (hadToolErrors || background.size > 0) return;
			await tracedSend("Pi finished", "Ready for your next prompt.", SOUND_FINISHED, completionAlerts.signal);
		}
	});
}
