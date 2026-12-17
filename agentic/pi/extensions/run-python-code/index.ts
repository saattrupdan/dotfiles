/** Execute multiline Python directly instead of wrapping it in bash/heredocs. */
import path from "node:path";
import { backgroundMessageRenderer } from "../_background/messages.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { pythonCodeRenderers } from "../_tool-display/renderers.ts";
import { runPythonCode, validatePythonInput } from "./runner.ts";
import { BackgroundSchema, UpdateIntervalSchema, startBackground } from "../_background/jobs.ts";

export default function (pi: ExtensionAPI) {
	pi.registerMessageRenderer("background:complete", backgroundMessageRenderer);
	pi.registerMessageRenderer("background:progress", backgroundMessageRenderer);
	pi.registerTool({
		name: "python",
		exposure: "codemode",
		label: "python",
		description: "Run multiline Python source locally or on an SSH config alias. Prefer this tool over bash Python heredocs, python -c, and shell-quoted Python snippets. Pass code as plain source with normal newlines, indentation, quotes, and Unicode; no shell escaping or heredoc delimiters. Uses uv run with the selected Python interpreter and project environment. Local runs use a temporary uv cache rather than locking or growing the shared cache. Returns stdout/stderr, exit code, and a full-output file; output is limited to the last 2000 lines/50 KiB. Execution is cancelled on abort or timeout (default 120 seconds). SSH uses non-interactive authentication and requires uv on the remote PATH. Set background=true for a local tmux job that returns immediately and steers completion output/exit status back to Pi. Background SSH is not supported. Background jobs keep only the last 2000 lines/50 KiB in memory, no files, and stop on Pi session shutdown/reload or process crash. Existing timeout limits still apply. update_interval chooses the next progress report (default 300 seconds, maximum 3600), independent of execution timeout and monitoring frequency; use background_status to adapt it while running. Print newline-terminated PI_PROGRESS: milestone descriptions for earlier meaningful updates (coalesced to at most one per 30 seconds), not on every monitoring poll. Code runs with the same permissions as bash; respect the current agent's read-only or write restrictions.",
		outputSchema: Type.Union([Type.String(), BackgroundSchema]),
		parameters: Type.Object({
			update_interval: UpdateIntervalSchema,
			background: Type.Optional(Type.Boolean({ default: false, description: "Run locally in an owned tmux job, returning immediately; completion arrives as a steering message." })),
			description: Type.String({ description: "Brief single-line description of the action; aim for 1–5 words, for example Checking the API validation.", pattern: "^(?![\\s\\S]*[\\x00-\\x1F\\x7F-\\x9F])\\S+(?: \\S+)*$" }),
			code: Type.String({ minLength: 1, pattern: "\\S", description: "Python source, including literal newlines and indentation. Do not wrap it in a shell command or heredoc." }),
			ssh_alias: Type.Optional(Type.String({ description: "SSH config alias, for example sparkie. Omit to run locally." })),
			cwd: Type.Optional(Type.String({ description: "Working directory. Locally resolves relative to the current project; remotely use a path on the SSH server (defaults to its login directory)." })),
			python: Type.Optional(Type.String({ description: "Python executable name or path passed to uv run; defaults to python. No shell arguments." })),
			timeout: Type.Optional(Type.Number({ description: "Timeout in seconds, including launch/connection time; default 120, maximum 86400.", exclusiveMinimum: 0, maximum: 86400 })),
		}),
		async execute(_id, params, signal, onUpdate, ctx) {
			onUpdate?.({ content: [], details: undefined });
			try {
				if (params.background) {
					if (params.ssh_alias !== undefined) throw new Error("background=true supports local Python only; omit ssh_alias or use foreground execution.");
					const { timeout, python } = validatePythonInput(params, ctx.cwd, signal);
					return await startBackground(pi, {
						executable: "uv", args: ["run", "--no-cache", "--", python, "-u", "-c", "import sys; exec(compile(sys.stdin.read(), '<python>', 'exec'))"],
						stdin: params.code, cwd: path.resolve(ctx.cwd, params.cwd ?? "."), timeout, update_interval: params.update_interval, label: params.description,
					}, ctx, signal);
				}
				const result = await runPythonCode(params, ctx.cwd, signal);
				const text = `${result.output || "(no output)"}\n\nExit code: ${result.exitCode ?? "terminated"}${result.truncated ? `\nOutput truncated. Full output: ${result.outputPath}` : ""}`;
				return { content: [{ type: "text", text }], details: result, structuredContent: text, isError: result.exitCode !== 0 };
			} catch (error) {
				return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
			}
		},
		...pythonCodeRenderers,
	});
}
