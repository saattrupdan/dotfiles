/** Add required call descriptions while keeping Pi's codemode runner and tool discovery. */
import { createCodemodeExtension, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { collapseCodemodeRenderers } from "../_tool-display/renderers.ts";
import { installCompactCodemodeLayout } from "./layout.ts";

function describeInput(description: string): string {
	return description.replace(
		"The input is raw JavaScript (not JSON, no code fence), run as",
		"Pass a JSON object with required `description` (1–5 words describing the action) and `code` (JavaScript source, no code fence). Code runs as",
	);
}

export default function (pi: ExtensionAPI): Promise<void> {
	createCodemodeExtension()({
		...pi,
		registerTool(tool) {
			const parameters = Type.Object({
				description: Type.String({
					description: "Very brief description of what the code does (1–5 words), for example Checking the API validation.",
					pattern: "^(?![\\s\\S]*[\\x00-\\x1F\\x7F-\\x9F])\\S+(?: \\S+){0,4}$",
				}),
				code: Type.String({ description: "JavaScript source, including literal newlines. An optional // @options: line must be the first line of code." }),
			});
			// The native runner consumes code; the extra description stays in the call for rendering.
			const native = tool as unknown as ToolDefinition<typeof parameters>;
			pi.registerTool({
				...native,
				description: describeInput(native.description),
				parameters,
				constrainedSampling: false,
				prepareLoadout(loadout) {
					const changes = native.prepareLoadout!(loadout)!;
					return {
						...changes,
						descriptions: {
							...changes.descriptions,
							codemode: describeInput(changes.descriptions!.codemode),
						},
					};
				},
			});
		},
	});
	pi.registerToolRenderer((name, next) =>
		name === "codemode" ? collapseCodemodeRenderers(next()) : next());
	return installCompactCodemodeLayout();
}
