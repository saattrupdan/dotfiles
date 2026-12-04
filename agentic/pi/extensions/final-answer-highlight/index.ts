/** Mark completed answers in the terminal without changing Markdown or stored messages. */
import { observeBackground } from "../_background/activity.ts";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir, type AssistantMessageComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import { rgbColor, type Component } from "@earendil-works/pi-tui";

const PATCHED = Symbol.for("pi.finalAnswerHighlight");
const INPUT_PATCHED = Symbol.for("pi.finalAnswerHighlight.input");
interface InputHost {
	ui: { requestRender(): void };
	isExtensionCommand(text: string): boolean;
	getUserInput(): Promise<string>;
	queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
	[INPUT_PATCHED]?: { submitted: () => void };
}
type Runtime = {
	AssistantMessageComponent: typeof AssistantMessageComponent;
	InteractiveMode: { prototype: InputHost };
};
type IsCurrentAnswer = (message: AssistantMessage, messageId?: string) => boolean;
type HighlightState = { background: (line: string) => string; isCurrent: IsCurrentAnswer };
interface RenderState {
	lastMessage?: AssistantMessage;
	isStreaming: boolean;
	messageId?: string;
	markdownSlots: Array<{ kind: string; markdown: Component }>;
}

function isCommentary(block: TextContent): boolean {
	try {
		return JSON.parse(block.textSignature ?? "null")?.phase === "commentary";
	} catch {
		// Older providers use opaque signatures rather than phase metadata.
		return false;
	}
}

/** Private renderer seam: use the actual CLI class, not its compatibility copy. */
export function installFinalAnswerHighlight(runtime: Runtime, background: (line: string) => string, isCurrent: IsCurrentAnswer, submitted: () => void = () => {}): boolean {
	// These accepted-input paths run before extension input hooks, including deferred
	// settlement prompts and the UI-only compaction queue. Never intercept keystrokes.
	const input = runtime.InteractiveMode?.prototype;
	if (!input || typeof input.getUserInput !== "function" || typeof input.queueCompactionMessage !== "function"
		|| typeof input.isExtensionCommand !== "function") return false;
	if (input[INPUT_PATCHED]) input[INPUT_PATCHED].submitted = submitted;
	else {
		const state = { submitted };
		const getUserInput = input.getUserInput;
		const queue = input.queueCompactionMessage;
		input.getUserInput = async function () {
			const text = await getUserInput.call(this);
			if (text.trim() && !this.isExtensionCommand(text)) {
				state.submitted();
				this.ui.requestRender();
			}
			return text;
		};
		input.queueCompactionMessage = function (text, mode) {
			queue.call(this, text, mode);
			state.submitted();
			this.ui.requestRender();
		};
		input[INPUT_PATCHED] = state;
	}
	const proto = runtime.AssistantMessageComponent?.prototype as
		| (AssistantMessageComponent & { [PATCHED]?: HighlightState })
		| undefined;
	if (!proto || typeof proto.render !== "function") return false;
	const existing = proto[PATCHED];
	if (existing) {
		existing.background = background;
		existing.isCurrent = isCurrent;
		return true;
	}
	const state = { background, isCurrent };
	const render = proto.render;
	const cache = new WeakMap<Component, { source: readonly string[]; style: string; top: boolean; bottom: boolean; lines: string[] }>();
	proto.render = function (width) {
		const view = this as unknown as RenderState;
		const message = view.lastMessage;
		if (view.isStreaming || message?.stopReason !== "stop"
			|| message.content.some((block) => block.type === "toolCall")
			|| !Array.isArray(view.markdownSlots)
			|| !state.isCurrent(message, view.messageId)) return render.call(this, width);

		const texts = message.content.filter((block): block is TextContent => block.type === "text" && !!block.text.trim());
		const style = state.background(" ");
		const answerSlots = view.markdownSlots.filter((slot) => slot.kind === "text")
			.filter((_slot, index) => texts[index] && !isCommentary(texts[index]));
		const restore: Array<() => void> = [];
		try {
			for (const slot of answerSlots) {
				const top = slot === answerSlots[0];
				const bottom = slot === answerSlots[answerSlots.length - 1];
				const markdown = slot.markdown;
				const original = markdown.render;
				restore.push(() => { markdown.render = original; });
				markdown.render = function (childWidth) {
					const source = original.call(this, childWidth);
					const cached = cache.get(markdown);
					if (cached?.source === source && cached.style === style
						&& cached.top === top && cached.bottom === bottom) return cached.lines;
					// Native terminal-image rows have cursor placement and no Markdown margin.
					const lines = source.map((line) => line.includes("\x1b_G") || line.includes("\x1b]1337;File=") ? line
						: state.background(line));
					if (source.length > 0) {
						const padding = state.background(" ".repeat(childWidth));
						if (top) lines.unshift(padding);
						if (bottom) lines.push(padding);
					}
					cache.set(markdown, { source, style, top, bottom, lines });
					return lines;
				};
			}
			return render.call(this, width);
		} finally {
			for (const reset of restore) reset();
		}
	};
	proto[PATCHED] = state;
	return true;
}

export default function (pi: ExtensionAPI): void {
	const background = observeBackground(pi);
	let settled = true;
	let pendingInput = false;
	const submitted = () => { pendingInput = true; settled = false; };
	pi.on("input", submitted);
	pi.on("agent_start", () => { settled = false; });
	pi.on("message_start", (event) => {
		if (event.message.role === "user") {
			pendingInput = false;
			settled = false;
		}
	});
	pi.on("agent_settled", (_event, ctx) => { settled = !pendingInput && !background(ctx); });
	pi.on("session_tree", (_event, ctx) => { settled = ctx.isIdle() && !pendingInput && !background(ctx); });
	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		// The context is invalidated before asynchronous reload finishes; the UI survives.
		const ui = ctx.ui;
		const session = ctx.sessionManager;
		pendingInput = false;
		settled = ctx.isIdle() && !background(ctx);
		let leaf: string | null | undefined;
		let latest: { id: string; message: AssistantMessage } | undefined;
		const isCurrent: IsCurrentAnswer = (message, messageId) => {
			if (!settled || background({ sessionManager: session })) return false;
			const currentLeaf = session.getLeafId();
			if (currentLeaf !== leaf) {
				leaf = currentLeaf;
				latest = undefined;
				const entries = session.buildContextEntries();
				for (let index = entries.length - 1; index >= 0; index--) {
					const entry = entries[index];
					if (entry.type !== "message") continue;
					if (entry.message.role === "assistant") latest = { id: entry.id, message: entry.message };
					// A user reply or tool result at the tail means there is no final answer yet.
					break;
				}
			}
			return latest !== undefined && (latest.message === message || latest.id === messageId);
		};
		try {
			const root = getPackageDir();
			const bundle = path.join(root, "dist/bundle/index.js");
			const entry = existsSync(bundle) ? bundle : path.join(root, "dist/index.js");
			const runtime = await import(pathToFileURL(entry).href) as Runtime;
			// Forest green is deliberately distinct from the grey user-message background.
			if (!installFinalAnswerHighlight(runtime, (line) => ui.theme.style(line, {
				bg: ui.theme.appearance === "dark" ? rgbColor(25, 59, 45) : rgbColor(229, 242, 233),
			}), isCurrent, submitted))
				console.warn("[final-answer-highlight] Pi's renderer changed; keeping native answers.");
		} catch (error) {
			console.warn("[final-answer-highlight] Could not attach background; keeping native answers:", error);
		}
	});
}
