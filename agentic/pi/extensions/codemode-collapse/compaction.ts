/** Present native compaction as compact activity rows without touching session history. */
import type { AgentSessionEvent, CompactionSummaryMessageComponent, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Text, type Component, type Container, type TuiMouseEvent } from "@earendil-works/pi-tui";

const ROW = Symbol.for("pi.compactCompactionRow");
const PATCHED = Symbol.for("pi.compactCompactionRuntime");
type View = { theme(): ExtensionUIContext["theme"]; pad(): number };

type Host = {
	chatContainer: Container;
	outputPad: number;
	isInitialized: boolean;
	activeStatusIndicator?: Component & { kind: string; messageColorFn(text: string): string };
	ui: { requestRender(): void };
	createExtensionUIContext(): ExtensionUIContext;
	addMessageToChat(message: { role: string }, ...args: unknown[]): void;
	handleEvent(event: AgentSessionEvent): Promise<void>;
	[PATCHED]?: boolean;
};

type Runtime = {
	InteractiveMode: { prototype: Host };
	CompactionSummaryMessageComponent: typeof CompactionSummaryMessageComponent;
};

export function isCompactionRow(child: Component): boolean {
	return ROW in child;
}

function statusLines(width: number, view: View, label: string): string[] {
	return ["", ...new Text(view.theme().fg("muted", label), view.pad(), 0).render(width)];
}

class CompactionActivity implements Component {
	readonly [ROW] = true;
	failed = false;
	details?: string;
	private expanded = false;
	constructor(private view: View, private redraw: () => void) {}
	render(width: number): string[] {
		return [
			...statusLines(width, this.view, this.failed ? "✗ Session compaction failed" : "⋯ Compacting session"),
			...(this.expanded && this.details ? statusLines(width, this.view, this.details) : []),
		];
	}
	invalidate(): void {}
	handleMouse(event: TuiMouseEvent) {
		if (!this.failed || event.type !== "click" || event.button !== "left" || event.y < 1) return;
		this.expanded = !this.expanded;
		this.redraw();
		return { handled: true };
	}
}

/** Patch the CLI's actual runtime graph; native events still own cancellation, queues and terminal status. */
export function patchCompactCompaction(runtime: Runtime): void {
	const proto = runtime.InteractiveMode.prototype;
	if (proto[PATCHED]) return;
	if (typeof proto.addMessageToChat !== "function" || typeof proto.handleEvent !== "function")
		throw new Error("Pi compaction layout changed: transcript hooks are unavailable");
	const addMessage = proto.addMessageToChat;
	const handleEvent = proto.handleEvent;
	const pending = new WeakMap<Host, CompactionActivity>();
	const view = (host: Host): View => ({ theme: () => host.createExtensionUIContext().theme, pad: () => host.outputPad });

	proto.addMessageToChat = function (message, ...args) {
		const start = this.chatContainer.children.length;
		addMessage.call(this, message, ...args);
		if (message.role !== "compactionSummary") return;
		const children = this.chatContainer.children;
		const summary = children[start + 1];
		if (!(summary instanceof runtime.CompactionSummaryMessageComponent))
			throw new Error("Pi compaction layout changed: summary row is unavailable");
		// Native insertion adds a separate spacer; the compact row owns its separator instead.
		children.splice(start, 1);
		Object.defineProperty(summary, ROW, { value: true });
		const render = summary.render;
		const mouse = summary.handleMouse;
		const context = view(this);
		const redraw = () => this.ui.requestRender();
		const expanded = () => (summary as unknown as { expanded: boolean }).expanded;
		summary.render = function (width) {
			return expanded() ? ["", ...render.call(this, width)] : statusLines(width, context, "✓ Session compacted");
		};
		summary.handleMouse = function (event) {
			if (expanded()) return mouse.call(this, { ...event, y: event.y - 1, height: event.height - 1 });
			if (event.type !== "click" || event.button !== "left" || event.y < 1) return;
			this.setExpanded(true);
			redraw();
			return { handled: true, target: { component: this, originX: event.screenX - event.x, originY: event.screenY - event.y, width: event.width, height: event.height } };
		};
	};

	proto.handleEvent = function (event) {
		// Compaction occurs only after initialization. Leave startup's asynchronous path untouched.
		if (!this.isInitialized || (event.type !== "compaction_start" && event.type !== "compaction_end"))
			return handleEvent.call(this, event);
		if (event.type === "compaction_start") {
			const previous = pending.get(this);
			if (previous) this.chatContainer.removeChild(previous);
			const row = new CompactionActivity(view(this), () => this.ui.requestRender());
			pending.set(this, row);
			this.chatContainer.addChild(row);
			const result = handleEvent.call(this, event);
			const indicator = this.activeStatusIndicator;
			if (indicator?.kind === "compaction") {
				// Native embedded status labels inherit the thinking-level border color.
				// Keep the activity text neutral without changing the spinner or border.
				indicator.messageColorFn = (text) => view(this).theme().fg("muted", text);
				indicator.invalidate();
			}
			return result;
		}
		const row = pending.get(this) ?? new CompactionActivity(view(this), () => this.ui.requestRender());
		pending.delete(this);
		const failed = event.aborted || !event.result;
		if (!failed) this.chatContainer.removeChild(row);
		const start = this.chatContainer.children.length;
		// The initialized native compaction branch updates chat synchronously, before flushing queued input.
		const result = handleEvent.call(this, event);
		if (failed) {
			row.failed = true;
			// Native cancellation/errors add one spacer and one diagnostic. Snapshot the event text:
			// automatic cancellation otherwise retains a renderer reading mutable lastStatusMessage.
			if (event.aborted || event.errorMessage) this.chatContainer.children.splice(start, 2);
			row.details = event.aborted ? "Compaction cancelled" : event.errorMessage;
			if (!this.chatContainer.children.includes(row)) this.chatContainer.addChild(row);
		}
		this.ui.requestRender();
		return result;
	};
	proto[PATCHED] = true;
}
