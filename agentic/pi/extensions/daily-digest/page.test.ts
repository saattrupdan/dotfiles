import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { Builder, By, until, type WebDriver } from "selenium-webdriver";
import { Options, ServiceBuilder } from "selenium-webdriver/firefox.js";
import { localDate, type Bundle, type Digest } from "./digest.ts";
import { startDigestServer } from "./server.ts";
import { synthesizeBriefing } from "./speech.ts";

const geckodriver = spawnSync("which", ["geckodriver"], { encoding: "utf8" }).stdout?.trim() || fs.globSync(path.join(os.homedir(), ".cache/selenium/geckodriver/*/*/geckodriver"))[0];

test("closing the last browser tab stops the server without breaking reload or background tabs", { skip: !geckodriver, timeout: 30_000 }, async () => {
	const date = new Date();
	const bundle: Bundle = { runId: "tabs", created: date.toISOString(), date: localDate(date), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, sources: [], coverage: [] };
	const digest: Digest = { summary: "No actions due today.", attention: [], preparation: [], extras: [] };
	const runtime = await startDigestServer(bundle, digest, async () => { throw new Error("No draft expected"); }, undefined, { tabCloseMs: 1000, synthesize: async () => { throw new Error("No audio needed"); } });
	let driver: WebDriver | undefined;
	try {
		const options = new Options().addArguments("-headless");
		if (process.platform === "darwin") options.setBinary("/Applications/Firefox.app/Contents/MacOS/firefox");
		driver = await new Builder().forBrowser("firefox").setFirefoxOptions(options).setFirefoxService(new ServiceBuilder(geckodriver)).build();
		await driver.get(runtime.url);
		const first = await driver.getWindowHandle();
		await driver.switchTo().newWindow("tab"); await driver.get(runtime.url);
		await driver.close(); await driver.switchTo().window(first);
		await delay(1250); assert.equal((await fetch(runtime.url)).status, 200);
		await driver.navigate().refresh();
		await driver.switchTo().newWindow("tab"); await driver.get("about:blank");
		const blank = await driver.getWindowHandle();
		await delay(1250); assert.equal((await fetch(runtime.url)).status, 200);
		await driver.switchTo().window(first); await driver.close();
		await driver.switchTo().window(blank);
		await Promise.race([runtime.closed, delay(5000).then(() => { throw new Error("Server survived the last digest tab closing"); })]);
		await assert.rejects(fetch(runtime.url));
		assert.equal(fs.existsSync(runtime.directory), false);
	} finally { await driver?.quit(); await runtime.close(); }
});

test("embedded audio plays without autoplay in live and saved briefings after both servers stop", { skip: !geckodriver, timeout: 40_000 }, async () => {
	const pcm = Buffer.alloc(48_000), header = Buffer.alloc(44);
	header.write("RIFF"); header.writeUInt32LE(pcm.length + 36, 4); header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
	header.writeUInt32LE(24_000, 24); header.writeUInt32LE(48_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
	header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
	const inputs: string[] = [];
	const kokoro = createServer(async (req, res) => {
		let body = ""; for await (const part of req) body += part;
		inputs.push(JSON.parse(body).input);
		res.writeHead(200, { "Content-Type": "audio/wav" }); res.end(Buffer.concat([header, pcm]));
	});
	await new Promise<void>(resolve => kokoro.listen(0, "127.0.0.1", resolve));
	const endpoint = "http://127.0.0.1:" + (kokoro.address() as { port: number }).port;
	const directory = fs.mkdtempSync("/tmp/pi-digest-browser-");
	const date = new Date();
	const bundle: Bundle = { runId: "browser", created: date.toISOString(), date: localDate(date), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, coverage: [], sources: [{ ref: "s1", kind: "email", title: "Planning agenda", text: "Pat requested agenda feedback.", account: "fixture@example.test", thread: { id: "fixture", messages: [] } }] };
	const digest: Digest = { summary: "Pat asked for agenda feedback today.\n\nBook the train for next week’s workshop.", attention: [{ title: "Reply about the agenda", reason: "Send feedback today.", refs: ["s1"], draftRef: "s1" }], preparation: [], extras: [] };
	let driver: WebDriver | undefined;
	let runtime: Awaited<ReturnType<typeof startDigestServer>> | undefined;
	try {
		runtime = await startDigestServer(bundle, digest, async () => { throw new Error("No draft expected"); }, undefined, { synthesize: (text, signal) => synthesizeBriefing(text, signal, { endpoint }) });
		const offline = path.join(directory, "digest.html"); fs.copyFileSync(new URL(runtime.fileUrl), offline);
		const options = new Options().addArguments("-headless").setPreference("media.volume_scale", "0.0");
		if (process.platform === "darwin") options.setBinary("/Applications/Firefox.app/Contents/MacOS/firefox");
		driver = await new Builder().forBrowser("firefox").setFirefoxOptions(options).setFirefoxService(new ServiceBuilder(geckodriver)).build();
		async function playAndPause() {
			const speaker = await driver!.wait(until.elementLocated(By.id("speak")), 5_000);
			assert.equal(await speaker.isEnabled(), true);
			assert.equal(await driver!.executeScript("return document.querySelector('audio').paused"), true);
			await speaker.click();
			await driver!.wait(async () => await speaker.getAttribute("aria-label") === "Pause daily brief", 5_000);
			await driver!.wait(async () => Number(await driver!.executeScript("return document.querySelector('audio').currentTime")) > 0.05, 5_000);
			await speaker.click();
			await driver!.wait(async () => await speaker.getAttribute("aria-label") === "Play daily brief", 5_000);
		}
		await driver.get(runtime.url); await playAndPause();
		assert.equal(inputs.length, 3); // Greeting plus the two semantic items, generated once.
		await runtime.close(); await new Promise<void>(resolve => kokoro.close(() => resolve()));
		await playAndPause(); // Already-open HTTP page no longer needs either server.
		await driver.get(pathToFileURL(offline).href); await playAndPause();
		assert.equal(await driver.findElement(By.css("[data-action]")).isEnabled(), false);
		assert.equal(inputs.length, 3);
	} finally {
		await driver?.quit(); await runtime?.close();
		if (kokoro.listening) { kokoro.closeAllConnections(); await new Promise<void>(resolve => kokoro.close(() => resolve())); }
		fs.rmSync(directory, { recursive: true, force: true });
	}
});
