/** Localhost Kokoro client and private playback, independent of model/server management. */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { runProcess } from "./google.ts";

export async function speakBriefing(text: string, signal: AbortSignal): Promise<void> {
	if (process.platform !== "darwin") throw new Error("Speech playback requires macOS");
	const response = await fetch("http://127.0.0.1:8082/v1/audio/speech", {
		method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ model: "kokoro", input: text, voice: "bf_lily", speed: 0.98, response_format: "wav" }),
		signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
	});
	if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "audio/wav" || !response.body) {
		await response.body?.cancel(); throw new Error("Local Kokoro speech unavailable");
	}
	const chunks: Uint8Array[] = []; let size = 0;
	for await (const chunk of response.body) {
		size += chunk.length;
		if (size > 8_000_000) throw new Error("Speech audio exceeded size limit");
		chunks.push(chunk);
	}
	const audio = Buffer.concat(chunks);
	if (audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") throw new Error("Invalid speech audio");
	signal.throwIfAborted();
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-digest-voice-"));
	try {
		await fs.chmod(directory, 0o700);
		const file = path.join(directory, "briefing.wav");
		await fs.writeFile(file, audio, { mode: 0o600 });
		await runProcess("/usr/bin/afplay", [file], { signal, timeout: 120_000, maxOutput: 1_000 });
	} finally { await fs.rm(directory, { recursive: true, force: true }); }
}
