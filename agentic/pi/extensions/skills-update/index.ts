/** Update global skills once daily on interactive startup, or with /skills-update. */
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SkillsUpdater } from "./updater.ts";

export default function (pi: ExtensionAPI) {
	const stateHome = process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state");
	const stateDir = path.join(stateHome, "pi", "skills-update");
	const updater = new SkillsUpdater({
		stateDir,
		skillsLock: process.env.XDG_STATE_HOME
			? path.join(process.env.XDG_STATE_HOME, "skills", ".skill-lock.json")
			: path.join(os.homedir(), ".agents", ".skill-lock.json"),
		exec: (command, args, options) => pi.exec(command, args, options),
	});

	const run = async (ctx: ExtensionContext, force: boolean) => {
		ctx.ui.setStatus("skills-update", "Updating skills…");
		try {
			const result = await updater.update(force);
			if (result.status === "complete") {
				ctx.ui.notify("Global skills checked and updated. Start a new session to refresh skill metadata.", "info");
			} else if (result.status === "failed") {
				ctx.ui.notify(`Skills update failed: ${result.message}${result.logFile ? ` Details: ${result.logFile}` : ""}`, "warning");
			} else if (force) {
				ctx.ui.notify(result.status === "busy" ? "A skills update is already running." : "No globally tracked skills to update.", "info");
			}
		} catch (error) {
			ctx.ui.notify(`Skills update failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
		} finally {
			ctx.ui.setStatus("skills-update", undefined);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.hasUI) void run(ctx, false);
	});
	pi.on("session_shutdown", () => { updater.cancel(); });
	pi.registerCommand("skills-update", {
		description: "Update globally installed skills now, bypassing the daily limit.",
		handler: async (_args, ctx) => { await run(ctx, true); },
	});
}
