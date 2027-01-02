import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setKittyProtocolActive } from "@earendil-works/pi-tui";
import { CONFIG, PttEditor, cleanup, getState } from "../_voice-input/ptt.ts";
import { test } from "node:test";
import { initTheme, ExtensionInputComponent, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import registerQuestion, { askLocally } from "./index.ts";
import { LOOP_NO_QUESTIONS_ENV } from "../_loop_state/state.ts";
import { configurePrompts, respondPrompt } from "../_remote_bridge/prompts.ts";

initTheme("dark", false);

const question = {
	question: "Which actions should still need your approval? Select all that apply.\nThe agent may otherwise deploy fixes and UX improvements automatically.",
	options: [
		"Change pricing, payments, or subscription terms",
		"Change login, permissions, or personal-data collection",
		"Delete user data or make destructive database changes",
		"Send emails or other messages to real users",
		"Add paid services or increase recurring spending",
	],
	multiSelect: true,
};

test("checkbox questions render all options in a focused dialog, never the status line", async () => {
	const controller = new AbortController();
	let dialogs = 0;
	const ui = {
		onTerminalInput: () => () => {},
		setWorkingMessage: () => { assert.fail("Questions must not render in the status line"); },
		custom: async (factory: Parameters<ExtensionUIContext["custom"]>[0]) => {
			dialogs++;
			let answer: unknown;
			const view = await factory({ requestRender() {} } as never, {} as never, {} as never, (result) => { answer = result; });
			const rendered = view.render(60).join(" ").replace(/\s+/g, " ");
			for (const option of question.options) {
				assert.ok(rendered.includes(option), `Missing option: ${option}`);
			}
			view.handleInput?.(" ");
			view.handleInput?.("\x1b[B");
			view.handleInput?.(" ");
			view.handleInput?.("\r");
			view.dispose?.();
			return answer;
		},
	} as unknown as ExtensionUIContext;
	const pending = askLocally(ui, [question], controller.signal);
	try {
		assert.equal(dialogs, 1, "Checkbox prompt must use ui.custom, not the one-line working indicator");
		assert.deepEqual(await pending, { answers: [question.options.slice(0, 2).join(", ")] });
	} finally {
		controller.abort();
		await pending;
	}
});

for (const [label, keys, expected] of [
	["empty submit", ["\r"], { error: "User submitted empty answer.", answers: [] }],
	["escape", ["\x1b"], { error: "User dismissed question.", answers: [] }],
	["toggle off", [" ", " ", "\r"], { error: "User submitted empty answer.", answers: [] }],
	["other", ["\x1b[A", " ", "\r"], { answers: ["Custom restriction"] }],
] as const) {
	test(`checkbox dialog handles ${label}`, async () => {
		const ui = {
			setStatus() {},
			custom: async (factory: Parameters<ExtensionUIContext["custom"]>[0]) => {
				let answer: unknown;
				const view = await factory({ requestRender() {} } as never, { fg: (_color: string, text: string) => text } as never, { matches: () => false } as never, (result) => { answer = result; });
				if (view.wantsKeyRelease) {
					view.handleInput?.("Custom restriction");
					view.handleInput?.("\r");
				} else for (const key of keys) view.handleInput?.(key);
				view.dispose?.();
				return answer;
			},
		} as unknown as ExtensionUIContext;
		assert.deepEqual(await askLocally(ui, [question], undefined), expected);
	});
}

test("aborting an active checkbox dialog dismisses it and removes the listener", async () => {
	const controller = new AbortController();
	let dismissals = 0;
	const ui = {
		custom: async (factory: Parameters<ExtensionUIContext["custom"]>[0]) => {
			const view = await factory({} as never, {} as never, {} as never, () => { dismissals++; });
			controller.abort();
			assert.equal(dismissals, 1);
			view.dispose?.();
			return undefined;
		},
	} as unknown as ExtensionUIContext;
	assert.deepEqual(await askLocally(ui, [question], controller.signal), { error: "aborted", answers: [] });
	assert.equal(dismissals, 1);
});

test("pre-aborted questions never open a checkbox dialog", async () => {
	const ui = { custom() { assert.fail("Opened an aborted dialog"); } } as unknown as ExtensionUIContext;
	assert.deepEqual(await askLocally(ui, [question], AbortSignal.abort()), { error: "aborted", answers: [] });
});

test("repeated single-choice questions still use the native selector", async () => {
	let calls = 0;
	const ui = {
		select: async () => { calls++; return question.options[0]; },
	} as unknown as ExtensionUIContext;
	const item = { ...question, multiSelect: false };
	assert.deepEqual(await askLocally(ui, [item, item], undefined), { answers: [item.options[0], item.options[0]] });
	assert.equal(calls, 2);
});

test("unattended turns tell the model questions are unavailable before it can ask", (t) => {
	const previous = process.env[LOOP_NO_QUESTIONS_ENV];
	t.after(() => {
		if (previous === undefined) delete process.env[LOOP_NO_QUESTIONS_ENV];
		else process.env[LOOP_NO_QUESTIONS_ENV] = previous;
	});
	const handlers = new Map<string, (event: unknown) => void>();
	registerQuestion({ registerTool() {}, on: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler) } as unknown as ExtensionAPI);
	const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
	process.env[LOOP_NO_QUESTIONS_ENV] = "1";
	handlers.get("before_agent_start")?.(event);
	assert.match(Object.values(event.systemPromptOptions.sections).join(" "), /questions are disabled/i);
	delete process.env[LOOP_NO_QUESTIONS_ENV];
	handlers.get("before_agent_start")?.(event);
	assert.doesNotMatch(Object.values(event.systemPromptOptions.sections).join(" "), /questions are disabled/i);
});

