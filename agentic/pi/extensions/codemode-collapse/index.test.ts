import assert from "node:assert/strict";
import test from "node:test";

import { CustomMessageComponent, AssistantMessageComponent, UserMessageComponent, ExtensionRunner, SessionManager, createExtensionRuntime, initTheme, ToolExecutionComponent, type ExtensionAPI, type ToolLoadout, type ToolRendererResolver, DefaultResourceLoader, SettingsManager, ModelRuntime, createAgentSession } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, getCapabilities, setCapabilities } from "@earendil-works/pi-tui";
import { installCompactToolSpacing } from "./layout.ts";
import { backgroundMessageRenderer } from "../_background/messages.ts";
import { Value } from "typebox/value";
import { Type } from "typebox";
import { toolPresentation } from "../_tool-display/presentation.ts";
import { toolRenderers } from "../_tool-display/catalog.ts";
import { stripVTControlCharacters } from "node:util";

import codemodeCollapse from "./index.ts";
import registerRead from "../read/index.ts";
import { LOOP_NO_QUESTIONS_ENV } from "../_loop_state/state.ts";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAssistantMessageEventStream, type Model, type AssistantMessage } from "@earendil-works/pi-ai";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
const theme = {
	fg: (_color: string, value: string) => value,
	bold: (value: string) => value,
};

function lines(component: { render(width: number): string[] }): string[] {
	return component.render(200).map((line) => line.trimEnd());
}

function registration(tools: Tool[] = []) {
	let tool: Tool | undefined;
	let resolve: ToolRendererResolver | undefined;
	const handlers = new Map<string, (event: unknown) => unknown>();
	codemodeCollapse({
		on: (name: string, handler: (event: unknown) => unknown) => { handlers.set(name, handler); },
		registerTool: (value: Tool) => { tool = value; },
		registerToolRenderer: (value: ToolRendererResolver) => { resolve = value; },
		getSettings: () => ({ codemode: { mode: "only", inlineBudget: 0 } }),
		getAllTools: () => tools.map(tool => ({ ...tool, exposure: "direct", namespace: tool.name.startsWith("mcp__") ? { name: "fixture_server" } : undefined })),
		getActiveTools: () => ["codemode", ...tools.map(tool => tool.name)],
		getPendingNamespaces: () => [],
	} as unknown as ExtensionAPI);
	return { tool, resolve: resolve!, handlers };
}

function renderer() {
	const { resolve } = registration();
	const original = {
		renderCall: () => new Text("full script", 0, 0),
		renderResult: () => new Text("full result", 0, 0),
	};
	assert.equal(resolve("bash", () => original), original);
	const compact = resolve("codemode", () => original);
	assert.ok(compact?.renderCall);
	assert.ok(compact.renderResult);
	return compact;
}

