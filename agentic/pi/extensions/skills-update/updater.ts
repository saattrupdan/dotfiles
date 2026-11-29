/** Update globally tracked skills with a shared daily throttle and process lock. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Reuse the lock implementation shipped with Pi, including stale-lock recovery.
const { lock } = createRequire(path.join(getPackageDir(), "package.json"))("proper-lockfile") as {
	lock(file: string, options: { stale: number; onCompromised: (error: Error) => void }): Promise<() => Promise<void>>;
};

export type UpdateResult = { status: "skipped" | "busy" | "complete" | "failed"; message?: string; logFile?: string };

export class SkillsUpdater {
	private readonly now: () => number;
	private active?: AbortController;

	constructor(private readonly options: {
		stateDir: string;
		skillsLock: string;
		exec: ExtensionAPI["exec"];
		now?: () => number;
	}) {
		this.now = options.now ?? Date.now;
	}

	cancel(): void {
		this.active?.abort();
	}

	async update(force = false): Promise<UpdateResult> {
		if (this.active) return { status: "busy" };
		const controller = new AbortController();
		this.active = controller;
		let release: (() => Promise<void>) | undefined;
		let compromised: Error | undefined;
		let attempted = false;
		let output = "";
		const logFile = path.join(this.options.stateDir, "last-update.log");
		try {
			let tracked: { skills?: Record<string, unknown> };
			try {
				tracked = JSON.parse(await readFile(this.options.skillsLock, "utf8"));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "skipped" };
				throw error;
			}
			if (!tracked.skills || Object.keys(tracked.skills).length === 0) return { status: "skipped" };
			await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
			try {
				release = await lock(this.options.stateDir, {
					stale: 600_000,
					onCompromised: (error) => { compromised = error; controller.abort(); },
				});
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ELOCKED") return { status: "busy" };
				throw error;
			}
			const lastAttemptFile = path.join(this.options.stateDir, "last-attempt");
			let lastAttempt = 0;
			try {
				lastAttempt = Number(await readFile(lastAttemptFile, "utf8"));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const now = this.now();
			if (!force && now >= lastAttempt && now - lastAttempt < 86_400_000) return { status: "skipped" };
			// Throttle attempts, not just successes, so offline starts do not retry repeatedly.
			await writeFile(lastAttemptFile, String(now), { mode: 0o600 });
			attempted = true;
			if (controller.signal.aborted) throw new Error("Skills update cancelled.");
			const result = await this.options.exec("pnpm", ["dlx", "skills", "update", "--global", "--yes"], {
				signal: controller.signal,
				timeout: 300_000,
				maxBuffer: 1_048_576,
				cwd: this.options.stateDir,
			});
			output = [result.stdout, result.stderr].filter(Boolean).join("\n");
			if (compromised) throw compromised;
			if (result.killed || result.code !== 0) {
				throw new Error(result.killed ? "Skills updater was stopped or timed out." : `Skills updater exited with code ${result.code}.`);
			}
			await writeFile(logFile, output, { mode: 0o600 });
			return { status: "complete" };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (attempted) {
				try {
					await writeFile(logFile, [output, message].filter(Boolean).join("\n"), { mode: 0o600 });
					return { status: "failed", message, logFile };
				} catch { /* Report the original failure even when its log cannot be saved. */ }
			}
			return { status: "failed", message };
		} finally {
			try { if (!compromised) await release?.(); } finally { this.active = undefined; }
		}
	}
}