test("loop-blocked questions explain how to ask again without guessing", async (t) => {
	const previous = process.env[LOOP_NO_QUESTIONS_ENV];
	process.env[LOOP_NO_QUESTIONS_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[LOOP_NO_QUESTIONS_ENV];
		else process.env[LOOP_NO_QUESTIONS_ENV] = previous;
	});
	let tool: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
	registerQuestion({ registerTool: (value) => { tool = value; }, on() {} } as ExtensionAPI);
	const result = await tool!.execute("question", { ...question, multiSelect: false }, undefined, undefined, { hasUI: false } as never);
	const guidance = result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join(" ");
	assert.match(guidance, /\/loop stop/);
	assert.doesNotMatch(guidance, /proceed with a reasonable default/i);
});

test("successful question results preserve only the full question and submitted answer for transcript rendering", async () => {
	let tool: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
	registerQuestion({ registerTool: (value) => { tool = value; }, on() {} } as ExtensionAPI);
	configurePrompts({
		publish: (prompt) => { if (prompt.state === "pending") respondPrompt(prompt.id, "My own restriction"); },
		expire: () => { assert.fail("Question expired"); },
	});
	try {
		const result = await tool!.execute("question", { ...question, multiSelect: false }, undefined, undefined, { hasUI: false } as never);
		assert.deepEqual(result.content, [{ type: "text", text: "My own restriction" }]);
		assert.deepEqual(result.details, { question: question.question, answer: "My own restriction" });
	} finally {
		configurePrompts();
	}
});

for (const mode of ["free text", "single other", "multiple other", "cancel during ASR", "silence"] as const) {
	test("hold Space answers question: " + mode, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-question-voice-"));
		const saved = { ...CONFIG };
		const recorder = path.join(dir, "recorder");
		fs.writeFileSync(recorder, "#!" + process.execPath + "\nprocess.stdout.write(Buffer.alloc(2048)); setInterval(() => {}, 1000);\n", { mode: 0o700 });
		const stream = path.join(dir, "stream.cjs");
		const transcript = mode === "silence" ? "" : "/my dictated answer";
		fs.writeFileSync(stream, "process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => console.log(JSON.stringify({type:'final', text:" + JSON.stringify(transcript) + "})), 80));");
		CONFIG.recBin = recorder;
		CONFIG.streamCmd = JSON.stringify(process.execPath) + " " + JSON.stringify(stream);
		CONFIG.transcribeCmd = "unused-fallback";
		CONFIG.holdMs = 20;
		setKittyProtocolActive(true);
		const tui = { terminal: { rows: 40 }, requestRender() {} } as ConstructorParameters<typeof PttEditor>[0];
		const theme = { fg: (_color: string, text: string) => text };
		const keys = { matches: () => false } as unknown as ConstructorParameters<typeof PttEditor>[2];
		const parent = new PttEditor(tui, { borderColor: (text: string) => text } as never, keys);
		parent.setText("Unsent draft");

		let dialogTask: Promise<void> | undefined;
		const ui = {
			setStatus() {},
			notify() {},
			select: async (_title: string, choices: string[]) => choices.at(-1),
			custom: async (factory: Parameters<ExtensionUIContext["custom"]>[0]) => {
				let resolve!: (value: unknown) => void;
				const result = new Promise((done) => { resolve = done; });
				const view = await factory(tui, theme as never, keys, resolve);
				if (!view.wantsKeyRelease) {
					view.handleInput?.("\x1b[A");
					view.handleInput?.(" ");
					view.handleInput?.("\r");
				} else {
					dialogTask = (async () => {
						// Kitty key-up establishes release-driven detection before the hold.
						view.handleInput?.("\x1b[32;1:3u");
						view.handleInput?.(" ");
						await delay(60);
						assert.equal(getState(), "recording");
						const native = new ExtensionInputComponent("What should we do?", undefined, () => {}, () => {});
						assert.deepEqual(view.render(80), native.render(80), "Keep the original question input UI");
						view.handleInput?.("\x1b[32;1:3u");
						assert.equal(getState(), "transcribing");
						if (mode === "cancel during ASR") {
							view.handleInput?.("\x1b");
							for (const key of [" ", "with", " ", "spaces"]) parent.handleInput(key);
							assert.equal(parent.getText(), "Unsent draft with spaces");
						}
						for (let i = 0; i < 200 && getState() !== "idle"; i++) await delay(10);
						assert.equal(getState(), "idle");
						if (mode === "silence") view.handleInput?.("\x1b");
					})();
					// Surface fixture failures instead of leaving a prompt hanging.
					void dialogTask.catch(() => resolve(undefined));
				}
				const answer = await result;
				view.dispose?.();
				return answer;
			},
		} as unknown as ExtensionUIContext;
		try {
			const item = { question: "What should we do?", ...(mode.includes("other") ? { options: ["A", "B"], multiSelect: mode === "multiple other" } : {}) };
			const result = await askLocally(ui, [item], undefined);
			await dialogTask;
			assert.deepEqual(result, mode === "cancel during ASR" || mode === "silence"
				? { error: "User dismissed question.", answers: [] }
				: { answers: [transcript] });
			assert.equal(parent.getText(), mode === "cancel during ASR" ? "Unsent draft with spaces" : "Unsent draft");
		} finally {
			cleanup();
			Object.assign(CONFIG, saved);
			setKittyProtocolActive(false);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}