test("a compact tool row updates from running to completion without a card or output", () => {
	initTheme("dark");
	const row = new ToolExecutionComponent("codemode", "compact", { description: "Read files", code: "secret script" },
		{ showImages: false, outputPad: 0 }, toolRenderers("codemode"), { requestRender() {} } as never, "/tmp");
	const visible = () => row.render(80).map((line) => stripVTControlCharacters(line).trimEnd()).filter(Boolean);
	assert.deepEqual(visible(), ["⋯ Read files"]);
	row.markExecutionStarted();
	assert.deepEqual(visible(), ["⋯ Read files"]);
	row.updateResult({ content: [{ type: "text", text: "secret output" }], isError: false });
	assert.deepEqual(visible(), ["✓ Read files"]);
	row.updateResult({ content: [{ type: "text", text: "private failure" }], isError: true });
	assert.deepEqual(visible(), ["✗ Read files"]);
	// eslint-disable-next-line no-control-regex -- ANSI background escapes must be absent.
	assert.doesNotMatch(row.render(80).join(""), /\x1b\[(?:4[0-7]|10[0-7]|48;)/);
	row.setExpanded(true);
	assert.match(visible().join("\n"), /secret script/);
	assert.match(visible().join("\n"), /private failure/);
	row.setExpanded(false);
	assert.deepEqual(visible(), ["✗ Read files"]);
});

test("codemode requires a brief single-line description alongside code", () => {
	const { tool } = registration();
	assert.ok(tool);
	for (const description of ["Inspecting rendering", "Checking the API validation now", "Check newer pnpm inside and outside clone"]) {
		assert.ok(Value.Check(tool.parameters, { description, code: "text(42);" }));
	}
	for (const description of [undefined, "", " ", "Checking\nrendering", "Checking\trendering", "Checking\x1brendering"]) {
		assert.equal(Value.Check(tool.parameters, { description, code: "text(42);" }), false);
	}
	assert.equal(Value.Check(tool.parameters, { description: "Inspecting rendering" }), false);
});

test("Codemode hides loop-blocked questions from its catalogue and sandbox", async (t) => {
	const previous = process.env[LOOP_NO_QUESTIONS_ENV];
	t.after(() => {
		if (previous === undefined) delete process.env[LOOP_NO_QUESTIONS_ENV];
		else process.env[LOOP_NO_QUESTIONS_ENV] = previous;
	});
	const ctx = questionContext("loop-question", "Keep");
	const { tool, handlers } = registration(ctx.tools);
	const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
	const inspect = async () => {
		handlers.get("before_agent_start")!(event);
		const result = await tool!.execute("loop-question", {
			description: "Check question availability",
			code: 'return Object.keys(tools).includes("question") ? await tools.question({ question: "Proceed?" }) : "Unavailable";',
		}, undefined, undefined, ctx as never);
		assert.notEqual(result.isError, true, JSON.stringify(result.content));
		return result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join(" ");
	};
	process.env[LOOP_NO_QUESTIONS_ENV] = "1";
	assert.match(await inspect(), /Unavailable/);
	assert.doesNotMatch(event.systemPromptOptions.sections.codemode ?? "", /\bquestion\b/);
	delete process.env[LOOP_NO_QUESTIONS_ENV];
	assert.match(await inspect(), /Keep/);
	assert.match(event.systemPromptOptions.sections.codemode, /\bquestion\b/);
});

test("codemode keeps native discovery guidance and executes scripts with options", async () => {
	const { tool } = registration();
	assert.ok(tool?.prepareLoadout);
	const changes = tool.prepareLoadout({
		declared: [], callable: [], registered: [],
		getExposure: () => "direct",
		getNamespace: () => undefined,
		getPromptGuidelines: () => [],
	});
	const description = changes?.descriptions?.codemode ?? "";
	assert.match(description, /description.*1–5 words/);
	assert.match(description, /api\(/);
	assert.doesNotMatch(description, /input is (?:raw JavaScript|the raw body)/);
	const result = await tool.execute("described-script", {
		description: "Checking script execution",
		code: '// @options: {"max_output_tokens": 200, "timeout_ms": 5000}\ntext("answer");\nreturn 42;',
	}, undefined, undefined, undefined as never);
	assert.notEqual(result.isError, true, JSON.stringify(result));
	const output = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
	assert.match(output, /answer/);
	assert.match(output, /42/);
	const discovery = await tool.execute("discover-script", {
		description: "Checking tool discovery",
		code: 'return await api("question");',
	}, undefined, undefined, questionContext("discover-script", "Keep") as never);
	assert.notEqual(discovery.isError, true, JSON.stringify(discovery));
	assert.match(JSON.stringify(discovery.content), /question/);
});

test("codemode shows its description while hiding code and output until expanded", () => {
	const compact = renderer();
	const args = { description: "Inspecting rendering", code: "secret script" };
	const result = { content: [{ type: "text" as const, text: "secret output" }] };
	const context = { expanded: false, isError: false };
	assert.deepEqual(lines(compact.renderCall!(args, theme, context as never)), ["✓ Inspecting rendering"]);
	assert.deepEqual(lines(compact.renderResult!(result, { expanded: false, isPartial: false }, theme, context as never)), []);
	assert.deepEqual(lines(compact.renderCall!(args, theme, { ...context, expanded: true } as never)), ["Inspecting rendering", "full script"]);
	assert.deepEqual(lines(compact.renderResult!(result, { expanded: true, isPartial: false }, theme, context as never)), ["full result"]);
});

test("expanded codemode falls back to submitted arguments when no upstream renderer exists", () => {
	const { resolve } = registration();
	const compact = resolve("codemode", () => undefined)!;
	const code = "const answer = 42;\ntext(answer);";
	assert.deepEqual(lines(compact.renderCall!({ code }, theme, { expanded: true } as never)),
		["codemode", "code: const answer = 42;", "text(answer);"]);
	const result = { content: [{ type: "text" as const, text: "complete\noutput" }] };
	assert.deepEqual(lines(compact.renderResult!(result, { expanded: true, isPartial: false }, theme, {} as never)),
		["complete", "output"]);
});

test("codemode reports running and failure states without leaking output", () => {
	const compact = renderer();
	const args = { description: "Read files" };
	assert.deepEqual(lines(compact.renderCall!(args, theme, { expanded: false, isPartial: true } as never)), ["⋯ Read files"]);
	assert.deepEqual(lines(compact.renderCall!(args, theme, { expanded: false, isPartial: false, isError: true } as never)), ["✗ Read files"]);
});

test("history and Remote retain the description, including older calls without one", () => {
	const args = { description: "Inspecting rendering", code: "secret script" };
	const result = { content: [{ type: "text" as const, text: "secret output" }] };
	for (const outcome of [undefined, result, { ...result, isError: true }]) {
		const rendered = toolPresentation("codemode", args, outcome, "codemode-history", "/tmp");
		assert.match(rendered, /[⋯✓✗] Inspecting rendering/);
		assert.doesNotMatch(rendered, /secret script|secret output/);
	}
	assert.equal(toolPresentation("codemode", { code: "secret script" }, result, "old-call", "/tmp").trim(), "✓");
});

function completeRow(description: string, id = description) {
	initTheme("dark");
	const row = new ToolExecutionComponent("codemode", id, { description, code: 'text("full output")' },
		{ showImages: false, outputPad: 0 }, toolRenderers("codemode"), { requestRender() {} } as never, "/tmp");
	row.markExecutionStarted();
	row.updateResult({ content: [{ type: "text", text: "full output" }], isError: false });
	return row;
}

function transcriptLines(chat: Container, width = 80) {
	return chat.render(width).map((line) => stripVTControlCharacters(line).trimEnd());
}

function assistant(text: string) {
	return new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as never, true, undefined, "", 0);
}

test("adjacent tools share a group while visible messages keep their separator", () => {
	const chat = new Container();
	installCompactToolSpacing(chat);
	installCompactToolSpacing(chat);
	chat.addChild(assistant("Before"));
	const first = completeRow("Read files");
	const second = completeRow("Check changes");
	chat.addChild(first);
	assert.deepEqual(transcriptLines(chat), ["", "Before", "", "✓ Read files"]);
	const thinking = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: "Reasoning" }], stopReason: "toolUse" } as never, true, undefined, "", 0);
	chat.addChild(thinking);
	chat.addChild(second);
	chat.addChild(assistant("After"));
	assert.deepEqual(transcriptLines(chat), ["", "Before", "", "✓ Read files", "✓ Check changes", "", "After"]);
	thinking.setHideThinkingBlock(false);
	assert.deepEqual(transcriptLines(chat), ["", "Before", "", "✓ Read files", "", "Reasoning", "", "✓ Check changes", "", "After"]);
	thinking.setHideThinkingBlock(true);
	const restored = new Container();
	for (const child of [assistant("Before"), completeRow("Read files"), completeRow("Check changes"), assistant("After")]) restored.addChild(child);
	installCompactToolSpacing(restored);
	assert.deepEqual(transcriptLines(chat), transcriptLines(restored));
	assert.equal(transcriptLines(chat, 8).filter((line) => line.startsWith("✓")).length, 2);
});

