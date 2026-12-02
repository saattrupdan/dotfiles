/** Static shell invocations only: never execute or expand the supplied script. */
import * as path from "node:path";
import { parse, type SimpleCommand, type Word, type WordPart } from "@aliou/sh";

function literalWord(parts: WordPart[]): string | undefined {
	let value = "";
	for (const part of parts) {
		if (part.type === "Literal" || part.type === "SglQuoted" || part.type === "AnsiC") value += part.value;
		else if (part.type === "DblQuoted") {
			const inner = literalWord(part.parts);
			if (inner === undefined) return undefined;
			value += inner;
		} else return undefined;
	}
	return value;
}

function addCommand(words: Word[], names: Set<string>): void {
	const first = words[0] && literalWord(words[0].parts);
	if (!first) return;
	const name = path.posix.basename(first);
	names.add(name);
	if (name === "env") {
		let index = 1;
		let options = true;
		for (; index < words.length; index++) {
			const parts = words[index].parts;
			// Assignment values can expand without changing which command env invokes.
			if (parts[0]?.type === "Literal" && /^[a-zA-Z_][a-zA-Z0-9_]*=/.test(parts[0].value)) { options = false; continue; }
			const word = literalWord(parts);
			if (word === undefined) return;
			if (/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(word)) { options = false; continue; }
			if (!options) break;
			if (word === "--") { options = false; continue; }
			if (word === "-u" || word === "--unset" || word === "-C" || word === "--chdir") { index++; continue; }
			if (word === "-i" || word === "--ignore-environment" || word === "-" ||
				word.startsWith("--unset=") || word.startsWith("--chdir=") ||
				/^-[uC].+/.test(word)) continue;
			if (word.startsWith("-")) return;
			break;
		}
		addCommand(words.slice(index), names);
	} else if (name === "command") {
		let index = 1;
		if (words[index] && literalWord(words[index].parts) === "-p") index++;
		if (words[index] && literalWord(words[index].parts) === "--") index++;
		if (words[index] && literalWord(words[index].parts)?.startsWith("-")) return;
		addCommand(words.slice(index), names);
	}
}

/** Find literal executable basenames, including nested shell substitutions. Not a security boundary. */
export function invokedCommands(source: string): Set<string> {
	const names = new Set<string>();
	try {
		const { ast } = parse(source);
		function visit(node: unknown): void {
			if (!node || typeof node !== "object") return;
			if ((node as { type?: string }).type === "SimpleCommand") {
				const command = node as SimpleCommand;
				addCommand(command.words ?? [], names);
			}
			for (const value of Object.values(node)) {
				if (Array.isArray(value)) value.forEach(visit);
				else visit(value);
			}
		}
		visit(ast);
	} catch {
		// Unsupported or invalid syntax must not prevent ordinary bash execution.
	}
	return names;
}
