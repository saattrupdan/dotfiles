import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import extension from "./index.ts";

test("native Pi records submission through real provider streaming without recording contents or headers", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-latency-"));
	const previous = process.env.PI_REMOTE_DATA_DIR;
	process.env.PI_REMOTE_DATA_DIR = root;
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	const server = createServer((request, response) => {
		request.resume();
		response.writeHead(200, { "content-type": "text/event-stream", "x-private": "PRIVATE_HEADER" });
		const item = { id: "message-fixture", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "PRIVATE_REPLY", annotations: [] }] };
		const chunk = (type: string, data: object) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n";
		response.end([
			chunk("response.created", { response: { id: "response-fixture", status: "in_progress", output: [] } }),
			chunk("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }),
			chunk("response.content_part.added", { item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }),
			chunk("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: "PRIVATE_REPLY" }),
			chunk("response.output_item.done", { output_index: 0, item }),
			chunk("response.completed", { response: { id: "response-fixture", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }),
		].join(""));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const address = server.address(); assert.ok(address && typeof address !== "string");
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false } });
		const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noExtensions: true,
			noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [extension] });
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getExtensions().errors, []);
		const modelRuntime = await ModelRuntime.create({ authPath: path.join(root, "fixture-auth.json"), modelsPath: null, modelsStorePath: path.join(root, "models"), refreshOnCreate: false });
		await modelRuntime.setRuntimeApiKey("openai", "fixture-not-a-credential");
		const model: Model<"openai-responses"> = { id: "latency-fixture", name: "Latency fixture", api: "openai-responses", provider: "openai",
			baseUrl: "http://127.0.0.1:" + address.port + "/v1", input: ["text"], reasoning: false, contextWindow: 256_000, maxTokens: 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
		({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime, resourceLoader, settingsManager,
			noTools: "builtin", sessionManager: SessionManager.create(root, path.join(root, "sessions")) }));
		await session.bindExtensions({ mode: "print" });
		await session.prompt("PRIVATE_PROMPT", { source: "interactive" });
		assert.ok(JSON.stringify(session.messages).includes("PRIVATE_REPLY"), JSON.stringify(session.messages));
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		const text = fs.readdirSync(path.join(root, "latency")).map(name => fs.readFileSync(path.join(root, "latency", name), "utf8")).join("");
		assert.ok(!text.includes("PRIVATE"));
		assert.ok(!text.includes(root));
		const stages = text.trim().split("\n").map(line => JSON.parse(line).stage);
		for (const stage of ["submit_observed", "preflight_reached", "agent_started", "request_prepared", "first_stream_delta"]) assert.ok(stages.includes(stage), stage + ": " + stages.join(", "));
	} finally {
		await session?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session?.dispose();
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
		if (previous === undefined) delete process.env.PI_REMOTE_DATA_DIR; else process.env.PI_REMOTE_DATA_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true });
	}
});