test("background completions join tool rows but keep message separators", () => {
	initTheme("dark");
	const chat = new Container();
	installCompactToolSpacing(chat);
	const completion = new CustomMessageComponent({ role: "custom", customType: "background:complete", display: true,
		timestamp: Date.now(), content: "Full job output", details: { label: "Check tests", exit_code: 0 } }, backgroundMessageRenderer, undefined, 0);
	for (const row of [assistant("Before"), completeRow("Start tests"), completion, completeRow("Read results"), assistant("After")]) chat.addChild(row);
	assert.deepEqual(transcriptLines(chat), ["", "Before", "", "✓ Start tests", "✓ Background: Check tests", "✓ Read results", "", "After"]);
	completion.setExpanded(true);
	assert.deepEqual(transcriptLines(chat), ["", "Before", "", "✓ Start tests", "Full job output", "✓ Read results", "", "After"]);
	const messages = new Container();
	installCompactToolSpacing(messages);
	for (const row of [assistant("Before"), completion, assistant("After")]) messages.addChild(row);
	assert.deepEqual(transcriptLines(messages), ["", "Before", "", "Full job output", "", "After"]);
	const ordinary = new CustomMessageComponent({ role: "custom", customType: "notice", display: true, timestamp: Date.now(), content: "Notice" }, () => new Text("Notice", 0, 0));
	const separate = new Container();
	installCompactToolSpacing(separate);
	for (const row of [completeRow("Tool"), ordinary, completeRow("Next")]) separate.addChild(row);
	assert.deepEqual(transcriptLines(separate), ["", "✓ Tool", "", "Notice", "", "✓ Next"]);
});

