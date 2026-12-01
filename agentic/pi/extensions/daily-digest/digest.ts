/** Trusted provenance and plain-text digest interface shared by collection and publication. */
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { Thread } from "./google.ts";

export interface Source {
	ref: string; kind: "email" | "calendar" | "todoist" | "memory";
	title: string; text: string; url?: string; when?: string; end?: string;
	key?: string; since?: string;
	uncertain?: boolean; starred?: boolean; thread?: Thread; account?: string;
}
export interface Bundle { runId: string; created: string; date: string; timezone: string; sources: Source[]; coverage: string[] }
const Item = Type.Object({
	title: Type.String({ minLength: 1, maxLength: 180 }),
	reason: Type.String({ maxLength: 600 }),
	refs: Type.Array(Type.String(), { minItems: 1, maxItems: 12 }),
	todoistTask: Type.Optional(Type.String({ minLength: 1, maxLength: 180, description: "Concise missing action to create due today. Only on attention cards, supported by email/calendar facts. Omit for existing Todoist tasks, uncertain memories, informational items or future-only preparation." })),
	draftRef: Type.Optional(Type.String({ description: "Known email ref only, if replying is a useful concrete next step." })),
});
export const DigestSchema = Type.Object({
	summary: Type.String({ maxLength: 1000, description: "Spoken item paragraphs, separated by a BLANK LINE: one semantic item per paragraph, up to 7; multiple sentences within an item stay together. NO greeting or date: the application adds them accurately. Aim for 60–90 words INCLUDING that added greeting. Relaxed, self-contained context and next action for each task/email, usually 3–5 items, fewer when quiet. No assumed dashboard knowledge, headings or vague labels. One-second pauses are inserted between paragraphs." }),
	attention: Type.Array(Item, { maxItems: 12 }),
	preparation: Type.Array(Item, { maxItems: 15 }),
	extras: Type.Array(Item, { maxItems: 80 }),
});
export type Digest = Static<typeof DigestSchema>;
export type DigestItem = Digest["attention"][number];

export function localDate(date = new Date(), timezone?: string): string {
	if (timezone) return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
	return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}
export function digestDateLabel(bundle: Pick<Bundle, "date">): string {
	return new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeZone: "UTC" }).format(new Date(bundle.date + "T12:00:00Z"));
}
export function spokenBrief(bundle: Bundle, digest: Digest): string {
	return "Good morning. Here’s your briefing for " + digestDateLabel(bundle) + ".\n\n" + digest.summary.trim();
}
export function validateDigest(bundle: Bundle, digest: Digest): void {
	if (!Value.Check(DigestSchema, digest)) throw new Error("Invalid digest");
	const paragraphs = digest.summary.split(/\n\s*\n/u).filter(part => part.trim());
	if (!paragraphs.length || paragraphs.length > 7) throw new Error("Provide one spoken paragraph per item, up to seven");
	if ([...digest.preparation, ...digest.extras].some(item => item.todoistTask)) throw new Error("Only today's attention items can create Todoist tasks");
	const known = new Map(bundle.sources.map((s) => [s.ref, s]));
	const used = new Set<string>();
	for (const item of [...digest.attention, ...digest.preparation, ...digest.extras]) {
		if (item.refs.some((ref) => !known.has(ref))) throw new Error("Digest contains an unknown source reference");
		const key = [...new Set(item.refs)].sort().join("|");
		if (used.has(key)) throw new Error("Merge duplicate follow-ups before publishing");
		used.add(key);
		if (item.draftRef && (!item.refs.includes(item.draftRef) || known.get(item.draftRef)?.kind !== "email" || !known.get(item.draftRef)?.thread)) throw new Error("Draft target must be an email source cited on the card");
	}
}
export type SourceHealth = Record<Source["kind"], "ready" | "partial" | "unavailable">;
export function sourceHealth(bundle: Bundle): SourceHealth {
	const health: SourceHealth = { email: "ready", calendar: "ready", todoist: "ready", memory: "ready" };
	for (const [kind, prefix] of [["email", "Gmail|Recent Gmail|Starred Gmail"], ["calendar", "Calendar"], ["todoist", "Todoist"], ["memory", "Memory"]] as const) {
		const issues = bundle.coverage.filter((line) => new RegExp("^(?:" + prefix + ")").test(line) && /unavailable|incomplete|limit reached|more tasks exist|no readable/i.test(line));
		if (issues.length) health[kind] = bundle.sources.some((source) => source.kind === kind) || !issues.some((line) => /unavailable/i.test(line)) ? "partial" : "unavailable";
	}
	return health;
}
const HealthSchema = Type.Object({ email: Type.String(), calendar: Type.String(), todoist: Type.String(), memory: Type.String() });
export const CollectionPageSchema = Type.Object({
	runId: Type.String(), created: Type.String(), date: Type.String(), timezone: Type.String(),
	cursor: Type.Integer(), nextCursor: Type.Union([Type.Integer(), Type.Null()]), totalSources: Type.Integer(),
	sourceHealth: HealthSchema,
	sources: Type.Array(Type.Object({
		ref: Type.String(), kind: Type.String(), title: Type.String(), text: Type.String(), part: Type.Integer(), parts: Type.Integer(),
		url: Type.Optional(Type.String()), when: Type.Optional(Type.String()), end: Type.Optional(Type.String()),
		uncertain: Type.Optional(Type.Boolean()), starred: Type.Optional(Type.Boolean()),
	})),
});
export type CollectionPage = Static<typeof CollectionPageSchema>;

/** Lossless bounded pages, including long memories. Repeated refs are text continuations. */
export function publicBundle(bundle: Bundle, cursor = 0): CollectionPage {
	const fragments = bundle.sources.flatMap(({ thread: _thread, account: _account, key: _key, since: _since, ...source }) => {
		const parts = source.text.match(/[\s\S]{1,2500}/gu) ?? [""];
		return parts.map((text, index) => ({ ...source, text, part: index + 1, parts: parts.length }));
	});
	if (!Number.isSafeInteger(cursor) || cursor < 0 || (cursor > 0 && cursor >= fragments.length)) throw new Error("Invalid collection cursor");
	const page: CollectionPage = { runId: bundle.runId, created: bundle.created, date: bundle.date, timezone: bundle.timezone, cursor, nextCursor: null, totalSources: bundle.sources.length, sourceHealth: sourceHealth(bundle), sources: [] };
	let index = cursor;
	while (index < fragments.length) {
		page.sources.push(fragments[index]);
		if (Buffer.byteLength(JSON.stringify(page)) > 20_000) {
			page.sources.pop();
			if (!page.sources.length) throw new Error("Source metadata exceeds the digest page limit");
			break;
		}
		index++;
	}
	page.nextCursor = index < fragments.length ? index : null;
	return page;
}
