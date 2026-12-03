/** Shared, file-free tmux transport and PID-reuse-safe ownership checks. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
export async function tmux(args) {
	const { stdout } = await exec("tmux", args, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
	return stdout.trimEnd();
}
export async function processIdentity(pid) {
	try {
		const { stdout } = await exec("ps", ["-p", String(pid), "-o", "lstart=", "-o", "stat="], { timeout: 2000 });
		const fields = stdout.trim().split(/\s+/);
		const state = fields.pop();
		return !state || state.startsWith("Z") || fields.length !== 5 ? undefined : fields.join(" ");
	} catch { return undefined; }
}
