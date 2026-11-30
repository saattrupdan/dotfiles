import type { Component, TUI } from "@earendil-works/pi-tui";

/** Keep regular-mode input below the transcript's existing working area. */
export function installPromptAnchor(tui: TUI): () => void {
	let minimumHeight = 0;
	let previousWidth = 0;
	let previousRows = 0;
	const padding: Component = {
		invalidate() {},
		render(width) {
			if (tui.mode !== "regular") return [];
			const rows = tui.terminal.rows;
			const contentHeight = tui.children
				.filter((child) => child !== padding)
				.reduce((height, child) => height + child.render(width).length, 0);
			if (width !== previousWidth || rows !== previousRows) minimumHeight = 0;
			previousWidth = width;
			previousRows = rows;
			// The main-screen renderer retains its viewport after a collapse. Keep
			// that working area filled, with freed rows above—not below—the chat.
			minimumHeight = Math.max(minimumHeight, contentHeight, rows);
			return Array<string>(minimumHeight - contentHeight).fill("");
		},
	};
	tui.children.unshift(padding);
	return () => tui.removeChild(padding);
}
