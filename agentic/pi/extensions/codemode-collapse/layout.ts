/** Compact adjacent tool rows in the transcript without changing stored messages. */
import { getPackageDir, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Container, type Component } from "@earendil-works/pi-tui";
import { isCompactionRow, patchCompactCompaction } from "./compaction.ts";
import { answeredQuestions, useQuestionMessageClasses } from "../_tool-display/question-transcript.ts";

const PATCHED = Symbol.for("pi.compactToolSpacing");

/** Keep native child heights and mouse hit regions aligned with the compact transcript. */
export function installCompactToolSpacing(chat: Container, isTool: (child: Component) => boolean = (child) => child instanceof ToolExecutionComponent): void {
	const marked = chat as Container & { [PATCHED]?: boolean };
	if (marked[PATCHED]) return;
	marked[PATCHED] = true;
	const offsets = new WeakMap<Component, number>();
	const mousePatched = new WeakSet<Component>();
	const render = chat.render;
	const handleMouse = chat.handleMouse;

	chat.render = function (width) {
		let previous: Component | undefined;
		const restore: Array<() => void> = [];
		try {
			for (const child of this.children) {
				const compact = (row: Component) => {
					const details = row as unknown as { toolName?: string; result?: { details?: unknown }; expanded?: boolean };
					if (details.toolName === "codemode" && !details.expanded && answeredQuestions(details.result?.details).length) return false;
					return isTool(row) || isCompactionRow(row)
						|| (row as Component & { message?: { customType?: string } }).message?.customType === "background:complete";
				};
				const tool = compact(child);
				if (tool && child.handleMouse && !mousePatched.has(child)) {
					const mouse = child.handleMouse;
					child.handleMouse = function (event) {
						const offset = offsets.get(child) ?? 0;
						return mouse.call(this, { ...event, y: event.y + offset, height: event.height + offset });
					};
					mousePatched.add(child);
				}
				const original = child.render;
				restore.push(() => { child.render = original; });
				child.render = function (childWidth) {
					let lines = original.call(this, childWidth);
					// Native image attachments bypass renderResult; keep them behind expansion too.
					const details = child as unknown as { toolName?: string; expanded?: boolean; result?: { details?: unknown }; selfRenderHeight?: number };
					if (details.toolName === "codemode" && !details.expanded) {
						const height = answeredQuestions(details.result?.details).length ? (details.selfRenderHeight ?? 1) + 1 : 2;
						lines = lines.slice(0, height);
					}
					const offset = tool && previous !== undefined && compact(previous) && lines[0] === "" ? 1 : 0;
					offsets.set(child, offset);
					if (offset) lines = lines.slice(offset);
					if (lines.length) previous = child;
					return lines;
				};
			}
			return render.call(this, width);
		} finally {
			for (const reset of restore) reset();
		}
	};
	chat.handleMouse = function (event) {
		this.render(event.width);
		return handleMouse.call(this, event);
	};
}

/** Attach to the actual CLI class; history rebuilds and live updates share this container. */
export async function installCompactCodemodeLayout(): Promise<void> {
	const root = getPackageDir();
	const bundle = path.join(root, "dist/bundle/index.js");
	const runtime = await import(pathToFileURL(existsSync(bundle) ? bundle : path.join(root, "dist/index.js")).href);
	useQuestionMessageClasses(runtime);
	type Mode = { chatContainer: Container; renderSessionEntries(...args: unknown[]): unknown; [PATCHED]?: boolean };
	patchCompactCompaction(runtime);
	const proto = runtime.InteractiveMode.prototype as Mode;
	if (proto[PATCHED]) return;
	const original = proto.renderSessionEntries;
	if (typeof original !== "function") throw new Error("Pi transcript layout changed: renderSessionEntries is unavailable");
	proto.renderSessionEntries = function (...args) {
		// Read grouping owns a projected container with the same spacing transform.
		const grouped = this.chatContainer as Container & { [key: symbol]: unknown };
		if (!grouped[Symbol.for("pi.readGroups.compactChat")])
			installCompactToolSpacing(this.chatContainer, (child) => child instanceof runtime.ToolExecutionComponent);
		return original.apply(this, args);
	};
	proto[PATCHED] = true;
}
