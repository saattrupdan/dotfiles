/** Localhost Kokoro client: one synthesis per topic, silent gaps, one private playback. */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { runProcess } from "./google.ts";

interface PlaybackOptions {
	endpoint?: string;
	play?: (file: string, signal: AbortSignal) => Promise<void>;
}

export async function speakBriefing(text: string, signal: AbortSignal, options: PlaybackOptions = {}): Promise<void> {
	const play = options.play ?? (async (file: string, playbackSignal: AbortSignal) => {
		if (process.platform !== "darwin") throw new Error("Speech playback requires macOS");
		await runProcess("/usr/bin/afplay", [file], { signal: playbackSignal, timeout: 120_000, maxOutput: 1_000 });
	});
	const paragraphs = text.split(/\n\s*\n/u).map(part => part.trim()).filter(Boolean);
	if (!paragraphs.length || paragraphs.length > 8) throw new Error("Invalid briefing paragraphs");
	const pieces: Buffer[] = []; let format: Buffer | undefined, size = 0;
	for (const paragraph of paragraphs) {
		signal.throwIfAborted();
		const response = await fetch(options.endpoint ?? "http://127.0.0.1:8082/v1/audio/speech", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "kokoro", input: paragraph, voice: "bf_lily", speed: 0.98, response_format: "wav" }),
			signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
		});
		if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "audio/wav" || !response.body) {
			await response.body?.cancel(); throw new Error("Local Kokoro speech unavailable");
		}
		const chunks: Uint8Array[] = [];
		for await (const chunk of response.body) {
			size += chunk.length;
			if (size > 8_000_000) throw new Error("Speech audio exceeded size limit");
			chunks.push(chunk);
		}
		const audio = Buffer.concat(chunks);
		if (audio.length < 44 || audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE" || audio.readUInt32LE(4) !== audio.length - 8) throw new Error("Invalid speech audio");
		let pcm: Buffer | undefined, currentFormat: Buffer | undefined;
		for (let offset = 12; offset + 8 <= audio.length;) {
			const length = audio.readUInt32LE(offset + 4), end = offset + 8 + length;
			if (end > audio.length) throw new Error("Truncated speech audio");
			const kind = audio.toString("ascii", offset, offset + 4);
			if (kind === "fmt ") currentFormat = audio.subarray(offset + 8, end);
			if (kind === "data") pcm = audio.subarray(offset + 8, end);
			offset = end + length % 2;
		}
		// The independent endpoint returns mono 24 kHz, signed 16-bit PCM.
		if (!currentFormat || currentFormat.length !== 16 || currentFormat.readUInt16LE(0) !== 1 || currentFormat.readUInt16LE(2) !== 1 || currentFormat.readUInt32LE(4) !== 24_000 || currentFormat.readUInt32LE(8) !== 48_000 || currentFormat.readUInt16LE(12) !== 2 || currentFormat.readUInt16LE(14) !== 16 || !pcm?.length || pcm.length % 2) throw new Error("Unsupported speech audio");
		if (format && !format.equals(currentFormat)) throw new Error("Incompatible speech segments");
		if (pieces.length) pieces.push(Buffer.alloc(48_000)); // One second between semantic paragraphs.
		format = currentFormat; pieces.push(pcm);
	}
	const pcm = Buffer.concat(pieces), header = Buffer.alloc(44);
	header.write("RIFF"); header.writeUInt32LE(pcm.length + 36, 4); header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16); format!.copy(header, 20); header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
	signal.throwIfAborted();
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-digest-voice-"));
	try {
		await fs.chmod(directory, 0o700);
		const file = path.join(directory, "briefing.wav");
		await fs.writeFile(file, Buffer.concat([header, pcm]), { mode: 0o600 });
		await play(file, signal);
	} finally { await fs.rm(directory, { recursive: true, force: true }); }
}
