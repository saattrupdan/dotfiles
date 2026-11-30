/** Trusted provenance and plain-text digest interface shared by collection and publication. */
import { Type, type Static } from "typebox";
import type { Thread } from "./google.ts";

export interface Source {
	ref: string; kind: "email" | "calendar" | "todoist" | "memory";
	title: string; text: string; url?: string; when?: string; end?: string;
	uncertain?: boolean; starred?: boolean; thread?: Thread; account?: string;
}
export interface Bundle { runId: string; created: string; date: string; timezone: string; sources: Source[]; coverage: string[] }
const Item = Type.Object({
	title: Type.String({ minLength: 1, maxLength: 180 }),
	reason: Type.String({ maxLength: 600 }),
	refs: Type.Array(Type.String(), { minItems: 1, maxItems: 12 }),
	draftRef: Type.Optional(Type.String({ description: "Known email ref only, if replying is a useful concrete next step." })),
});
export const DigestSchema = Type.Object({
	summary: Type.String({ maxLength: 600 }),
	attention: Type.Array(Item, { maxItems: 12 }),
	preparation: Type.Array(Item, { maxItems: 15 }),
	extras: Type.Array(Item, { maxItems: 80 }),
});
export type Digest = Static<typeof DigestSchema>;
export type DigestItem = Digest["attention"][number];

export function localDate(date = new Date()): string {
	return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}
export function validateDigest(bundle: Bundle, digest: Digest): void {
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
export function publicBundle(bundle: Bundle) {
	return { ...bundle, sources: bundle.sources.map(({ thread: _thread, account: _account, ...source }) => source) };
}
