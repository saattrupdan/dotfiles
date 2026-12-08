import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerTotp from "./index.ts";

interface Params { name?: string; list?: boolean; refresh_secret?: boolean; screenshots?: string[] }
const success = { code: 0, stdout: "", stderr: "", killed: false };
const result = (value: object) => ({ ...success, stdout: JSON.stringify(value) });

function setup(exec: ExtensionAPI["exec"], overrides = { platform: "darwin", remote: false }) {
	let tool!: Parameters<ExtensionAPI["registerTool"]>[0];
	let shutdown!: () => void;
	registerTotp({ registerTool: value => { tool = value; }, on: (_name: string, handler: () => void) => { shutdown = handler; }, exec } as unknown as ExtensionAPI, overrides);
	assert.equal(tool.name, "generate_totp");
	const ctx = { cwd: "/tmp", hasUI: true } as ExtensionContext;
	return { shutdown: () => shutdown(), run: (params: Params, signal?: AbortSignal, context = ctx) => tool.execute("totp", params, signal, undefined, context), ctx };
}

function text(value: Awaited<ReturnType<ReturnType<typeof setup>["run"]>>): string {
	return value.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}

test("lists only saved key names, never helper metadata or secrets", async () => {
	const state = setup(async (_command, args) => {
		assert.ok(args.includes("--list"));
		return result({ status: "listed", names: ["email", "work"], secret: "NEVER-RETURN-THIS" });
	});
	const output = await state.run({ list: true });
	assert.notEqual(output.isError, true);
	assert.equal(text(output), "email\nwork");
	assert.doesNotMatch(JSON.stringify(output), /NEVER-RETURN/);
});

test("generates a code by name with remaining validity and treats names as data", async () => {
	const state = setup(async (command, args) => {
		assert.equal(command, "uv");
		assert.deepEqual(args.slice(-2), ["--", "-work"]);
		return result({ status: "generated", name: "-work", code: "123456", valid_for: 28 });
	});
	assert.equal(text(await state.run({ name: "-work" })), "123456 (valid for about 28s)");
});

test("refresh passes only local paths and names to the private helper", async () => {
	const state = setup(async (_command, args) => {
		assert.deepEqual(args.slice(4), ["--refresh-secret", "--screenshot", path.join(homedir(), "qr.png"), "--screenshot", "/tmp/second.png", "--", "email"]);
		return result({ status: "saved", names: ["email"] });
	});
	assert.match(text(await state.run({ name: "email", refresh_secret: true, screenshots: ["~/qr.png", "second.png"] })), /Saved TOTP keys: email/);
});

test("unnamed refresh opens local selection and cancellation is not a save", async () => {
	const state = setup(async (_command, args) => {
		assert.deepEqual(args.slice(4), ["--refresh-secret"]);
		return result({ status: "cancelled", names: [] });
	});
	assert.match(text(await state.run({ refresh_secret: true })), /cancelled.*Nothing saved/);
});

test("invalid combinations fail before invoking the helper", async () => {
	const state = setup(async () => assert.fail("Must not execute"));
	for (const params of [{}, { list: true, name: "work" }, { list: true, refresh_secret: true }, { screenshots: ["qr.png"] }, { name: "work;echo" }, { refresh_secret: true, screenshots: [" "] }])
		assert.equal((await state.run(params)).isError, true);
});

test("nonlocal and headless imports fail without opening dialogues", async () => {
	for (const overrides of [{ platform: "linux", remote: false }, { platform: "darwin", remote: true }]) {
		const state = setup(async () => assert.fail("Must not execute"), overrides);
		assert.equal((await state.run({ refresh_secret: true })).isError, true);
	}
	const state = setup(async () => assert.fail("Must not execute"));
	assert.equal((await state.run({ refresh_secret: true }, undefined, { ...state.ctx, hasUI: false })).isError, true);
});

test("raw errors, invalid outputs and failed processes never expose diagnostics", async () => {
	const secret = "otpauth://totp/private?secret=PRIVATESECRET";
	const failures: ExtensionAPI["exec"][] = [
		async () => ({ ...success, code: 1, stdout: secret, stderr: secret }),
		async () => { throw new Error(secret); },
		async () => ({ ...success, stdout: secret }),
		async () => result({ status: "generated", name: "work", code: secret, valid_for: 10 }),
		async () => result({ status: "generated", name: "other", code: "123456", valid_for: 10 }),
		async () => result({ status: "generated", name: "work", code: "123456", valid_for: 0 }),
	];
	for (const exec of failures) {
		const output = await setup(exec).run({ name: "work" });
		assert.equal(output.isError, true);
		assert.doesNotMatch(JSON.stringify(output), /PRIVATESECRET|otpauth:\/\//);
	}
});

test("pre-cancellation and shutdown prevent new work", async () => {
	const state = setup(async () => assert.fail("Must not execute"));
	assert.equal((await state.run({ name: "work" }, AbortSignal.abort())).isError, true);
	state.shutdown();
	assert.equal((await state.run({ list: true })).isError, true);
});

test("cancellation reaches the helper and rejects its late result", async () => {
	const controller = new AbortController();
	const state = setup(async (_command, _args, options) => {
		controller.abort();
		assert.equal(options?.signal?.aborted, true);
		return result({ status: "generated", name: "work", code: "123456", valid_for: 28 });
	});
	assert.equal((await state.run({ name: "work" }, controller.signal)).isError, true);
});
