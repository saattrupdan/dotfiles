import { observeBackground } from "../_background/activity.ts";
import { registerRemoteCommand } from "../_remote_bridge/commands.ts";
/** `/loop` repeats a prompt; `/implement-all-issues` starts its issue workflow. */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkCondition, type Verdict } from "./checker.ts";
import { ISSUE_CONDITION, listEligibleUnassignedIssues } from "./issue-candidates.ts";
import { hasLoopReturnToBase, isLoopActive, onLoopChange, onLoopCompletion, LOOP_HANDOFF_ENV, LOOP_MAIN_DIRTY, returnLoopToBase, reportLoopCompletion, setLoopActive, setLoopHandoffProvider, type LoopHandoff } from "../_loop_state/state.ts";

const STATUS_KEY = "loop";
const MAX_DURATION_MS = 24 * 60 * 60 * 1_000;
const RETRY_DELAY_MS = 60_000;
const MAX_RETRY_DELAY_MS = 5 * 60_000;
const MAIN_RETURN_RETRY_MS = 30_000;

function isRateLimitError(error: unknown): boolean {
	return /rate[ -]?limit|too many requests|\b429\b/i.test(String(error));
}
/** Timeouts are retryable stage failures, not completion or user cancellation. */
function isTimeoutError(error: unknown): boolean {
	const details = error && typeof error === "object"
		? error as { name?: unknown; message?: unknown; code?: unknown }
		: undefined;
	if (details?.name === "AbortError") return false;
	if (details?.name === "TimeoutError" || details?.name === "APIConnectionTimeoutError") return true;
	const text = [String(error), details?.message, details?.code].join("\n");
	return /\btimed[ -]?out\b|\b(?:TimeoutError|APIConnectionTimeoutError|ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)\b|\b(?:request|connection|connect|read|headers|body|socket|operation|compaction|checker) timeout\b/i.test(text);
}
/** Retry read-only GitHub transport failures, not authentication, schema, or parsing errors. */
function isTransientGitHubError(error: unknown): boolean {
	const details = error && typeof error === "object"
		? error as { name?: unknown; message?: unknown; stderr?: unknown; code?: unknown; killed?: unknown; signal?: unknown }
		: undefined;
	if (details?.name === "AbortError") return false;
	if (details?.killed === true && details.signal === "SIGTERM") return true;
	const text = [String(error), details?.message, details?.stderr, details?.code].join("\n");
	return /unexpected EOF|(?:Post|Get|Head) "https?:\/\/[^"\n]+": EOF|\b(?:ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ENOTFOUND)\b|connection reset by peer|connection refused|network is unreachable|no such host|temporary failure in name resolution|(?:i\/o|connection|request) (?:timeout|timed out)|TLS handshake timeout|timeout awaiting response headers|context deadline exceeded|HTTP (?:408|500|502|503|504)\b|bad gateway|service unavailable|gateway timeout/i.test(text);
}
const COMPACTION_INSTRUCTIONS =
	"Summarize this loop's goal, constraints, work completed, failed attempts, current file state, " +
	"and the next concrete step. Keep the summary brief but retain information needed by the next iteration.";
const USAGE = "Usage: /loop [1h2m3s] [--max-runs N] <prompt|file.txt> [--until <condition>] | /loop status | /loop stop";
const ISSUE_CANDIDATES_MARKER = "{{PI_ISSUE_CANDIDATES}}";
const ISSUE_CLAIM_COMMAND_MARKER = "{{PI_ISSUE_CLAIM_COMMAND}}";

export interface LoopOptions {
	intervalMs: number;
	prompt: string;
	condition?: string;
	maxRuns?: number;
}

export function parseDuration(value: string): number | undefined {
	const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
	if (!match || !match.slice(1).some((part) => part !== undefined)) return undefined;
	const total = Number(match[1] ?? 0) * 3_600_000 + Number(match[2] ?? 0) * 60_000 + Number(match[3] ?? 0) * 1_000;
	return Number.isSafeInteger(total) && total > 0 && total <= MAX_DURATION_MS ? total : undefined;
}

