/** Main and replayed bash rows share their native rendering and collapsed status. */
import { createBashToolDefinition, getShellConfig, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { backgroundMessageRenderer } from "../_background/messages.ts";
import { Type } from "typebox";
import { BackgroundSchema, UpdateIntervalSchema, registerBackgroundStatus, startBackground } from "../_background/jobs.ts";
import { bashToolRenderers } from "../_tool-display/catalog.ts";

export default function (pi: ExtensionAPI) {
	pi.registerMessageRenderer("background:complete", backgroundMessageRenderer);
	pi.registerMessageRenderer("background:progress", backgroundMessageRenderer);
	registerBackgroundStatus(pi);
	const native = createBashToolDefinition(process.cwd());
	pi.registerTool({ ...native, ...bashToolRenderers, exposure: "codemode",
		description: native.description + " Set background=true to run locally in an owned tmux job and return immediately. Completion (exit code and bounded output) arrives as a steering message. Jobs are killed when this Pi session closes/reloads or its process crashes. No job files or full-output log are retained. timeout remains seconds; omitted means no timeout. update_interval chooses the next progress report (default 300 seconds, maximum 3600); this is not an execution timeout or monitoring interval. Use background_status to adapt it while running. Print newline-terminated PI_PROGRESS: milestone descriptions for earlier meaningful updates (coalesced to at most one per 30 seconds), not on every monitoring poll. Cancel using tmux kill-session -t the returned tmux_session.",
		parameters: Type.Object({ ...native.parameters.properties,
			update_interval: UpdateIntervalSchema,
			description: Type.Optional(Type.String({ minLength: 1, maxLength: 180, description: "Short human-readable task name for background jobs, never the shell command." })),
			background: Type.Optional(Type.Boolean({ default: false, description: "Run in an owned tmux job; return immediately and steer completion back to this session." })),
		}),
		outputSchema: Type.Union([native.outputSchema!, BackgroundSchema]),
		async execute(id, params, signal, onUpdate, ctx) {
			if (params.command.includes("\0")) return Promise.resolve({ content: [{ type: "text" as const, text: "Invalid command: literal NUL bytes cannot be passed to bash. Use a literal backslash escape instead." }], details: undefined, isError: true });
			if (params.background) {
				try {
					const shell = getShellConfig();
					return await startBackground(pi, { executable: shell.shell, args: [...shell.args, params.command], cwd: ctx.cwd, timeout: params.timeout, update_interval: params.update_interval, label: params.description?.trim() || "Bash job" }, ctx, signal);
				} catch (error) {
					return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
				}
			}
			return native.execute(id, params, signal, onUpdate, ctx);
		},
	});
}
