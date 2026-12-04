/** Observe owned background work without confusing native settlement with workflow completion. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type State = { owner: string; sessionId: string; count: number; totalCount: number };
export function observeBackground(pi: ExtensionAPI): (ctx?: Pick<ExtensionContext, "sessionManager">) => boolean {
	const owners = new Map<string, State>();
	pi.events.on("background:state", (value) => {
		const state = value as State;
		if (state.totalCount > 0) owners.set(state.owner, state);
		else owners.delete(state.owner);
	});
	// Managers answer synchronously; late consumers recover jobs already running.
	pi.events.emit("background:request-state", undefined);
	return (ctx) => [...owners.values()].some(state => ctx
		? state.sessionId === ctx.sessionManager.getSessionId() && state.count > 0
		: state.totalCount > 0);
}