test("clicks hit compacted tool rows after resize and expansion", () => {
	const chat = new Container();
	installCompactToolSpacing(chat);
	const first = completeRow("Read files"), second = completeRow("Check changes");
	chat.addChild(first);
	chat.addChild(second);
	assert.deepEqual(transcriptLines(chat), ["", "✓ Read files", "✓ Check changes"]);
	chat.handleMouse({ type: "click", button: "left", x: 1, y: 2, screenX: 1, screenY: 2, width: 40, height: 3, shift: false, alt: false, ctrl: false });
	assert.match(transcriptLines(chat, 40).join("\n"), /full output/);
	const labelRow = transcriptLines(chat, 40).findIndex((line) => line === "Check changes");
	assert.ok(labelRow > 0);
	chat.handleMouse({ type: "click", button: "left", x: 1, y: labelRow, screenX: 1, screenY: labelRow, width: 80, height: 40, shift: false, alt: false, ctrl: false });
	assert.deepEqual(transcriptLines(chat), ["", "✓ Read files", "✓ Check changes"]);
});

function catalogueTool(name: string, parameters: ReturnType<typeof Type.Object>) {
	return { name, label: name, description: "Verbose tool description must stay out", parameters,
		execute: async () => ({ content: [], details: undefined }) };
}

function catalogueLoadout(callable: ToolLoadout["callable"], registered = callable): ToolLoadout {
	return { declared: callable, callable, registered,
		getExposure: () => "direct",
		getNamespace: (name) => name.startsWith("mcp__") ? { name: "fixture_server" } : undefined,
		getPromptGuidelines: () => [] };
}

