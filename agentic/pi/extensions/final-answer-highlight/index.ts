/** Mark completed answers in the terminal without changing Markdown or stored messages. */
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir, type AssistantMessageComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import { rgbColor, type Component } from "@earendil-works/pi-tui";

const PATCHED = Symbol.for("pi.finalAnswerHighlight");
type Runtime = { AssistantMessageComponent: typeof AssistantMessageComponent };
interface RenderState {
	lastMessage?: AssistantMessage;
	isStreaming: boolean;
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
export function installFinalAnswerHighlight(runtime: Runtime, background: (line: string) => string): boolean {
	const proto = runtime.AssistantMessageComponent?.prototype as
		| (AssistantMessageComponent & { [PATCHED]?: { background: (line: string) => string } })
		| undefined;
	if (!proto || typeof proto.render !== "function") return false;
	const existing = proto[PATCHED];
	if (existing) {
		existing.background = background;
		return true;
	}
	const state = { background };
	const render = proto.render;
	const cache = new WeakMap<Component, { source: readonly string[]; style: string; lines: string[] }>();
	proto.render = function (width) {
		const view = this as unknown as RenderState;
		const message = view.lastMessage;
		if (view.isStreaming || message?.stopReason !== "stop"
			|| message.content.some((block) => block.type === "toolCall")
			|| !Array.isArray(view.markdownSlots)) return render.call(this, width);

		const texts = message.content.filter((block): block is TextContent => block.type === "text" && !!block.text.trim());
		const style = state.background(" ");
		const restore: Array<() => void> = [];
		let textIndex = 0;
		try {
			for (const slot of view.markdownSlots) {
				if (slot.kind !== "text") continue;
				const block = texts[textIndex++];
				if (!block || isCommentary(block)) continue;
				const markdown = slot.markdown;
				const original = markdown.render;
				restore.push(() => { markdown.render = original; });
				markdown.render = function (childWidth) {
					const source = original.call(this, childWidth);
					const cached = cache.get(markdown);
					if (cached?.source === source && cached.style === style) return cached.lines;
					// Native terminal-image rows have cursor placement and no Markdown margin.
					const lines = source.map((line) => line.includes("\x1b_G") || line.includes("\x1b]1337;File=") ? line
						: state.background(line));
					cache.set(markdown, { source, style, lines });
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
	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		// The context is invalidated before asynchronous reload finishes; the UI survives.
		const ui = ctx.ui;
		try {
			const root = getPackageDir();
			const bundle = path.join(root, "dist/bundle/index.js");
			const entry = existsSync(bundle) ? bundle : path.join(root, "dist/index.js");
			const runtime = await import(pathToFileURL(entry).href) as Runtime;
			// Warm amber is deliberately distinct from the grey user-message background.
			if (!installFinalAnswerHighlight(runtime, (line) => ui.theme.style(line, {
				bg: ui.theme.appearance === "dark" ? rgbColor(59, 46, 22) : rgbColor(255, 243, 214),
			})))
				console.warn("[final-answer-highlight] Pi's renderer changed; keeping native answers.");
		} catch (error) {
			console.warn("[final-answer-highlight] Could not attach background; keeping native answers:", error);
		}
	});
}
