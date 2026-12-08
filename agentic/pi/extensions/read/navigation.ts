import * as fs from "node:fs";
import * as path from "node:path";
import type { OutlineEntry } from "../_outliner/outliner.ts";

export function resolveReadSymbol(entries: OutlineEntry[], requested: string, markdown: boolean): { found: true; entry: OutlineEntry } | { found: false; message: string } {
	let matches = entries.filter(entry => entry.name === requested);
	const dot = requested.lastIndexOf(".");
	if (!matches.length && dot >= 0) matches = entries.filter(entry => entry.name === requested.slice(dot + 1) && entry.parent === requested.slice(0, dot));
	if (!matches.length && markdown) {
		const heading = requested.trim().replace(/^#{1,6}\s+/, "").replace(/\s+#+$/, "").trim();
		matches = entries.filter(entry => entry.kind === "heading" && entry.name === heading);
	}
	if (matches.length === 1) return { found: true, entry: matches[0] };
	const candidates = matches.length ? matches : [...entries].sort((a, b) => Number(b.name.toLowerCase().includes(requested.trim().toLowerCase())) - Number(a.name.toLowerCase().includes(requested.trim().toLowerCase())));
	const listing = candidates.slice(0, 20).map(entry => (entry.parent ? entry.parent + "." : "") + entry.name + " (line " + entry.line + ")").join("\n").slice(0, 3500);
	return { found: false, message: `Symbol "${requested}" ${matches.length ? "is ambiguous" : "not found"}. Available candidates (up to 20):\n${listing || "No indexed symbols; use bounded offset/limit."}\nRead the outline or use search before retrying.` };
}

export function missingPathMessage(file: string): string {
	let hint: string;
	try {
		const names = fs.readdirSync(path.dirname(file)).sort();
		hint = "\nExisting siblings (up to 20): " + names.slice(0, 20).join(", ").slice(0, 3000) + (names.length > 20 ? " … (truncated)" : "");
	} catch {
		hint = "\nInspect the immediate parent directory with read; it may be missing or inaccessible.";
	}
	if (/(?:^|[/\\])skills[/\\]/.test(file)) hint += "\nDiscover skills with skill({query: 'task description'}), then load skill({name: 'skill-name'}); do not guess installation paths.";
	return "File not found: " + file + hint;
}