test("codemode leaves tool declarations in Pi's section without duplicating them in its description", () => {
	const read = catalogueTool("read-source", Type.Object({
		path: Type.String(), timeout: Type.Optional(Type.Number({ description: "Timeout in seconds.", maximum: 86400 })),
	}));
	const hidden = catalogueTool("private_only", Type.Object({ privateArgument: Type.String() }));
	const { tool, handlers } = registration([read]);
	const result = tool!.prepareLoadout!(catalogueLoadout([read], [read, hidden]));
	const description = result?.descriptions?.codemode ?? "";
	assert.match(description, /api\(/);
	assert.doesNotMatch(description, /read_source|Timeout in seconds|private_only|privateArgument|describeTool|Nested tools:/);
	assert.ok(result?.hiddenDeclarations?.includes("read-source"));
	const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
	handlers.get("before_agent_start")!(event);
	assert.match(event.systemPromptOptions.sections.codemode, /read_source/);
	assert.match(event.systemPromptOptions.sections.codemode, /Timeout in seconds/);
	assert.match(event.systemPromptOptions.sections.codemode, /@maximum 86400/);
	assert.doesNotMatch(event.systemPromptOptions.sections.codemode, /private_only|privateArgument/);
});

test("only mode hides explicitly selected codemode tools while retaining direct-only transitions", () => {
	const read = catalogueTool("read", Type.Object({ path: Type.String() }));
	const transition = catalogueTool("transition", Type.Object({}));
	const loadout: ToolLoadout = { ...catalogueLoadout([read]), declared: [read, transition],
		getExposure: name => name === "read" ? "codemode" : "model-only" };
	const { tool } = registration();
	const changes = tool!.prepareLoadout!(loadout);
	assert.ok(changes?.hiddenDeclarations?.includes("read"));
	assert.ok(!changes?.hiddenDeclarations?.includes("transition"));
});

for (const withCodemode of [true, false]) {
	test("native profile selection preserves read access and excludes unrelated codemode tools" + (withCodemode ? " with codemode" : " without codemode"), async () => {
		const root = mkdtempSync(path.join(tmpdir(), "pi-exposure-"));
		const settingsManager = SettingsManager.inMemory({ codemode: { mode: "only", inlineBudget: 0 }, cacheWarming: "off" });
		const resourceLoader = new DefaultResourceLoader({
			cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true,
			noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [registerRead, codemodeCollapse, pi => {
				pi.registerTool({ ...catalogueTool("private_only", Type.Object({})), exposure: "codemode" });
			}],
		});
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			writeFileSync(path.join(root, "sample.txt"), "Read access is preserved");
			await resourceLoader.reload();
			assert.deepEqual(resourceLoader.getExtensions().errors, []);
			const modelRuntime = await ModelRuntime.create({ authPath: path.join(root, "auth.json"), modelsPath: null, modelsStorePath: path.join(root, "models"), refreshOnCreate: false });
			const model: Model<"openai-completions"> = { id: "exposure-test", name: "Exposure test", api: "openai-completions", provider: "openai",
				baseUrl: "https://example.invalid", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 1000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
			await modelRuntime.setRuntimeApiKey("openai", "fixture-not-a-credential");
			({ session } = await createAgentSession({ cwd: root, agentDir: root, resourceLoader, settingsManager, modelRuntime, model,
				tools: withCodemode ? ["read", "codemode"] : ["read"], noTools: "builtin", sessionManager: SessionManager.inMemory(root) }));
			await session.bindExtensions({ mode: "print" });
			assert.equal(session.getAllTools().find(tool => tool.name === "read")?.exposure, "codemode");
			assert.ok(!session.getAllTools().some(tool => tool.name === "private_only"));
			let requests = 0;
			session.agent.streamFunction = (_model, context) => {
				const systemMessages = context.messages.filter(message => message.role === "system");
				assert.deepEqual(systemMessages.flatMap(message => message.toolsAdded ?? []).map(tool => tool.name), withCodemode ? ["codemode"] : ["read"]);
				if (withCodemode) {
					const prompt = systemMessages.map(message => JSON.stringify(message.sections)).join("\n");
					assert.match(prompt, /Tools scripts can call: read/);
					assert.doesNotMatch(prompt, /raw_batch|private_only/);
				}
				const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
					content: ++requests === 1 ? [{ type: "toolCall", id: "exposure-test", name: withCodemode ? "codemode" : "read",
						arguments: withCodemode ? { description: "Check deferred read", code: 'return { documentation: await api("read"), result: await tools.read({ path: "sample.txt", raw: true }) };' } : { path: "sample.txt", raw: true } }]
						: [{ type: "text", text: "Complete" }], stopReason: requests === 1 ? "toolUse" : "stop",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", reason: message.stopReason, message });
				stream.end();
				return stream;
			};
			await session.prompt("Read the sample file.");
			const result = session.messages.find(message => message.role === "toolResult" && message.toolCallId === "exposure-test");
			assert.ok(result?.role === "toolResult", JSON.stringify(session.messages));
			assert.equal(result.isError, false, JSON.stringify(result));
			const output = JSON.stringify(result.content);
			assert.match(output, /Read access is preserved/);
			if (withCodemode) assert.match(output, /raw_batch/);
		} finally {
			session?.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});
}

test("api returns full tool documentation and structured return schemas on demand", async () => {
	const bash = { ...catalogueTool("bash", Type.Object({ command: Type.String() })),
		description: "Run a shell command. Detailed shell usage guidance.",
		outputSchema: Type.Object({ output: Type.String(), exit_code: Type.Number() }) };
	const { tool } = registration([bash]);
	const result = await tool!.execute("api-documentation", {
		description: "Inspect tool documentation", code: 'return await api("bash");',
	}, undefined, undefined, { ...questionContext("api-documentation", ""), tools: [bash] } as never);
	assert.notEqual(result.isError, true, JSON.stringify(result));
	const output = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
	assert.match(output, /Detailed shell usage guidance/);
	assert.match(output, /command: string/);
	assert.match(output, /exit_code: number/);
	assert.match(output, /output: string/);
});

// Shell zones may start on the question rather than its leading blank; keep style escapes.
const withoutZones = (lines: string[]) => lines.map((line) => ["A", "B", "C"].reduce(
	(text, zone) => text.replaceAll(`\x1b]133;${zone}\x07`, ""), line));

for (const answer of ["Keep", "Keep, Replace", "My own answer\non two lines"]) {
	test(`answered codemode questions use normal conversation styles: ${answer}`, () => {
		initTheme("dark");
		const question = "Which changes should I make? " + "Full question context. ".repeat(15);
		const args = { description: "Choosing changes", code: 'text(await tools.question({ question: "preview", options: ["Keep", "Replace", "Never shown"] }));' };
		const result = { content: [{ type: "text", text: "unrelated output" }],
			details: { questionAnswers: [{ question, answer }] }, isError: false };
		const restored = JSON.parse(JSON.stringify(result));
		for (const width of [30, 80]) {
			const row = new ToolExecutionComponent("codemode", "answered", args,
				{ showImages: false, outputPad: 2 }, toolRenderers("codemode"), { requestRender() {} } as never, "/tmp");
			row.updateResult(restored);
			const chat = new Container();
			installCompactToolSpacing(chat);
			chat.addChild(completeRow("Before"));
			chat.addChild(row);
			chat.addChild(completeRow("After"));
			const expected = new Container();
			expected.addChild(completeRow("Before"));
			const header = completeRow("Choosing changes");
			header.setOutputPad(2);
			expected.addChild(header);
			expected.addChild(new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: question }] } as never, true, undefined, "", 2));
			expected.addChild(new Spacer(1));
			expected.addChild(new UserMessageComponent(answer, undefined, 2));
			expected.addChild(completeRow("After"));
			assert.deepEqual(withoutZones(chat.render(width)), withoutZones(expected.render(width)));
			row.invalidate();
			assert.deepEqual(withoutZones(chat.render(width)), withoutZones(expected.render(width)));
		}
		const replay = toolPresentation("codemode", args, restored, "answered", "/tmp");
		assert.ok(replay.includes(question.trim()));
		assert.ok(replay.includes(answer));
		assert.match(replay, /✓ Choosing changes/);
		assert.doesNotMatch(replay, /Never shown|unrelated output|codemode/);
	});
}

