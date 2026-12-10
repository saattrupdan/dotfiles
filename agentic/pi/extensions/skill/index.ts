import { skillRenderers } from "../_tool-display/renderers.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { Type } from "typebox";

import { markSkillLoadedForSession, registerAutoload } from "./autoload.ts";
import { discoverSkills, readSkillContent } from "./discovery.ts";
import { formatSkillCatalogue, searchSkillMetadata } from "./catalogue.ts";
import { registerAutoloadRenderOverrides } from "./render-overrides.ts";

const Params = Type.Object({
	name: Type.Optional(Type.String({ minLength: 1, pattern: "\\S", description: "Skill name to load in full." })),
	query: Type.Optional(Type.String({ minLength: 1, pattern: "\\S", description: "Task or keywords to search skill names and descriptions." })),
}, { additionalProperties: false, oneOf: [{ required: ["name"] }, { required: ["query"] }] });

function registerSkillTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "skill",
		exposure: "codemode",
		label: "skill",
		description:
			"Search skill metadata with query, or load full instructions and their directory with name. " +
			"Supply exactly one. Search returns up to five matches without loading skills; name loads without truncation.",
		parameters: Params,

		async execute(_toolCallId, input, _signal, _onUpdate, ctx) {
			const name = input.name?.trim();
			const query = input.query?.trim();
			if ((!name && !query) || (input.name !== undefined && input.query !== undefined)) {
				return {
					content: [{ type: "text", text: "Supply exactly one non-empty name or query." }],
					isError: true,
					details: undefined,
				};
			}
			const skills = discoverSkills(ctx.cwd);
			if (query) {
				const matches = searchSkillMetadata(skills, query);
				return {
					content: [{ type: "text", text: JSON.stringify(matches, null, 2) }],
					details: { matches: matches.length },
				};
			}
			const skill = skills.find((s) => s.name === name);

			if (!skill) {
				const available = skills.map((s) => s.name).sort().join(", ") || "(none)";
				return {
					content: [
						{
							type: "text",
							text: `Skill "${name}" not found. Available skills: ${available}`,
						},
					],
					details: undefined,
				};
			}

			let content: string;
			try {
				content = readSkillContent(skill);
			} catch (err) {
				return {
					content: [
						{
							type: "text",
							text: `Failed to read skill "${name}" at ${skill.filePath}: ${(err as Error).message}`,
						},
					],
					details: undefined,
				};
			}

			markSkillLoadedForSession(ctx, skill);

			// The full markdown goes in `content` so the *model* receives it.
			// The chat view is kept to a one-line status via `renderResult`
			// below — `details` carries the skill name for that render.
			return {
				content: [{ type: "text", text: `Skill directory: ${skill.baseDir}\n\n${content}` }],
				details: { name: skill.name },
			};
		},

		...skillRenderers,

		// The model gets the full SKILL.md via `content`. Keep the collapsed
		// chat view concise, but show the full content when expanded (Ctrl+O).

	});
}

export default function (pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event) => {
		event.systemPromptOptions.sections.skills = formatSkillCatalogue(event.systemPromptOptions.skills);
	});
	registerSkillTool(pi);
	registerAutoload(pi);
	registerAutoloadRenderOverrides(pi);
}
