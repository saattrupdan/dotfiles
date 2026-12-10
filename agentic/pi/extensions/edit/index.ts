import { constants } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { createEditToolDefinition, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { editToolRenderers } from "../_tool-display/catalog.ts";

type Edit = { oldText: string; newText: string };
const normalized = (text: string) => text.replace(/\r\n?/g, "\n");

function validateExactEdits(content: string, edits: Edit[]) {
	const spans: Array<{ start: number; end: number; index: number }> = [];
	const lineAt = (offset: number) => content.slice(0, offset).split("\n").length;
	for (const [index, edit] of edits.entries()) {
		const needle = normalized(edit.oldText);
		if (!needle) throw new Error("Each oldText must contain nonempty exact text.");
		const offsets: number[] = [];
		for (let offset = content.indexOf(needle); offset >= 0 && offsets.length < 6; offset = content.indexOf(needle, offset + 1)) offsets.push(offset);
		if (!offsets.length) {
			const words = new Set(needle.match(/[\p{L}\p{N}_]+/gu) ?? []);
			const candidates = content.split("\n").map((text, line) => ({ text, line, score: (text.match(/[\p{L}\p{N}_]+/gu) ?? []).filter(word => words.has(word)).length }))
				.filter(row => row.score > 0).sort((a, b) => b.score - a.score).slice(0, 5);
			const context = candidates.map(row => "line " + (row.line + 1) + ": " + row.text.slice(0, 500)).join("\n");
			throw new Error(("No exact match for edits[" + index + "]. File unchanged. Candidate context for rereading only:\n" + (context || "No nearby text found; read the relevant section first.") + "\nCopy exact whitespace, quotes and dashes from read; approximate matches never mutate.").slice(0, 4000));
		}
		if (offsets.length > 1) throw new Error("Multiple exact matches for edits[" + index + "] at " + offsets.slice(0, 5).map(offset => "line " + lineAt(offset)).join(", ") + (offsets.length > 5 ? " (more matches omitted)" : "") + ". File unchanged; include unique surrounding context.");
		spans.push({ start: offsets[0], end: offsets[0] + needle.length, index });
	}
	spans.sort((a, b) => a.start - b.start);
	for (let index = 1; index < spans.length; index++) {
		const previous = spans[index - 1], current = spans[index];
		if (current.start < previous.end) throw new Error("edits[" + previous.index + "] and edits[" + current.index + "] overlap at line " + lineAt(current.start) + ". File unchanged. Merge the overlapping block into one edit or target disjoint original-file regions.");
	}
	return spans;
}

export default function (pi: ExtensionAPI) {
	const renderBase = createEditToolDefinition(process.cwd());
	pi.registerTool({
		...renderBase,
		exposure: "codemode",
		description: renderBase.description + " Matching is exact after BOM/line-ending handling; whitespace, quotes and dashes are not interchangeable. Failures provide bounded candidate line context without modifying the file.",
		async execute(id, input, signal, onUpdate, ctx: ExtensionToolContext) {
			const nativeEdits = input.edits.map(edit => ({ ...edit }));
			let exactContent: string;
			const base = createEditToolDefinition(ctx?.cwd ?? process.cwd(), { operations: {
				access: file => access(file, constants.R_OK | constants.W_OK),
				readFile: async file => {
					const buffer = await readFile(file);
					const raw = buffer.toString("utf8"), bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "", body = raw.slice(bom.length), source = normalized(body);
					const spans = validateExactEdits(source, input.edits);
					const boundaries = new Set(spans.flatMap(span => [span.start, span.end]));
					const offsets = new Map<number, number>();
					for (let rawOffset = 0, offset = 0; rawOffset <= body.length; offset++) {
						if (boundaries.has(offset)) offsets.set(offset, rawOffset);
						if (rawOffset === body.length) break;
						rawOffset += body[rawOffset] === "\r" && body[rawOffset + 1] === "\n" ? 2 : 1;
					}
					let target = source, rawTarget = body;
					for (const span of [...spans].reverse()) {
						const replacement = normalized(input.edits[span.index].newText), start = offsets.get(span.start)!, end = offsets.get(span.end)!;
						const ending = body.slice(start).match(/\r\n|\r|\n/)?.[0] ?? body.match(/\r\n|\r|\n/)?.[0] ?? "\n";
						target = target.slice(0, span.start) + replacement + target.slice(span.end);
						rawTarget = rawTarget.slice(0, start) + replacement.replace(/\n/g, ending) + rawTarget.slice(end);
					}
					exactContent = bom + rawTarget;
					nativeEdits.splice(0, nativeEdits.length, { oldText: source, newText: target });
					return buffer;
				},
				writeFile: file => writeFile(file, exactContent, "utf8"),
			} });
			const result = await base.execute(id, { ...input, edits: nativeEdits }, signal, onUpdate, ctx);
			return { ...result, content: [{ type: "text" as const, text: "Successfully replaced " + input.edits.length + " block(s) in " + input.path + "." }] };
		},
		...editToolRenderers,
	});
}
