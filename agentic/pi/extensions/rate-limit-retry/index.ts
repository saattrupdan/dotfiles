/**
 * Quiet, unbounded recovery for rate-limited, overloaded, and transiently disconnected model requests.
 *
 * Pi renders every failed assistant message and reports when its built-in retry
 * budget expires. Mask retryable responses without a reply in message_end, then
 * continue at turn_end with an invisible context message. This keeps attempts
 * in one agent run. Opaque Codex Bad Requests get at most three retries: a
 * persistent rejection requires diagnosis, not an endless request loop.
 * Preserve errors in diagnostics and omit retry bookkeeping from model context.
 * Partial responses and detailed validation errors keep Pi's normal failure path.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WORKING_OVERRIDE = "thinking-status:override";
export const RETRY_STATE_EVENT = "rate-limit-retry:state";
const CUSTOM_TYPE = "rate-limit-retry:continue";
const PROMPT = "The previous model request failed transiently. Resume the user's task.";
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 60_000;
const MAX_OPAQUE_CODEX_ERROR_RETRIES = 3;
const RETRY_DIAGNOSTIC = "model_request_retry";

function isOpaqueCodexBadRequest(message: { provider?: string; errorMessage?: string }): boolean {
	return message.provider === "openai-codex" &&
		/^\s*(?:Error:\s*)?\{\s*"detail"\s*:\s*"Bad Request"\s*\}\s*$/.test(message.errorMessage ?? "");
}

const TRANSIENT_SOCKET_CLOSE = /(?:^|:\s*)websocket closed (1000|1006|1012)\b/i;

function isAmbiguousCodexUsageLimit(message: { provider?: string; errorMessage?: string }): boolean {
	return message.provider === "openai-codex" &&
		/^\s*(?:Error:\s*)?You have hit your ChatGPT usage limit\.\s*$/i.test(message.errorMessage ?? "");
}

export function isTransientWebSocketClosure(error: string | undefined): boolean {
	// 1000 is a clean close without a completed response; 1006 is a dropped connection;
	// 1012 is a service restart. Do not quietly retry policy, auth, or message-too-big close codes.
	return TRANSIENT_SOCKET_CLOSE.test(error ?? "");
}

export function isTransientCodexError(error: string | undefined): boolean {
	return /\bcodex error: an error occurred while processing your request\.\s*you can retry your request\b/i.test(error ?? "");
}

function isRetryableError(error: string | undefined): boolean {
	const text = (error ?? "").toLowerCase();
	return isTransientWebSocketClosure(error) || isTransientCodexError(error) || /\b429\b/.test(text) ||
		text.includes("exceeded request buffer limit while retrying upstream") ||
		text.includes("upstream connect error or disconnect/reset before headers") ||
		/^\s*(?:error:\s*)?websocket error\s*$/i.test(error ?? "") ||
		/\b(?:und_err_socket|terminated: other side closed)\b/.test(text) ||
		/rate[ _-]?limit/.test(text) || text.includes("too many requests") ||
		/\b(?:servers?|service) (?:is|are) (?:currently )?overloaded\b/.test(text) ||
		/\b(econnreset|econnrefused|etimedout|enotfound|eai_again|enetunreach|ehostunreach)\b/.test(text) ||
		/\b(fetch failed|network error|socket hang up|connection (?:reset|refused|timed out)|no route to host|temporary failure in name resolution)\b/.test(text);
}

export function summarizeHtmlError(error: string | undefined): string | undefined {
	if (!/^\s*(?:Error:\s*)?(?:<!doctype html\b[^>]*>\s*)?<html\b/i.test(error ?? "")) return;
	const status = error?.match(/\bcf-error-([45]\d{2})\b|\bError reference number:\s*([45]\d{2})\b|\bHTTP\s+([45]\d{2})\b/i);
	const code = status?.[1] ?? status?.[2] ?? status?.[3];
	return code ? `Model provider returned an HTML error page (HTTP ${code}).` : "Model provider returned an HTML error page.";
}

function hasNoOutput(content: ReadonlyArray<{ type: string; text?: string; thinking?: string }>, error?: string): boolean {
	const serviceRestart = error?.match(TRANSIENT_SOCKET_CLOSE)?.[1] === "1012";
	return content.every((block) =>
		(block.type === "thinking" && (serviceRestart || !block.thinking)) || (block.type === "text" && !block.text));
}

function retryLabel(attempt: number): string {
	if (attempt === 1) return "Retrying...";
	const suffix = attempt % 100 >= 11 && attempt % 100 <= 13
		? "th"
		: attempt % 10 === 1 ? "st" : attempt % 10 === 2 ? "nd" : attempt % 10 === 3 ? "rd" : "th";
	return `Retrying for the ${attempt}${suffix} time...`;
}

function waitForRetry(delayMs: number, signal: AbortSignal | undefined): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const finish = (completed: boolean) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(completed);
		};
		const onAbort = () => finish(false);
		const timer = setTimeout(() => finish(true), delayMs);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export default function (pi: ExtensionAPI, wait = waitForRetry) {
	let sessionEnabled = true;
	let pendingRetry = false;
	let retryCount = 0;
	let opaqueCodexErrorCount = 0;
	const shouldRetry = (message: { provider?: string; errorMessage?: string }) =>
		isRetryableError(message.errorMessage) ||
		(opaqueCodexErrorCount < MAX_OPAQUE_CODEX_ERROR_RETRIES &&
			(isOpaqueCodexBadRequest(message) || isAmbiguousCodexUsageLimit(message)));

	const clearRetry = (resetOpaqueCodexBudget = true) => {
		pendingRetry = false;
		retryCount = 0;
		if (resetOpaqueCodexBudget) opaqueCodexErrorCount = 0;
		pi.events.emit(WORKING_OVERRIDE, { label: undefined });
		pi.events.emit(RETRY_STATE_EVENT, { retrying: false });
	};

	pi.on("session_start", () => clearRetry());

	pi.on("context", (event) => ({
		messages: event.messages.filter((message, index) => {
			if (message.role === "custom" && message.customType === CUSTOM_TYPE) return false;
			if (message.role !== "assistant" || message.stopReason !== "stop" || !hasNoOutput(message.content)) return true;
			const next = event.messages[index + 1];
			// The following marker also identifies masked errors from older sessions.
			const followedByRetry = next?.role === "custom" && next.customType === CUSTOM_TYPE;
			return !followedByRetry && !message.diagnostics?.some((diagnostic) => diagnostic.type === RETRY_DIAGNOSTIC);
		}),
	}));

	pi.on("message_start", (event) => {
		// Some providers emit no stream-start event on a 429. Pi then starts
		// the assistant component with the *final error* before message_end.
		// This is a shallow copy of the final message, safe to mask for the UI.
		const message = event.message;
		if (message.role !== "assistant" || message.stopReason !== "error") return;
		const summary = summarizeHtmlError(message.errorMessage);
		if (summary) message.errorMessage = summary;
		else if (sessionEnabled && shouldRetry(message) && hasNoOutput(message.content, message.errorMessage)) {
			message.stopReason = "pending";
			message.errorMessage = undefined;
		}
	});

	pi.on("message_update", (event) => {
		if ((retryCount === 0 && opaqueCodexErrorCount === 0) || event.message.role !== "assistant") return;
		// A bare stream start can still be followed immediately by another 429.
		// Restore the normal phase label once actual output starts arriving.
		const type = event.assistantMessageEvent.type;
		if (type === "thinking_delta" || type === "text_delta" || type === "toolcall_delta") clearRetry();
	});

	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role !== "assistant") return;
		const summary = summarizeHtmlError(message.errorMessage);
		if (summary) {
			if (retryCount > 0) clearRetry(false);
			return { message: { ...message, errorMessage: summary } };
		}
		if (
			!sessionEnabled || message.stopReason !== "error" ||
			!shouldRetry(message) || !hasNoOutput(message.content, message.errorMessage)
		) {
			if (retryCount > 0 || opaqueCodexErrorCount > 0) {
				// Another failed request or user message is not evidence of recovery.
				clearRetry(message.stopReason === "stop" && !hasNoOutput(message.content));
			}
			return;
		}

		pendingRetry = true;
		retryCount++;
		if (isOpaqueCodexBadRequest(message) || isAmbiguousCodexUsageLimit(message)) opaqueCodexErrorCount++;
		pi.events.emit(RETRY_STATE_EVENT, { retrying: true });
		// The working spinner is shared with thinking-status; overriding it
		// replaces "Thinking..." rather than adding a separate footer item.
		pi.events.emit(WORKING_OVERRIDE, { label: retryLabel(retryCount) });
		// The replacement is applied in-place before the TUI receives message_end
		// and before Pi decides whether to use its three-attempt retry policy.
		return { message: {
			...message, content: [], stopReason: "stop" as const, errorMessage: undefined,
			diagnostics: [...(message.diagnostics ?? []), {
				type: RETRY_DIAGNOSTIC,
				timestamp: Date.now(),
				error: { message: message.errorMessage ?? "Unknown model request error" },
				details: {
					attempt: retryCount,
					opaqueCodexBadRequest: isOpaqueCodexBadRequest(message),
					ambiguousCodexUsageLimit: isAmbiguousCodexUsageLimit(message),
				},
			}],
		} };
	});

	pi.on("turn_end", async (_event, ctx) => {
		if (!pendingRetry || !sessionEnabled) return;
		pendingRetry = false;
		const delay = Math.min(BASE_DELAY_MS * 2 ** Math.min(retryCount - 1, 20), MAX_DELAY_MS);
		if (!(await wait(delay, ctx.signal)) || !sessionEnabled) {
			clearRetry();
			return;
		}
		// The hidden entry keeps this agent run runnable; the context hook removes
		// it before the next request so repeated failures do not grow the payload.
		return {
			entries: [{ type: "custom_message" as const, customType: CUSTOM_TYPE, content: PROMPT, display: false }],
			continue: true,
		};
	});

	pi.registerCommand("rate-limit-retry", {
		description: "Toggle model error recovery, including bounded retries of ambiguous Codex failures",
		handler: async (args) => {
			const arg = args.trim().toLowerCase();
			if (arg === "off") {
				sessionEnabled = false;
				clearRetry();
			} else if (arg === "on") {
				sessionEnabled = true;
			} else if (arg !== "" && arg !== "status") {
				pi.sendMessage({
					customType: "rate-limit-retry:error",
					content: "Usage: /rate-limit-retry [on|off|status]",
					display: true,
				});
				return;
			}

			pi.sendMessage({
				customType: "rate-limit-retry:status",
				content: sessionEnabled
					? "Model retry: armed — 429, server overload, and transient network errors retry quietly until success; opaque Codex Bad Requests and ambiguous usage-limit errors share up to three retries."
					: "Model retry: off for this session (`/rate-limit-retry on` to re-enable).",
				display: true,
			});
		},
	});
}