export function parseLoopArgs(args: string): LoopOptions {
	let rest = args.trim();
	if (!rest) throw new Error(USAGE);
	let condition: string | undefined;
	const delimiter = /\s+--until(?:\s+|$)/g;
	const boundaries = [...rest.matchAll(delimiter)];
	if (boundaries.length > 1) throw new Error(USAGE);
	if (boundaries.length === 1) {
		const boundary = boundaries[0];
		condition = rest.slice(boundary.index! + boundary[0].length).trim();
		rest = rest.slice(0, boundary.index).trim();
		if (!condition) throw new Error(USAGE);
	}
	let intervalMs = 0;
	const first = /^(\S+)(?:\s+|$)/.exec(rest);
	if (first) {
		const duration = parseDuration(first[1]);
		if (duration !== undefined) {
			intervalMs = duration;
			rest = rest.slice(first[0].length).trim();
		} else if (/^\d+$|^\d+(?:\.\d+)?[hms]/.test(first[1])) {
			throw new Error(`Invalid duration: ${first[1]}. Use s, m, h, or combinations such as 1m30s.`);
		}
	}
	let maxRuns: number | undefined;
	const cap = /^--max-runs(?:\s+(\S+))?(?:\s+|$)/.exec(rest);
	if (cap) {
		maxRuns = Number(cap[1]);
		if (!cap[1] || !/^\d+$/.test(cap[1]) || !Number.isSafeInteger(maxRuns) || maxRuns < 1) {
			throw new Error("--max-runs requires a positive integer.");
		}
		rest = rest.slice(cap[0].length).trim();
	}
	if (!rest || rest.startsWith("--until") || rest.startsWith("--max-runs")) throw new Error(USAGE);
	return { intervalMs, prompt: rest, condition, maxRuns };
}

type Checker = typeof checkCondition;
interface Dependencies {
	check?: Checker;
	listIssues?: (cwd: string, signal?: AbortSignal) => Promise<number[]>;
	setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
	setInterval?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
	clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
	now?: () => number;
}
interface ActiveLoop extends LoopOptions {
	instruction?: string;
	completionId: string;
	aborted?: boolean;
	runs: number;
	phase: "running" | "selecting" | "checking" | "waiting" | "complete" | "compacting" | "rate limited" | "GitHub unavailable" | "timed out";
	compacted: boolean;
	retryCount: number;
	waitUntil?: number;
	lastOutput?: string;
	failed?: boolean;
	generation: number;
	returnToBase: boolean;
	ctx: ExtensionContext;
}

