/** Add required call descriptions while keeping Pi's codemode runner and tool discovery. */
import { createCodemodeExtension, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { collapseCodemodeRenderers } from "../_tool-display/renderers.ts";
import { installCompactCodemodeLayout } from "./layout.ts";
import { captureQuestionAnswers } from "./questions.ts";
import { LOOP_NO_QUESTIONS_ENV } from "../_loop_state/state.ts";

function describeInput(description: string): string {
	const input = description.replace("the input is the raw body of an async function (not JSON, no code fence)", "Pass a JSON object with required `description` (brief single-line action label; aim for 1–5 words) and `code` (JavaScript source, no code fence). Code runs as an async function body").replace(
		"The input is raw JavaScript (not JSON, no code fence), run as",
		"Pass a JSON object with required `description` (brief single-line action label; aim for 1–5 words) and `code` (JavaScript source, no code fence). Code runs as",
	);
	return input + "\nReliability: load relevant skills before batching; prefer native read/edit/Python tools and short scripts over nested language escaping. Use String.raw for embedded Python, never literal NULs. Use api(name) before unfamiliar calls. Bash returns an object: inspect exit_code/output, do not JSON.parse the object. Unranged raw reads return strings; ranged raw reads return {type: raw_batch,text,nextOffset,eof}. Follow nextOffset, concatenate text until eof, then parse JSON once. A needs_guidance pause did not execute blocked calls; apply guidance before issuing remaining calls. Never replay completed mutations from partial batches.";
}

export default function (pi: ExtensionAPI): Promise<void> {
	createCodemodeExtension()({
		...pi,
		getAllTools() {
			const tools = pi.getAllTools();
			return process.env[LOOP_NO_QUESTIONS_ENV] === "1" ? tools.filter(tool => tool.name !== "question") : tools;
		},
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
					const scriptContext = ctx && process.env[LOOP_NO_QUESTIONS_ENV] === "1"
						? Object.create(ctx, { tools: { get: () => ctx.tools.filter(tool => tool.name !== "question") } }) as typeof ctx
						: ctx;
					const result = await captured.execute(id, input, signal, onUpdate, scriptContext);
					const output = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
					if (!result.isError || !/SyntaxError|literal NUL/.test(output)) return result;
					return { ...result, content: [...result.content, { type: "text" as const, text: "Recovery: Prefer native read/edit/Python tools or split the script into short calls. Use String.raw for embedded code and escaped NULs, not literal NUL bytes. Inspect returned types before JSON.parse; concatenate raw_batch.text following nextOffset until eof before parsing. Do not replay completed mutations: inspect the native call outcomes above and retry only unfinished work. The original error and completed calls are preserved." }] };
				},
				description: describeInput(native.description),
				parameters,
				constrainedSampling: false,
				prepareLoadout(loadout) {
					const changes = native.prepareLoadout!(loadout)!;
					const description = describeInput(changes.descriptions?.codemode ?? native.description);
					return {
						...changes,
						hiddenDeclarations: pi.getSettings().codemode?.mode === "only"
							? [...(changes.hiddenDeclarations ?? []), ...loadout.declared.filter(tool => loadout.getExposure(tool.name) === "codemode").map(tool => tool.name)]
							: changes.hiddenDeclarations,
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
