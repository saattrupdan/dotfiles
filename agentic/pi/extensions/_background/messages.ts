/** Render steering completions compactly without changing their agent-visible content. */
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";

export const backgroundMessageRenderer: MessageRenderer = (message, { expanded, outputPad }, theme) => {
	const text = typeof message.content === "string" ? message.content : message.content
		.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	if (expanded) return new Text(text, outputPad, 0);
	const details = message.details as { label?: unknown; exit_code?: unknown; error?: unknown } | undefined;
	// Older saved completions predate the structured label; keep their description too.
	const label = typeof details?.label === "string" ? details.label
		: text.match(/^Background job \S+ \((.*)\) finished\. Exit code:/)?.[1] ?? "Background job";
	const description = stripVTControlCharacters(label).replace(/[\p{Cc}\s]+/gu, " ").trim() || "Background job";
	const symbol = typeof details?.exit_code !== "number" ? "⋯" : details.exit_code === 0 && !details.error ? "✓" : "✗";
	return new TruncatedText(theme.fg(symbol === "⋯" ? "warning" : "muted", symbol + " Background: " + description), outputPad, 0);
};
