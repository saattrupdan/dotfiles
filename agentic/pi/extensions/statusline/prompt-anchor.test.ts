import assert from "node:assert/strict";
import test from "node:test";
import { ProcessTerminal, Text, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import { installPromptAnchor } from "./prompt-anchor.ts";

class ResizableTerminal extends ProcessTerminal {
	height = 24;
	width = 80;
	get rows() { return this.height; }
	get columns() { return this.width; }
}

test("regular-mode prompt stays at the bottom when a tall transcript collapses", () => {
	const terminal = new ResizableTerminal();
	const tui = new TuiMainScreen(terminal);
	const transcript = new Text("A short conversation", 0, 0);
	tui.addChild(transcript);
	tui.addChild(new Text("PROMPT", 0, 0));
	tui.addChild(new Text("FOOTER", 0, 0));
	const remove = installPromptAnchor(tui);

	const short = tui.render(80).map((line) => line.trimEnd());
	assert.equal(short.length, 24);
	assert.equal(short[22], "PROMPT");

	const history = Array.from({ length: 60 }, (_, index) => `History ${index}`);
	const activity = Array.from({ length: 14 }, (_, index) => `Live activity ${index}`);
	transcript.setText([...history, ...activity].join("\n"));
	const live = tui.render(80).map((line) => line.trimEnd());
	transcript.setText([...history, "Subagent complete"].join("\n"));
	const complete = tui.render(80).map((line) => line.trimEnd());
	assert.equal(complete.length, live.length);
	assert.deepEqual(complete.filter(Boolean), [...history, "Subagent complete", "PROMPT", "FOOTER"]);
	assert.equal(complete[complete.length - 2], "PROMPT");

	transcript.setText("Earlier conversation\nSubagent complete");
	terminal.height = 12;
	terminal.width = 40;
	const resized = tui.render(40).map((line) => line.trimEnd());
	assert.equal(resized.length, 12);
	assert.equal(resized[10], "PROMPT");

	remove();
	assert.deepEqual(tui.render(40).map((line) => line.trimEnd()), ["Earlier conversation", "Subagent complete", "PROMPT", "FOOTER"]);
});

test("prompt anchoring leaves fullscreen layout unchanged", () => {
	const tui = new TuiAltScreen(new ResizableTerminal());
	tui.addChild(new Text("Conversation", 0, 0));
	tui.addChild(new Text("PROMPT", 0, 0));
	const before = tui.render(80);
	const remove = installPromptAnchor(tui);
	assert.deepEqual(tui.render(80), before);
	remove();
});
