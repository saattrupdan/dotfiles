import type { DisplayRenderers } from "./types.ts";
import { Container, Text } from "@earendil-works/pi-tui";
import { codemodeRenderers } from "./renderers.ts";
export function renderBranchResult(
	result: { content: Array<{ type: string; text?: string }> },
	options: { expanded: boolean; isPartial: boolean },
	theme: { fg: (color: "success" | "warning", text: string) => string },
	isError: boolean,
	summary: string,
	progress: string,
): Text {
	if (options.isPartial) return new Text(theme.fg("warning", `⋯ ${progress}`), 0, 0);
	const text = result.content
		.filter((item) => item.type === "text")
		.map((item) => item.text ?? "")
		.join("\n");
	if (options.expanded || isError)
		return new Text(text || (isError ? "Operation failed" : ""), 0, 0);
	return new Text(theme.fg("success", `✓ ${summary}`), 0, 0);
}

const labels: Record<string, [string, string]> = {
	isolated_new_branch: ["switched to new branch", "creating branch"],
	clean_up_isolated_branch: ["cleaned up branch and worktree", "cleaning up branch"],
	discard_isolated_branch: ["discarded branch and worktree", "discarding branch"],
};
export const branchRenderers: Record<string, DisplayRenderers> = Object.fromEntries(
	Object.entries(labels).map(([name, [summary, progress]]) => {
		const description = name === "isolated_new_branch" ? "Switching to new isolated branch"
			: name === "discard_isolated_branch" ? "Discarding existing branch" : "Clean up worktree";
		const renderers: DisplayRenderers = {
			renderShell: "self",
			renderCall(args, theme, context) {
				if (!context?.expanded)
					return codemodeRenderers.renderCall!({ description: args.check_only ? "Check branch removal readiness" : description }, theme, {
						...context, isPartial: context?.isPartial ?? true,
					});
				return new Text(
					theme.fg("toolTitle", theme.bold(name)) +
						(name === "isolated_new_branch" ? " " + theme.fg("accent", args.name ?? "...") : ""),
					0,
					0,
				);
			},
			renderResult(result, options, theme, context) {
				if (!options.expanded) return new Container();
				const checkOnly = context.args?.check_only === true;
				return renderBranchResult(result, { ...options, isPartial: false }, theme, context.isError, checkOnly ? "checked branch removal readiness" : summary!, checkOnly ? "checking branch removal readiness" : progress!);
			},
		};
		return [name, renderers];
	}),
);
