// Power hold coordination; kept separate from macOS commands so transitions
// can be tested without spawning caffeinate or changing system sleep settings.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onLoopChange } from "../_loop_state/state.ts";

export class PowerLifecycle<Context> {
	private runActive = false;
	private loopActive = false;
	private readonly background = new Set<string>();

	constructor(
		private readonly engage: (ctx: Context) => void,
		private readonly release: (ctx: Context) => void,
	) {}

	loopChanged(active: boolean, ctx: Context): void {
		this.loopActive = active;
		this.releaseWhenIdle(ctx);
	}

	agentStarted(ctx: Context): void {
		this.runActive = true;
		this.engage(ctx);
	}

	agentEnded(ctx: Context): void {
		this.runActive = false;
		this.releaseWhenIdle(ctx);
	}

	backgroundChanged(owner: string, count: number, ctx: Context): void {
		if (count > 0) this.background.add(owner);
		else this.background.delete(owner);
		this.releaseWhenIdle(ctx);
	}

	stop(ctx: Context): void {
		this.runActive = false;
		this.loopActive = false;
		this.background.clear();
		this.release(ctx);
	}

	private releaseWhenIdle(ctx: Context): void {
		if (this.runActive || this.loopActive || this.background.size > 0) this.engage(ctx);
		else this.release(ctx);
	}
}

/** Bind power coordination without invoking macOS power commands. */
export function registerPowerLifecycle(pi: ExtensionAPI, lifecycle: PowerLifecycle<ExtensionContext>): void {
	let context: ExtensionContext | undefined;
	let closed = false;
	onLoopChange("caffeinate", (active, ctx) => {
		if (!closed) lifecycle.loopChanged(active, ctx);
	});
	pi.events.on("background:state", (value) => {
		if (closed || !context) return;
		const data = value as { owner: string; totalCount: number };
		// Power is process-wide: jobs from another conversation still need it.
		lifecycle.backgroundChanged(data.owner, data.totalCount, context);
	});
	pi.events.on("background:delivery", () => {
		// Delivery starts native preparation before agent_start (e.g. compaction).
		// Hold through that gap, then release only at the result-handling settlement.
		if (!closed && context) lifecycle.agentStarted(context);
	});
	pi.on("session_start", (_event, ctx) => {
		context = ctx;
		pi.events.emit("background:request-state", undefined);
	});
	pi.on("agent_start", (_event, ctx) => {
		context = ctx;
		lifecycle.agentStarted(ctx);
	});
	pi.on("agent_settled", (_event, ctx) => lifecycle.agentEnded(ctx));
	pi.on("session_shutdown", (_event, ctx) => {
		closed = true;
		lifecycle.stop(ctx);
	});
}
