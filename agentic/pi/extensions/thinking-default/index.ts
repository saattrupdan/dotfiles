/** Persist explicit keyboard effort changes without overriding Pi's native key handling. */
import { getAgentDir, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

export default function (pi: ExtensionAPI) {
	let unsubscribe: (() => void) | undefined;
	let pending = Promise.resolve();

	pi.on("session_start", (_event, ctx) => {
		unsubscribe?.();
		unsubscribe = undefined;
		if (!ctx.hasUI) return;
		unsubscribe = ctx.ui.onTerminalInput((data) => {
			if (!matchesKey(data, "shift+tab") || isKeyRelease(data)) return;
			const previous = pi.getThinkingLevel();
			// Native editor handling is synchronous and follows these listeners. Observe
			// its result rather than consuming the key or persisting menu navigation.
			queueMicrotask(() => {
				const selected = pi.getThinkingLevel();
				if (selected === previous) return;
				pending = pending.then(async () => {
					try {
						const settings = SettingsManager.create(ctx.cwd, getAgentDir());
						settings.setDefaultThinkingLevel(selected);
						await settings.flush();
						const errors = settings.drainErrors();
						if (errors.length) throw errors[0].error;
					} catch (error) {
						ctx.ui.notify(`Could not save thinking default: ${error instanceof Error ? error.message : String(error)}`, "error");
					}
				});
			});
		});
	});

	pi.on("session_shutdown", async () => {
		unsubscribe?.();
		unsubscribe = undefined;
		await pending;
	});
}