function questionContext(id: string, answer: string, success = true) {
	let sequence = 0;
	return {
		tools: [catalogueTool("question", Type.Object({ question: Type.String() }))],
		sessionManager: SessionManager.inMemory("/tmp"),
		modelRegistry: { getModelsOfType: () => [], getAvailableOfType: () => [] },
		executeTool: async (name: string, args: { question: string }) => ({
			toolCall: { id: `${id}/${++sequence}`, name, arguments: args },
			result: { content: [{ type: "text", text: success ? answer : "User dismissed question. Proceed with a reasonable default." }],
				details: success ? { question: args.question, answer } : undefined },
			isError: false,
		}),
	};
}

test("codemode preserves unprinted answers in partial results and history even if the script fails", async () => {
	const { tool } = registration();
	const updates: unknown[] = [];
	const question = "Full question context ".repeat(50);
	const result = await tool!.execute("question-script", {
		description: "Choosing changes",
		code: `await tools.question({ question: ${JSON.stringify(question)} }); await tools.question({ question: "Another choice?" }); throw new Error("Later failure");`,
	}, undefined, (update) => updates.push(JSON.parse(JSON.stringify(update))), questionContext("question-script", "Keep") as never);
	assert.equal(result.isError, true);
	const exchanges = [{ question, answer: "Keep" }, { question: "Another choice?", answer: "Keep" }];
	assert.deepEqual((result.details as { questionAnswers: unknown }).questionAnswers, exchanges);
	assert.ok(updates.some((update) => JSON.stringify(update).includes(JSON.stringify(exchanges))));
	assert.deepEqual((JSON.parse(JSON.stringify(result)).details).questionAnswers, exchanges);
});

