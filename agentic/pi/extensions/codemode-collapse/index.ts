/** Add required call descriptions while keeping Pi's codemode runner and tool discovery. */
import { createCodemodeExtension, getPackageDir, type ExtensionAPI, type ToolDefinition, type ToolLoadout } from "@earendil-works/pi-coding-agent";
import { createRequire } from "node:module";
import path from "node:path";
import { Type } from "typebox";
import { collapseCodemodeRenderers } from "../_tool-display/renderers.ts";
import { installCompactCodemodeLayout } from "./layout.ts";

const { toCodemodeIdentifier } = createRequire(path.join(getPackageDir(), "package.json"))("./node_modules/@earendil-works/pi-codemode/dist/declarations.js") as {
	toCodemodeIdentifier(name: string): string;
};

function compactSignatures(loadout: ToolLoadout): string {
	return loadout.callable
		.filter((tool) => tool.name !== "codemode" && !loadout.getNamespace(tool.name))
		.map((tool) => {
			const schema = tool.parameters as { properties?: Record<string, unknown>; required?: string[] };
			const properties = schema.properties;
			if (!properties || typeof properties !== "object" || Array.isArray(properties))
				return `${toCodemodeIdentifier(tool.name)}(...)`;
			const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
			const args = Object.keys(properties).map((key) => {
				const name = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
				return name + (required.has(key) ? "" : "?");
			});
			return `${toCodemodeIdentifier(tool.name)}({${args.join(",")}})`;
		}).join("\n");
}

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
					let description = describeInput(changes.descriptions!.codemode);
					const signatures = compactSignatures(loadout);
					if (signatures) {
						description = description.includes("Nested tools:")
							? description.replace("Nested tools:", `Nested tools:\n${signatures}`)
							: `${description}\n\nNested tools:\n${signatures}`;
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
