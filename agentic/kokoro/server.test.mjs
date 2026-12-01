import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createConnection } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const models = path.join(homedir(), "local-models");
const python = path.join(models, ".cache/kokoro-env/bin/python");
const installed = existsSync(python) && existsSync(path.join(models, "kokoro-v1.0.onnx")) && existsSync(path.join(models, "voices-v1.0.bin"));

test("standalone Kokoro serves real speech and rejects invalid or browser-driven requests", { skip: !installed, timeout: 60_000 }, async (t) => {
  const child = spawn(python, [fileURLToPath(new URL("./server.py", import.meta.url)), "--models-dir", models, "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    try { await exited; } finally { clearTimeout(timer); }
  });
  let output = "";
  child.stdout.on("data", part => { output += part; });
  child.stderr.on("data", part => { output += part; });
  let origin;
  for (let attempt = 0; attempt < 400; attempt++) {
    const ready = output.match(/Uvicorn running on (http:[/][/]127[.]0[.]0[.]1:[0-9]+)/);
    if (ready) { origin = ready[1]; break; }
    if (child.exitCode !== null) assert.fail(output);
    await delay(50);
  }
  assert.ok(origin, output);
  const post = (body, headers = {}) => fetch(origin + "/v1/audio/speech", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  assert.deepEqual(await (await fetch(origin + "/health")).json(), { status: "ok", model: "kokoro" });
  const listed = await (await fetch(origin + "/v1/models")).json();
  assert.equal(listed.data[0].id, "kokoro");

  const spoken = await post({ model: "kokoro", input: "Start with your most important task. The details can wait.", voice: "bf_lily", response_format: "wav" });
  assert.equal(spoken.status, 200);
  assert.equal(spoken.headers.get("content-type"), "audio/wav");
  assert.equal(spoken.headers.get("cache-control"), "no-store");
  const audio = Buffer.from(await spoken.arrayBuffer());
  assert.equal(audio.toString("ascii", 0, 4), "RIFF");
  assert.equal(audio.toString("ascii", 8, 12), "WAVE");
  assert.equal(audio.readUInt32LE(24), 24_000);
  assert.ok(audio.length > 24_000);
  assert.ok(audio.subarray(44).some(value => value !== 0));

  assert.equal((await post({ input: "hello", voice: "not-a-voice" })).status, 400);
  for (const body of [{ input: " " }, { input: "hello", model: "other" }, { input: "hello", response_format: "mp3" }, { input: "hello", speed: 10 }]) assert.equal((await post(body)).status, 422);
  assert.equal((await post({ input: "hello" }, { Origin: "https://example.com" })).status, 403);
  assert.equal((await post({ input: "x".repeat(70_000) })).status, 413);
  assert.equal((await post({ input: "hello" }, { "Content-Type": "text/plain" })).status, 415);
  const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(origin).port) });
  await once(socket, "connect");
  const received = new Promise((resolve, reject) => {
    let raw = "";
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error("No framing response")); });
    socket.on("data", chunk => { raw += chunk; });
    socket.on("end", () => resolve(raw));
    socket.on("error", reject);
  });
  socket.end("POST /v1/audio/speech HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n");
  assert.match(await received, /^HTTP[/]1[.]1 400 /);
  assert.equal((await fetch(origin + "/health")).status, 200);
});