test("dismissed questions are not displayed as user answers and concurrent scripts stay separate", async () => {
	const { tool } = registration();
	const run = (id: string, success = true) => tool!.execute(id, {
		description: "Choosing changes", code: 'await tools.question({ question: "Your choice?" });',
	}, undefined, undefined, questionContext(id, id, success) as never);
	const [first, second, dismissed] = await Promise.all([run("First answer"), run("Second answer"), run("Dismissed", false)]);
	assert.deepEqual((first.details as { questionAnswers: unknown }).questionAnswers, [{ question: "Your choice?", answer: "First answer" }]);
	assert.deepEqual((second.details as { questionAnswers: unknown }).questionAnswers, [{ question: "Your choice?", answer: "Second answer" }]);
	assert.equal((dismissed.details as { questionAnswers?: unknown }).questionAnswers, undefined);
});

test("background Bash inherits the codemode task name unless explicitly named", async () => {
	const { tool } = registration();
	const bash = catalogueTool("bash", Type.Object({ command: Type.String(), background: Type.Optional(Type.Boolean()), description: Type.Optional(Type.String()) }));
	const context = {
		...questionContext("background", ""), tools: [bash],
		executeTool: async (name: string, args: object) => ({ toolCall: { id: "background", name, arguments: args },
			result: { content: [{ type: "text", text: JSON.stringify(args) }], details: undefined }, isError: false }),
	};
	for (const [extra, expected] of [[", background: true", "Run project checks"], [', background: true, description: "Check lint"', "Check lint"], ["", undefined]] as const) {
		const result = await tool!.execute("background", { description: "Run project checks", code: 'text(await tools.bash({ command: "printf done"' + extra + ' }));' }, undefined, undefined, context as never);
		assert.notEqual(result.isError, true, JSON.stringify(result));
		const content = JSON.stringify(result.content);
		if (expected) assert.ok(content.includes(expected), content);
		else assert.ok(!content.includes("Run project checks"), content);
	}
});

test("codemode runs with Pi's native non-enumerable tool context", async () => {
	const { tool } = registration();
	const runner = new ExtensionRunner([], createExtensionRuntime(), "/tmp",
		SessionManager.inMemory("/tmp"), {} as never);
	const result = await tool!.execute("native-context", {
		description: "Checking native context", code: 'text("Native context works");',
	}, undefined, undefined, runner.createToolContext("native-context", undefined));
	assert.notEqual(result.isError, true, JSON.stringify(result));
	assert.match(JSON.stringify(result.content), /Native context works/);
});

test("mixed question scripts keep image attachments behind expansion without clipping the exchange", () => {
	initTheme("dark");
	const capabilities = getCapabilities();
	setCapabilities({ ...capabilities, images: "iterm2" });
	const row = new ToolExecutionComponent("codemode", "question-image",
		{ description: "Choosing an image", code: "image(...)" },
		{ showImages: true, outputPad: 0 }, toolRenderers("codemode"), { requestRender() {} } as never, "/tmp");
	try {
		row.updateResult({ content: [{ type: "image", mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=" }],
			details: { questionAnswers: [{ question: "Which image?", answer: "The second one" }] }, isError: false });
		const chat = new Container();
		chat.addChild(row);
		installCompactToolSpacing(chat);
		assert.doesNotMatch(chat.render(80).join(""), /1337;File/);
		assert.match(transcriptLines(chat).join("\n"), /Which image\?[\s\S]*The second one/);
		row.setExpanded(true);
		assert.match(chat.render(80).join(""), /1337;File/);
	} finally {
		row.setExpanded(false);
		setCapabilities(capabilities);
	}
});


test("native codemode errors keep their cause and explain safe recovery without replay", async () => {
	const { tool } = registration();
	for (const code of ["const broken = ;", 'await tools.question({question:"Choice?"}); JSON.parse("{");']) {
		const result = await tool!.execute("recovery", { description: "Check safe recovery", code }, undefined, undefined, questionContext("recovery", "Keep") as never);
		assert.equal(result.isError, true);
		assert.match(JSON.stringify(result.content), /SyntaxError/);
		assert.match(JSON.stringify(result.content), /Prefer native/);
		assert.match(JSON.stringify(result.content), /Do not replay completed/);
	}
});
