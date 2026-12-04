/** Interactive shared GWS login, independent of the failed digest's lifetime. */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Keep Workspace access, but do not request Cloud scopes subject to Cloud session controls.
const scopes = ["drive", "spreadsheets", "gmail.modify", "calendar", "documents", "presentations", "tasks"].map(scope => "https://www.googleapis.com/auth/" + scope).join(",");

export function runGoogleLogin({ env = process.env, timeoutMs = 600_000 } = {}) {
	return new Promise((resolve, reject) => {
		const login = spawn("gws", ["auth", "login", "--scopes", scopes], { env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "ignore"] });
		let output = "", browser, opened = false, settled = false;
		const finish = (error) => {
			if (settled) return;
			settled = true; clearTimeout(timer);
			if (error) {
				// The npm GWS launcher has a native child with the OAuth callback listener.
				// Signal only this runner's owned group, not just the launcher PID.
				try {
					if (process.platform === "win32") login.kill("SIGKILL");
					else if (login.pid) process.kill(-login.pid, "SIGKILL");
				} catch { /* Already terminated. */ }
				browser?.kill("SIGKILL"); reject(error);
			}
			else resolve();
		};
		const timer = setTimeout(() => finish(new Error("Google sign-in timed out")), timeoutMs);
		login.on("error", () => finish(new Error("Could not start Google sign-in")));
		login.stdout.on("data", chunk => {
			if (opened || settled) return;
			output += chunk.toString("utf8");
			if (output.length > 65_536) { finish(new Error("Invalid Google sign-in response")); return; }
			// Wait for a complete line, not a possibly partial URL from a pipe chunk.
			const url = output.split("\n").slice(0, -1).map(line => line.trim()).find(line => line.startsWith("https://accounts.google.com/o/oauth2/auth?"));
			if (!url) return;
			opened = true;
			const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
			browser = spawn(command, [url], { env, stdio: "ignore" });
			browser.on("error", () => finish(new Error("Could not open Google sign-in page")));
			browser.on("close", code => { if (code !== 0) finish(new Error("Could not open Google sign-in page")); });
		});
		login.on("close", code => finish(code === 0 && opened ? undefined : new Error("Google sign-in failed")));
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runGoogleLogin().catch(() => { process.exitCode = 1; });
}
