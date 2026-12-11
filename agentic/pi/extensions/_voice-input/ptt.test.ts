import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setKittyProtocolActive } from "@earendil-works/pi-tui";

import { applyStreamEventToText, cleanup, CONFIG, getState, needsStreamFallback, PttEditor, setLiveCtx } from "./ptt.ts";

test("voice editor keeps Pi's default top-border activity indicator and normal typing", () => {
	const tui = { terminal: { rows: 40 }, requestRender() {} } as ConstructorParameters<typeof PttEditor>[0];
	const theme = { borderColor: (text: string) => text } as ConstructorParameters<typeof PttEditor>[1];
	const keys = { matches: () => false } as unknown as ConstructorParameters<typeof PttEditor>[2];
	const editor = new PttEditor(tui, theme, keys);
	editor.setWorkingStatusIndicator({
		renderInBorder: () => "Thinking...",
		renderSpinnerInBorder: () => "*",
	} as Parameters<PttEditor["setWorkingStatusIndicator"]>[0]);
	editor.handleInput("x");
	assert.equal(editor.getText(), "x");
	assert.match(editor.render(80)[0], /Thinking\.\.\./);
	assert.equal(editor.embedWorkingStatus, true);
	assert.equal(editor.wantsKeyRelease, true, "push-to-talk key handling stays enabled");
});

for (const releases of [false, true]) {
	test(releases
		? "a gap in held Space repeats waits for key release before transcribing and sending"
		: "a terminal without releases still ends dictation when Space repeats stop", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-voice-hold-"));
		const saved = { ...CONFIG };
		const recorder = path.join(dir, "recorder");
		fs.writeFileSync(recorder, "#!" + process.execPath + "\nprocess.stdout.write(Buffer.alloc(2048)); setInterval(() => {}, 1000);\n", { mode: 0o700 });
		const stream = path.join(dir, "stream.cjs");
		fs.writeFileSync(stream, "process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({type:'final', text:'Keep recording my whole message'})));");
		CONFIG.recBin = recorder;
		CONFIG.streamCmd = JSON.stringify(process.execPath) + " " + JSON.stringify(stream);
		CONFIG.transcribeCmd = "unused-fallback";
		CONFIG.holdMs = 20;
		setKittyProtocolActive(true);
		const sent: string[] = [];
		setLiveCtx({ sendUserMessage: (text: string) => { sent.push(text); } } as never, {
			hasUI: true,
			ui: { setStatus() {}, notify() {} } as never,
		});
		const editor = new PttEditor(
			{ terminal: { rows: 40 }, requestRender() {} } as never,
			{ borderColor: (text: string) => text } as never,
			{ matches: () => false } as never,
		);
		try {
			if (releases) editor.handleInput("\x1b[32;1:3u");
			editor.handleInput(" ");
			await delay(releases ? 60 : 300);
			editor.handleInput(releases ? "\x1b[32;1:2u" : " ");
			if (!releases) {
				await delay(60);
				editor.handleInput(" ");
			}
			assert.equal(getState(), "recording");
			await delay(900);
			if (releases) {
				assert.equal(getState(), "recording", "missing repeats must not be mistaken for key-up");
				assert.deepEqual(sent, []);
				editor.handleInput("\x1b[32;1:3u");
				assert.equal(getState(), "transcribing");
			} else {
				assert.notEqual(getState(), "recording");
			}
			for (let i = 0; i < 200 && sent.length === 0; i++) await delay(10);
			assert.deepEqual(sent, ["Keep recording my whole message"]);
			assert.equal(getState(), "idle");
		} finally {
			for (let i = 0; i < 200 && getState() === "transcribing"; i++) await delay(10);
			await delay(550);
			cleanup();
			Object.assign(CONFIG, saved);
			setKittyProtocolActive(false);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

test("an empty but successfully received final does not trigger batch fallback", () => {
	assert.equal(needsStreamFallback({ finalReceived: true, failed: false }), false);
});

test("a missing or failed stream final triggers batch fallback", () => {
	assert.equal(needsStreamFallback({ finalReceived: false, failed: false }), true);
	assert.equal(needsStreamFallback({ finalReceived: true, failed: true }), true);
});

test("an authoritative empty final removes a stale inline partial", () => {
	const session = {
		pcmChunks: [],
		stdoutBuffer: "",
		partialText: "",
		finalText: "",
		finalReceived: false,
		failed: false,
		failureReason: "",
		prefixText: "",
		partialStart: 0,
		partialLen: 0,
	};
	const partial = applyStreamEventToText(session, { type: "partial", text: "stale words" }, "");
	assert.equal(partial?.text, " stale words");

	const final = applyStreamEventToText(session, { type: "final", text: "" }, partial?.text ?? "");
	assert.equal(final?.text, "");
	assert.equal(session.finalReceived, true);
	assert.equal(session.partialLen, 0);
});
