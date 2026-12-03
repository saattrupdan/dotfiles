/** Add required call descriptions while keeping Pi's codemode runner and tool discovery. */
import { createCodemodeExtension, getPackageDir, type ExtensionAPI, type ToolDefinition, type ToolLoadout } from "@earendil-works/pi-coding-agent";
import { createRequire } from "node:module";
import path from "node:path";
import { Type } from "typebox";
import { collapseCodemodeRenderers } from "../_tool-display/renderers.ts";
import { installCompactCodemodeLayout } from "./layout.ts";
import { captureQuestionAnswers } from "./questions.ts";

const { toCodemodeIdentifier, schemaToType } = createRequire(path.join(getPackageDir(), "package.json"))("./node_modules/@earendil-works/pi-codemode/dist/declarations.js") as {
	toCodemodeIdentifier(name: string): string;
	schemaToType(schema: object, options?: { maxChars?: number }): string;
};

function compactSignatures(loadout: ToolLoadout): string {
	return loadout.callable
		.filter((tool) => tool.name !== "codemode" && !loadout.getNamespace(tool.name))
		.map((tool) => {
			// Keep validation-relevant structure without repeating long parameter prose.
			const schema = JSON.parse(JSON.stringify(tool.parameters, (key, value) =>
				key === "description" && typeof value === "string" ? undefined : value)) as { properties?: Record<string, { description?: string }> };
			// Units are not expressible in TypeScript: seconds and milliseconds are not interchangeable.
			for (const name of ["timeout", "timeout_ms"]) {
				const description = (tool.parameters as typeof schema).properties?.[name]?.description;
				if (schema.properties?.[name] && typeof description === "string")
					schema.properties[name].description = description;
			}
			const result = tool.outputSchema ? schemaToType(tool.outputSchema, { maxChars: 1600 }) : "string";
			return toCodemodeIdentifier(tool.name) + "(args: " + schemaToType(schema, { maxChars: 2400 }) + "): Promise<" + result + ">";
		}).join("\n");
}

function describeInput(description: string): string {
	return description.replace(
		"The input is raw JavaScript (not JSON, no code fence), run as",
		"Pass a JSON object with required `description` (brief single-line action label; aim for 1–5 words) and `code` (JavaScript source, no code fence). Code runs as",
	);
}

export default function (pi: ExtensionAPI): Promise<void> {
	createCodemodeExtension()({
		...pi,
		registerTool(tool) {
			const parameters = Type.Object({
				description: Type.String({
					description: "Brief single-line description of the action; aim for 1–5 words, for example Checking the API validation.",
					pattern: "^(?![\\s\\S]*[\\x00-\\x1F\\x7F-\\x9F])\\S+(?: \\S+)*$",
				}),
				code: Type.String({ description: "JavaScript source, including literal newlines. An optional // @options: line must be the first line of code." }),
			});
			// The native runner consumes code; the extra description stays in the call for rendering.
			const native = tool as unknown as ToolDefinition<typeof parameters>;
			pi.registerTool({
				...captureQuestionAnswers(native),
				description: describeInput(native.description),
				parameters,
				constrainedSampling: false,
				prepareLoadout(loadout) {
					const changes = native.prepareLoadout!(loadout)!;
					let description = describeInput(changes.descriptions!.codemode);
					const signatures = compactSignatures(loadout);
					if (signatures) {
						description = description.includes("Nested tools:")
							? description.replace("Nested tools:", `Nested tools:\nCompact input declarations; use describeTool(name) for semantics, units and return shape before unfamiliar calls.\n${signatures}`)
							: `${description}\n\nNested tools:\nCompact input declarations; use describeTool(name) for semantics, units and return shape before unfamiliar calls.\n${signatures}`;
					}
					return {
						...changes,
						descriptions: {
							...changes.descriptions,
							codemode: description,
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
