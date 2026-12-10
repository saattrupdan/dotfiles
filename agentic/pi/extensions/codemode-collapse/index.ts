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
	const input = description.replace("the input is the raw body of an async function (not JSON, no code fence)", "Pass a JSON object with required `description` (brief single-line action label; aim for 1–5 words) and `code` (JavaScript source, no code fence). Code runs as an async function body").replace(
		"The input is raw JavaScript (not JSON, no code fence), run as",
		"Pass a JSON object with required `description` (brief single-line action label; aim for 1–5 words) and `code` (JavaScript source, no code fence). Code runs as",
	);
	return input + "\nReliability: load relevant skills before batching; prefer native read/edit/Python tools and short scripts over nested language escaping. Use String.raw for embedded Python, never literal NULs. Inspect describeTool before unfamiliar calls. Bash returns an object: inspect exit_code/output, do not JSON.parse the object. Unranged raw reads return strings; ranged raw reads return {type: raw_batch,text,nextOffset,eof}. Follow nextOffset, concatenate text until eof, then parse JSON once. A needs_guidance pause did not execute blocked calls; apply guidance before issuing remaining calls. Never replay completed mutations from partial batches.";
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
			const captured = captureQuestionAnswers(native);
			pi.registerTool({
				...captured,
				async execute(id, input, signal, onUpdate, ctx) {
					const result = await captured.execute(id, input, signal, onUpdate, ctx);
					const output = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
					if (!result.isError || !/SyntaxError|literal NUL/.test(output)) return result;
					return { ...result, content: [...result.content, { type: "text" as const, text: "Recovery: Prefer native read/edit/Python tools or split the script into short calls. Use String.raw for embedded code and escaped NULs, not literal NUL bytes. Inspect returned types before JSON.parse; concatenate raw_batch.text following nextOffset until eof before parsing. Do not replay completed mutations: inspect the native call outcomes above and retry only unfinished work. The original error and completed calls are preserved." }] };
				},
				description: describeInput(native.description),
				parameters,
				constrainedSampling: false,
				prepareLoadout(loadout) {
					const changes = native.prepareLoadout!(loadout)!;
					let description = describeInput(changes.descriptions?.codemode ?? native.description);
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
