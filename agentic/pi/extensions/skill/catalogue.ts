import type { Skill } from "@earendil-works/pi-coding-agent";

/** Keep the profile's visible skill names while deferring descriptions and paths to discovery. */
export function formatSkillCatalogue(skills: Skill[]): string {
	const names = skills.filter((skill) => !skill.disableModelInvocation).map((skill) => skill.name).sort();
	if (names.length === 0) return "";
	return [
		"Load relevant skills before acting. Find matches with skill({query: \"task description\"}); " +
		"load full instructions with skill({name: \"skill-name\"}). Search before unfamiliar tasks. " +
		"Respect manual-only restrictions. Resolve relative paths from the loaded skill's directory.",
		`Available: ${names.join(", ")}`,
	].join("\n\n");
}

/** Search metadata only; results do not load skill bodies or change autoload state. */
export function searchSkillMetadata(skills: Skill[], query: string): Array<{
	name: string; description: string; location: string;
}> {
	const terms = words(query);
	const documents = skills.filter((skill) => !skill.disableModelInvocation).map((skill) => ({
		skill, name: words(skill.name), tokens: words(`${skill.name} ${skill.description}`),
	}));
	const frequencies = new Map([...terms].map((term) => [
		term, documents.filter((document) => document.tokens.has(term)).length,
	]));
	return documents.map((document) => ({
		skill: document.skill,
		score: [...terms].reduce((score, term) => {
			if (!document.tokens.has(term)) return score;
			const weight = Math.log(1 + documents.length / frequencies.get(term)!);
			return score + weight * (document.name.has(term) ? 4 : 1);
		}, 0),
	})).filter((match) => match.score > 0)
		.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
		.slice(0, 5)
		.map(({ skill }) => ({ name: skill.name, description: skill.description, location: skill.filePath }));
}

function words(text: string): Set<string> {
	return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}