export default function (pi: ExtensionAPI, deps: Dependencies = {}) {
	const background = observeBackground(pi);
	const publishLoopState = () => pi.events.emit("loop:state", { active: isLoopActive() });
	onLoopChange("pane-status", publishLoopState);
	onLoopCompletion("pane-status", (completion) => pi.events.emit("loop:completed", completion));
	pi.events.on("loop:request-state", publishLoopState);
	const check = deps.check ?? checkCondition;
	const listIssues = deps.listIssues ?? listEligibleUnassignedIssues;
	const setTimer = deps.setTimer ?? setTimeout;
	const clearTimer = deps.clearTimer ?? clearTimeout;
	const setCountdownInterval = deps.setInterval ?? setInterval;
	const clearCountdownInterval = deps.clearInterval ?? clearInterval;
	const now = deps.now ?? Date.now;
	let active: ActiveLoop | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let countdownTimer: ReturnType<typeof setInterval> | undefined;
	let startWatchdog: ReturnType<typeof setTimeout> | undefined;
	let checker: AbortController | undefined;
	let selecting: AbortController | undefined;
	let generation = 0;
	let handoffRestored = false;
	setLoopHandoffProvider(() => {
		if (!active || (active.phase !== "running" && active.phase !== "waiting" && active.phase !== "complete")) return undefined;
		const sessionFile = active.ctx.sessionManager.getSessionFile();
		if (!sessionFile) return undefined;
		return {
			completionId: active.completionId, sessionFile, intervalMs: active.intervalMs, prompt: active.prompt,
			condition: active.condition, maxRuns: active.maxRuns, runs: active.runs, instruction: active.instruction,
			phase: active.phase, returnToBase: active.returnToBase,
		};
	}, () => {
		const handoff = active;
		if (!handoff) return;
		// The old process relinquishes the loop/power hold, but keeps its footer
		// visible until the relaunched child restores the active loop status.
		stop(undefined, undefined, true);
		handoff.ctx.ui.setStatus(STATUS_KEY, `↻ ${handoff.runs} switching branches`);
	}, restoreHandoff);

	function say(message: string) {
		pi.sendMessage({ customType: "loop:status", content: message, display: true });
	}
	function updateStatus(ctx: ExtensionContext) {
		if (!active) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const remaining = active.waitUntil === undefined ? 0 : Math.max(0, Math.ceil((active.waitUntil - now()) / 1_000));
		const hours = Math.floor(remaining / 3_600);
		const minutes = Math.floor(remaining / 60) % 60;
		const seconds = remaining % 60;
		const countdown = active.waitUntil === undefined || remaining === 0 ? "" :
			` ${hours ? `${hours}h` : ""}${hours || minutes ? `${minutes}m` : ""}${seconds}s`;
		ctx.ui.setStatus(STATUS_KEY, `↻ ${active.runs}${active.maxRuns ? `/${active.maxRuns}` : ""} ${active.phase}${countdown}`);
	}
	function clearCountdown(loop: ActiveLoop) {
		if (countdownTimer !== undefined) clearCountdownInterval(countdownTimer);
		countdownTimer = undefined;
		loop.waitUntil = undefined;
	}
	function startCountdown(loop: ActiveLoop, delay: number) {
		clearCountdown(loop);
		if (delay > 0) {
			loop.waitUntil = now() + delay;
			countdownTimer = setCountdownInterval(() => {
				if (active !== loop) return;
				if (now() >= loop.waitUntil!) clearCountdown(loop);
				updateStatus(loop.ctx);
			}, 1_000);
		}
		updateStatus(loop.ctx);
	}
	function stop(reason?: string, outcome?: "finished" | "failed", preserveStatus = false) {
		generation++;
		if (active) clearCountdown(active);
		if (timer !== undefined) clearTimer(timer);
		timer = undefined;
		if (startWatchdog !== undefined) clearTimer(startWatchdog);
		startWatchdog = undefined;
		checker?.abort();
		checker = undefined;
		selecting?.abort();
		selecting = undefined;
		const old = active;
		active = undefined;
		if (old) {
			setLoopActive(false, old.ctx);
			if (!preserveStatus) updateStatus(old.ctx);
		}
		if (reason && old) say(reason);
		if (old && outcome) reportLoopCompletion(old.completionId, outcome, old.ctx);
	}
	function hasEnoughContextToCompact(loop: ActiveLoop): boolean {
		const tokens = loop.ctx.getContextUsage()?.tokens;
		if (tokens === null || tokens === undefined) return true;
		const settings = pi.getSettings().compaction;
		const modelKey = loop.ctx.model ? `${loop.ctx.model.provider}/${loop.ctx.model.id}` : undefined;
		const keepRecent = (modelKey ? settings?.modelOverrides?.[modelKey]?.keepRecentTokens : undefined)
			?? settings?.keepRecentTokens ?? 20_000;
		return tokens > keepRecent;
	}
	function retryAfterFailure(loop: ActiveLoop, callback: () => void, reason: "rate limited" | "GitHub unavailable" | "timed out" = "rate limited") {
		if (active !== loop) return;
		loop.phase = reason;
		const delay = Math.min(RETRY_DELAY_MS * 2 ** Math.min(loop.retryCount++, 3), MAX_RETRY_DELAY_MS);
		startCountdown(loop, delay);
		say(`Loop ${reason}; retrying in ${Math.ceil(delay / 1_000)}s (run ${loop.runs}).`);
		timer = setTimer(() => {
			timer = undefined;
			if (active !== loop) return;
			clearCountdown(loop);
			callback();
		}, delay);
	}
	function schedule(loop: ActiveLoop) {
		if (active !== loop) return;
		loop.phase = "waiting";
		loop.compacted = false;
		loop.retryCount = 0;
		startCountdown(loop, loop.intervalMs);
		const token = loop.generation;
		const tick = () => {
			timer = undefined;
			if (active !== loop || generation !== token) return;
			if (loop.waitUntil !== undefined) {
				clearCountdown(loop);
				updateStatus(loop.ctx);
			}
			if (background(loop.ctx) || !loop.ctx.isIdle() || loop.ctx.hasPendingMessages()) {
				timer = setTimer(tick, 1_000);
				return;
			}
			if (!loop.compacted) {
				// Pi cannot summarize entries wholly within its keep-recent window.
				// Avoid a noisy "session too small" error on every short iteration.
				if (!hasEnoughContextToCompact(loop)) {
					loop.compacted = true;
					timer = setTimer(tick, 0);
					return;
				}
				loop.phase = "compacting";
				updateStatus(loop.ctx);
				const resume = () => {
					if (active !== loop || generation !== token) return;
					loop.compacted = true;
					loop.retryCount = 0;
					loop.phase = "waiting";
					updateStatus(loop.ctx);
					// Run on a later tick: the compaction callback can fire while Pi
					// is still completing its own cleanup and idle transition.
					timer = setTimer(tick, 0);
				};
				const onError = (error: unknown) => {
					if (active !== loop || generation !== token) return;
					const message = error instanceof Error ? error.message : String(error);
					if (/^(Nothing to compact \(session too small\)|Already compacted)$/.test(message)) resume();
					else if (isRateLimitError(error)) retryAfterFailure(loop, tick);
					else if (isTimeoutError(error)) retryAfterFailure(loop, tick, "timed out");
					else stop(`Loop stopped: compaction failed (${message}).`, "failed");
				};
				try {
					loop.ctx.compact({
						customInstructions: COMPACTION_INSTRUCTIONS,
						onComplete: resume,
						onError,
					});
				} catch (error) {
					onError(error);
				}
				return;
			}
			void run(loop);
		};
		timer = setTimer(tick, loop.intervalMs);
	}
	async function run(loop: ActiveLoop) {
		if (active !== loop) return;
		clearCountdown(loop);
		loop.runs++;
		const runId = loop.runs;
		loop.phase = loop.returnToBase ? "selecting" : "running";
		loop.lastOutput = undefined;
		loop.failed = false;
		updateStatus(loop.ctx);
		let prompt = loop.prompt;
		const submit = () => {
			timer = undefined;
			if (active !== loop || loop.runs !== runId ||
				(loop.phase !== "selecting" && loop.phase !== "running")) return;
			if (background(loop.ctx) || (loop.returnToBase && (!loop.ctx.isIdle() || loop.ctx.hasPendingMessages()))) {
				timer = setTimer(submit, 1_000);
				return;
			}
			loop.phase = "running";
			updateStatus(loop.ctx);
			// sendUserMessage is void: Pi reports asynchronous submission errors via
			// its error channel rather than throwing. Fail closed if no turn starts.
			startWatchdog = setTimer(() => {
				startWatchdog = undefined;
				if (active === loop && loop.phase === "running") stop("Loop stopped: the next turn did not start (check Pi errors/authentication).", "failed");
			}, 60_000);
			try {
				const instruction = loop.instruction ? `\n\n## Additional instructions\n\n${loop.instruction}` : "";
				pi.sendUserMessage(`${prompt}${instruction}`);
			} catch (error) {
				stop(`Loop stopped: unable to send prompt (${String(error)}).`, "failed");
			}
		};
		async function selectAndSubmit() {
			if (active !== loop || loop.runs !== runId) return;
			loop.phase = "selecting";
			updateStatus(loop.ctx);
			const controller = new AbortController();
			selecting = controller;
			try {
				const candidates = await listIssues(loop.ctx.cwd, controller.signal);
				if (active !== loop || controller.signal.aborted) return;
				const claimScript = fileURLToPath(new URL("./claim-issue.mjs", import.meta.url));
				const quotedScript = `'${claimScript.replace(/'/g, `'\\''`)}'`;
				prompt = loop.prompt
					.replace(ISSUE_CANDIDATES_MARKER, candidates.length ? candidates.map((number) => `#${number}`).join(", ") : "none")
					.replace(ISSUE_CLAIM_COMMAND_MARKER, `node ${quotedScript} ISSUE_NUMBER`);
				loop.retryCount = 0;
			} catch (error) {
				if (active === loop && !controller.signal.aborted) {
					if (isRateLimitError(error) || isTransientGitHubError(error)) {
						retryAfterFailure(loop, () => { void selectAndSubmit(); }, isRateLimitError(error) ? "rate limited" : "GitHub unavailable");
					} else stop(`Loop stopped: issue selection failed (${String(error)}).`, "failed");
				}
				return;
			} finally {
				if (selecting === controller) selecting = undefined;
			}
			submit();
		}
		if (loop.returnToBase) await selectAndSubmit();
		else submit();
	}

	const loopCommand = {
		description: "Repeat a prompt, optionally checking an --until condition after every run",
		async handler(args: string, ctx: ExtensionContext, returnToBase = false, instruction?: string) {
			if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
				console.error("/loop requires an interactive Pi (TUI or RPC) session; print/JSON mode exits before scheduled turns.");
				return;
			}
			const command = args.trim();
			if (command === "stop") {
				if (active) stop();
				else say("No loop is active.");
				return;
			}
			if (command === "status") {
				say(active
					? `Loop: ${active.phase}, run ${active.runs}${active.maxRuns ? `/${active.maxRuns}` : ""}, ${active.intervalMs ? `${active.intervalMs / 1_000}s delay` : "no delay"}${active.condition ? ", checking --until" : ""}. Questions disabled until the loop stops.`
					: "No loop is active.");
				return;
			}
			if (active) {
				say("A loop is already active. Use /loop stop before starting another.");
				return;
			}
			if (background(ctx) || !ctx.isIdle() || ctx.hasPendingMessages()) {
				say("Wait until Pi is idle before starting a loop.");
				return;
			}
			let options: LoopOptions;
			try { options = parseLoopArgs(args); } catch (error) {
				say(String(error instanceof Error ? error.message : error));
				return;
			}
			// Only a standalone .txt path is a file; @ enables Pi's path completion.
			// Prose mentioning one stays a prompt.
			const file = /^@?(?:(["'])(.+\.txt)\1|(\S+\.txt))$/.exec(options.prompt);
			const path = file?.[2] ?? file?.[3];
			if (path) {
				try {
					const promptPath = path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path;
					options.prompt = await readFile(resolve(ctx.cwd, promptPath), "utf8");
					if (!options.prompt.trim()) throw new Error("file is empty");
				} catch (error) {
					say(`Unable to read prompt file ${path}: ${String(error instanceof Error ? error.message : error)}.`);
					return;
				}
			}
			active = { ...options, instruction: instruction?.trim() || undefined, completionId: randomUUID(), runs: 0, phase: "running", compacted: false, retryCount: 0, generation: ++generation, returnToBase, ctx };
			setLoopActive(true, ctx);
			void run(active);
		},
	};
	pi.registerCommand("loop", loopCommand);
	registerRemoteCommand("loop",async(args,ctx)=>{if(!["stop","status"].includes(args.trim()))parseLoopArgs(args);await loopCommand.handler(args,ctx);});
	const allIssuesCommand = {
		description: "Implement unassigned repository issues until none are left, with an optional instruction for every iteration",
		async handler(args: string, ctx: ExtensionContext) {
			const promptFile = fileURLToPath(new URL("./implement-all-issues.txt", import.meta.url));
			await loopCommand.handler(`${JSON.stringify(promptFile)} --until ${ISSUE_CONDITION}`, ctx, true, args);
		},
	};
	pi.registerCommand("implement-all-issues", allIssuesCommand);
	registerRemoteCommand("implement-all-issues", allIssuesCommand.handler);

	pi.on("agent_start", () => {
		if (checker && active) {
			checker.abort();
			checker = undefined;
			if (timer !== undefined) clearTimer(timer);
			timer = undefined;
			clearCountdown(active);
			active.phase = "running";
			active.lastOutput = undefined;
		}
		if (startWatchdog !== undefined) clearTimer(startWatchdog);
		startWatchdog = undefined;
	});
	pi.on("agent_end", (event) => {
		if (!active || active.phase !== "running") return;
		const final = [...event.messages].reverse().find((message) => message.role === "assistant");
		if (!final || final.role !== "assistant" || final.stopReason !== "stop") {
			active.failed = true;
			active.aborted = final?.role === "assistant" && final.stopReason === "aborted";
			return;
		}
		// A retry can emit an error agent_end before a successful one in the same run.
		active.failed = false;
		active.aborted = false;
		active.lastOutput = final.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	});
	function nextOrStop(loop: ActiveLoop) {
		if (active !== loop) return;
		if (loop.maxRuns && loop.runs >= loop.maxRuns) {
			if (loop.condition) stop(`Loop stopped: maximum of ${loop.maxRuns} runs reached without completion.`, "failed");
			else stop(`Loop complete after ${loop.runs} run(s).`, "finished");
			return;
		}
		schedule(loop);
	}
	async function returnToMain(loop: ActiveLoop, ctx: ExtensionContext, complete: boolean) {
		if (active !== loop) return;
		clearCountdown(loop);
		try {
			if (await returnLoopToBase(ctx)) return;
			if (active !== loop) return;
			if (complete) stop(undefined, "finished");
			else nextOrStop(loop);
		} catch (error) {
			if (active !== loop) return;
			const dirtyMain = error && typeof error === "object" && "code" in error && error.code === LOOP_MAIN_DIRTY;
			say(dirtyMain
				? "Loop waiting: main has uncommitted changes; retrying in 30s. The feature branch and main checkout are preserved. Use /loop stop to cancel."
				: `Loop waiting: cleanup failed (${String(error)}); retrying in 30s. Use /loop stop to cancel.`);
			startCountdown(loop, MAIN_RETURN_RETRY_MS);
			const retry = () => {
				timer = undefined;
				if (active !== loop) return;
				if (background(ctx) || !ctx.isIdle() || ctx.hasPendingMessages()) {
					timer = setTimer(retry, 1_000);
					return;
				}
				void returnToMain(loop, ctx, complete);
			};
			timer = setTimer(retry, MAIN_RETURN_RETRY_MS);
		}
	}
	function recoverIssue(loop: ActiveLoop, ctx: ExtensionContext, reason: string): boolean {
		if (!loop.returnToBase || !hasLoopReturnToBase()) return false;
		say(`Issue run failed (${reason}); returning to main before continuing.`);
		loop.phase = "waiting";
		updateStatus(ctx);
		void returnToMain(loop, ctx, false);
		return true;
	}
	async function evaluate(loop: ActiveLoop, ctx: ExtensionContext, controller: AbortController) {
		let verdict: Verdict;
		try {
			verdict = await check(loop.condition!, loop.prompt, loop.lastOutput!, ctx, controller.signal);
		} catch (error) {
			if (controller.signal.aborted) return;
			if (active === loop && !controller.signal.aborted &&
				(isRateLimitError(error) || isTimeoutError(error) || (loop.returnToBase && isTransientGitHubError(error)))) {
				retryAfterFailure(loop, () => {
					if (active !== loop || controller.signal.aborted) return;
					loop.phase = "checking";
					updateStatus(ctx);
					void evaluate(loop, ctx, controller);
				}, isRateLimitError(error) ? "rate limited" : isTimeoutError(error) ? "timed out" : "GitHub unavailable");
			} else if (active === loop && !recoverIssue(loop, ctx, String(error))) stop(`Loop stopped: completion check failed (${String(error)}).`, "failed");
			return;
		}
		if (checker === controller) checker = undefined;
		if (active !== loop || controller.signal.aborted) return;
		if (background(ctx)) { loop.phase = "running"; updateStatus(ctx); return; }
		loop.retryCount = 0;
		if (verdict.done) {
			const message = `Loop complete after ${loop.runs} run(s): ${verdict.evidence}`;
			if (loop.returnToBase && hasLoopReturnToBase()) {
				loop.phase = "complete";
				updateStatus(ctx);
				say(message);
				await returnToMain(loop, ctx, true);
				return;
			}
			stop(message, "finished");
			return;
		}
		if (loop.returnToBase) {
			loop.phase = "waiting";
			loop.compacted = false;
			updateStatus(ctx);
			await returnToMain(loop, ctx, false);
			return;
		}
		nextOrStop(loop);
	}
	pi.on("agent_settled", (event, ctx) => {
		const loop = active;
		if (!loop || loop.phase !== "running") return;
		// Cancellation can arrive after a successful assistant message, while
		// native finalization is still pending. It is not a completed iteration.
		if (event.aborted) {
			stop("Loop stopped: iteration was interrupted.");
			return;
		}
		if (loop.failed || loop.lastOutput === undefined) {
			if (!loop.aborted && recoverIssue(loop, ctx, "iteration failed")) return;
			stop("Loop stopped: iteration failed or was interrupted.", loop.aborted ? undefined : "failed");
			return;
		}
		if (background(ctx)) return;
		if (loop.condition) {
			loop.phase = "checking";
			updateStatus(ctx);
			const controller = new AbortController();
			checker = controller;
			// Do not await here: Pi defers user input, even /loop stop, while
			// agent_settled handlers are pending.
			void evaluate(loop, ctx, controller);
			return;
		}
		nextOrStop(loop);
	});
	function reset(ctx: ExtensionContext) {
		handoffRestored = false;
		stop();
		// A reload may recreate this extension while the process-wide signal
		// still belongs to the old instance, which no longer has an active loop.
		setLoopActive(false, ctx);
	}
	function restoreHandoff(ctx: ExtensionContext) {
		const serialized = process.env[LOOP_HANDOFF_ENV];
		if (!serialized) return;
		delete process.env[LOOP_HANDOFF_ENV];
		reset(ctx);
		if (serialized.length > 128_000) return;
		let handoff: LoopHandoff;
		try { handoff = JSON.parse(serialized) as LoopHandoff; } catch { return; }
		if (!handoff || handoff.sessionFile !== ctx.sessionManager.getSessionFile() ||
			!Number.isSafeInteger(handoff.runs) || handoff.runs < 1 ||
			!Number.isSafeInteger(handoff.intervalMs) || handoff.intervalMs < 0 ||
			typeof handoff.prompt !== "string" || !handoff.prompt.trim() ||
			(handoff.phase !== "running" && handoff.phase !== "waiting" && handoff.phase !== "complete") ||
			typeof handoff.returnToBase !== "boolean" ||
			(handoff.condition !== undefined && typeof handoff.condition !== "string") ||
			(handoff.instruction !== undefined && typeof handoff.instruction !== "string") ||
			(handoff.completionId !== undefined && (typeof handoff.completionId !== "string" || !/^[0-9a-f-]{36}$/.test(handoff.completionId))) ||
			(handoff.maxRuns !== undefined && (!Number.isSafeInteger(handoff.maxRuns) || handoff.maxRuns < 1))) return;
		handoffRestored = true;
		if (handoff.phase === "complete") {
			reportLoopCompletion(handoff.completionId ?? randomUUID(), "finished", ctx);
			return;
		}
		active = { ...handoff, completionId: handoff.completionId ?? randomUUID(), compacted: false, retryCount: 0, generation: ++generation, ctx };
		setLoopActive(true, ctx);
		if (active.phase === "waiting") schedule(active);
		else updateStatus(ctx);
	}
	pi.on("session_shutdown", (_event, ctx) => reset(ctx));
	pi.on("session_start", (event, ctx) => {
		if (event.reason === "startup") {
			restoreHandoff(ctx);
			// Git may already have restored the loop before triggering its continuation.
			if (handoffRestored) {
				handoffRestored = false;
				return;
			}
		}
		delete process.env[LOOP_HANDOFF_ENV];
		reset(ctx);
	});
	pi.on("session_tree", (_event, ctx) => reset(ctx));
}
