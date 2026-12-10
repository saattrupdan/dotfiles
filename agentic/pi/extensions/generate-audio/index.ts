/** Synthesize speech with local Kokoro and play it once, retaining no audio files. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const ENDPOINT = "http://127.0.0.1:8082/v1/audio/speech";
const MAX_AUDIO_BYTES = 32_000_000;
const Params = Type.Object({
	text: Type.String({ description: "Exact text to speak aloud (not a sound/music prompt), up to 10,000 characters.", minLength: 1, maxLength: 10_000 }),
	speed: Type.Optional(Type.Number({ description: "Speech speed multiplier; default 1.", minimum: 0.5, maximum: 2 })),
});

export default function (pi: ExtensionAPI) {
	let running = false;
	pi.registerTool({
		name: "generate_audio",
		exposure: "codemode",
		label: "generate audio",
		description: "Speak text aloud through this Mac's current audio output using the local Kokoro server at 127.0.0.1:8082 and the Lily (bf_lily) voice. This is text-to-speech, not music or sound-effect generation. Plays immediately and waits for playback to finish. No audio is retained or returned: a private temporary WAV is deleted after playback, failure or cancellation. Does not start or stop the server. Synthesis times out after 3 minutes, playback after 10 minutes.",
		parameters: Params,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (running) return { content: [{ type: "text", text: "Audio is already being generated or played." }], isError: true, details: undefined };
			running = true;
			let directory: string | undefined;
			try {
				if (!params.text.trim() || Array.from(params.text).length > 10_000) throw new Error("Provide 1–10,000 characters of text to speak.");
				const speed = params.speed ?? 1;
				if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new Error("Speed must be between 0.5 and 2.");
				if (process.platform !== "darwin") throw new Error("Local audio playback requires macOS.");
				signal?.throwIfAborted();
				onUpdate?.({ content: [], details: undefined });
				ctx.ui.setWorkingMessage("Generating audio locally...");
				const synthesisSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(180_000)]);
				let response: Response;
				try {
					response = await fetch(ENDPOINT, {
						method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
						body: JSON.stringify({ model: "kokoro", input: params.text, voice: "bf_lily", speed, response_format: "wav" }),
						signal: synthesisSignal,
					});
				} catch (error) {
					synthesisSignal.throwIfAborted();
					throw new Error("Cannot reach local Kokoro at 127.0.0.1:8082. Start it with make kokoro in ~/local-models.", { cause: error });
				}
				if (!response.ok || response.headers.get("content-type")?.split(";")[0].trim() !== "audio/wav" || !response.body) {
					await response.body?.cancel();
					throw new Error(`Local Kokoro did not return WAV audio (HTTP ${response.status}).`);
				}
				const chunks: Uint8Array[] = [];
				let size = 0;
				for await (const chunk of response.body) {
					size += chunk.length;
					if (size > MAX_AUDIO_BYTES) throw new Error("Generated audio exceeded the 32 MB limit.");
					chunks.push(chunk);
				}
				const audio = Buffer.concat(chunks);
				if (audio.length < 44 || audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE" || audio.readUInt32LE(4) !== audio.length - 8) throw new Error("Local Kokoro returned invalid or truncated WAV audio.");
				signal?.throwIfAborted();
				directory = await mkdtemp(path.join(tmpdir(), "pi-generate-audio-"));
				const file = path.join(directory, "speech.wav");
				await writeFile(file, audio, { mode: 0o600 });
				signal?.throwIfAborted();
				ctx.ui.setWorkingMessage("Playing audio...");
				const playback = await pi.exec("/usr/bin/afplay", [file], { signal, timeout: 600_000 });
				signal?.throwIfAborted();
				if (playback.code !== 0 || playback.killed) throw new Error(playback.stderr.trim() || "Audio playback failed or timed out.");
				return { content: [{ type: "text", text: "Audio played." }], details: undefined };
			} catch (error) {
				return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true, details: undefined };
			} finally {
				try {
					if (directory) await rm(directory, { recursive: true, force: true });
				} finally { running = false; }
			}
		},
	});
}
