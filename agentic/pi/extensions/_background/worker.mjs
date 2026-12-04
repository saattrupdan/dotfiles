/** Runs inside its dedicated tmux pane. No spool files or external watchdog. */
import { spawn } from "node:child_process";
import process from "node:process";
import { Buffer } from "node:buffer";
import { setInterval, clearInterval } from "node:timers";
import { constants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { tmux, processIdentity } from "./tmux.mjs";

const [session, token, ownerPid, ownerStart] = process.argv.slice(2);
const MAX_BYTES = 50 * 1024;
let child;
let deadline = Infinity;
let checking = false;
let cleaned = false;
let marked = false;
let stopping = false;
let finished = false;
let reason;
let tail = Buffer.alloc(0);
let total = 0;
let lastOutputAt;
let partialLine = "";
let milestone = 0;
let snapshotDirty = true;
let snapshotAt = 0;

function killGroup() {
	if (cleaned || !child?.pid) return;
	cleaned = true;
	try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already gone. */ }
}
// tmux kill-session sends SIGHUP. Stop the separately owned command group too.
for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) process.on(signal, () => { killGroup(); process.exit(1); });
process.on("exit", killGroup);
const option = (name, value) => tmux(["set-option", "-t", session, name, value]);
const read = (format) => tmux(["display-message", "-p", "-t", session, format]);
const ownerAlive = async () => await processIdentity(Number(ownerPid)) === ownerStart;
async function destroy() {
	stopping = true;
	clearInterval(timer);
	killGroup();
	if (await read("#{@pi_owner_token}").catch(() => undefined) === token)
		await tmux(["kill-session", "-t", session]).catch(() => {});
}
function collect(chunk) {
	total += chunk.length;
	tail = Buffer.concat([tail, chunk]).subarray(-MAX_BYTES);
	lastOutputAt = new Date().toISOString();
	snapshotDirty = true;
	// Explicit newline-terminated milestone markers, not arbitrary output changes.
	const parts = chunk.toString("utf8").split("\n");
	for (const [i, part] of parts.entries()) {
		partialLine = (partialLine + part).slice(0, 128);
		if (i < parts.length - 1) {
			if (partialLine.startsWith("PI_PROGRESS:")) milestone++;
			partialLine = "";
		}
	}
}
async function snapshot() {
	const version = milestone;
	let output = tail.subarray(-4096).toString("utf8").replace(/^\uFFFD+/, "");
	const lines = output.split("\n");
	const truncated = total > 4096 || lines.length > 80;
	// eslint-disable-next-line no-control-regex
	output = lines.slice(-80).join("\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
	output = Buffer.from(output).subarray(-4096).toString("utf8").replace(/^\uFFFD+/, "");
	const result = { output, truncated, captured_at: new Date().toISOString(), last_output_at: lastOutputAt };
	await option("@pi_progress_snapshot", Buffer.from(JSON.stringify(result)).toString("base64"));
	await option("@pi_progress_version", String(version));
}
async function publish(exitCode, error) {
	if (finished || stopping) return;
	finished = true;
	killGroup();
	let output = tail.toString("utf8");
	// A byte-tail may begin halfway through a UTF-8 character.
	if (total > MAX_BYTES) output = output.replace(/^\uFFFD+/, "");
	const lines = output.split("\n");
	let truncated = total > MAX_BYTES || lines.length > 2000;
	output = lines.slice(-2000).join("\n");
	// Control characters are data, not terminal instructions in the injected message.
	// eslint-disable-next-line no-control-regex
	output = output.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
	// Decoding malformed UTF-8 can expand bytes into replacement characters.
	const bounded = Buffer.from(output);
	if (bounded.length > MAX_BYTES) { truncated = true; output = bounded.subarray(-MAX_BYTES).toString("utf8").replace(/^\uFFFD+/, ""); }
	const result = { output, exit_code: reason === "timeout" ? 124 : exitCode, truncated, reason, error };
	const encoded = Buffer.from(JSON.stringify(result)).toString("base64");
	const chunks = encoded.match(/.{1,16000}/g);
	for (const [i, chunk] of chunks.entries()) await option("@pi_result_" + i, chunk);
	await option("@pi_result_count", String(chunks.length));
	await option("@pi_state", "complete");
}

async function main() {
	if (!(await ownerAlive())) return destroy();
	await option("@pi_owner_token", token);
	marked = true;
	await option("@pi_owner_pid", ownerPid);
	await option("@pi_owner_started_at", ownerStart);
	await option("@pi_state", "starting");
	const launchDeadline = Date.now() + 30000;
	let count;
	while (!(count = await read("#{@pi_input_count}"))) {
		if (!(await ownerAlive()) || Date.now() > launchDeadline) return destroy();
		await delay(100);
	}
	const chunks = Number(count);
	if (!Number.isInteger(chunks) || chunks < 1 || chunks > 128) throw new Error("Invalid launch payload size.");
	const encoded = await read(Array.from({ length: chunks }, (_, i) => "#{@pi_input_" + i + "}").join(""));
	const request = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
	for (let i = 0; i < chunks; i++) await tmux(["set-option", "-u", "-t", session, "@pi_input_" + i]);
	await tmux(["set-option", "-u", "-t", session, "@pi_input_count"]);
	if (!(await ownerAlive())) return destroy();
	deadline = request.deadline ?? Infinity;
	if (Date.now() >= deadline) { reason = "timeout"; await publish(124); return; }
	await option("@pi_state", "running");
	if (stopping) return;
	child = spawn(request.executable, request.args, { cwd: request.cwd, env: request.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
	child.stdout.on("data", collect);
	child.stderr.on("data", collect);
	child.stdin.on("error", () => {});
	child.stdin.end(request.stdin ?? "");
	child.once("error", (error) => { void publish(1, error.message).catch(() => destroy()); });
	child.once("exit", killGroup);
	child.once("close", (code, signal) => {
		void publish(code ?? 128 + (constants.signals[signal] ?? 1)).catch(() => destroy());
	});
	await option("@pi_command_pid", String(child.pid ?? ""));

}
const timer = setInterval(async () => {
	if (checking || stopping) return;
	checking = true;
	try {
		if (!(await ownerAlive()) || (marked && await read("#{@pi_owner_token}") !== token)) { await destroy(); return; }
		if (!finished && Date.now() >= deadline) { reason = "timeout"; killGroup(); }
		if (!finished && marked && snapshotDirty && Date.now() - snapshotAt >= 1000) {
			snapshotDirty = false;
			snapshotAt = Date.now();
			await snapshot();
		}
	} catch { await destroy(); }
	finally { checking = false; }
}, 250);
main().catch(async (error) => {
	try { await publish(1, error.message); } catch { await destroy(); }
});
