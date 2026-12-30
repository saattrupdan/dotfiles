import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Builder, By, Key, type WebDriver } from "selenium-webdriver";
import * as firefox from "selenium-webdriver/firefox";

import type { ParsedCommand } from "./command.ts";
import { bitwardenEnabled, requestBitwardenAutofill } from "./bitwarden.ts";
import { formatSnapshot, type SnapshotElement, takeSnapshot } from "./snapshot.ts";
import { clearFirefoxOwner, firefoxExecutable, invalidateSeed, nativeLockHolder, newSecondaryProfile, recordFirefoxOwner, recoverOrphanedFirefox, refreshSeed, removeSecondaryProfile, seedPath, terminateOwnedFirefox, terminateOwnedFirefoxOnExit, type FirefoxIdentity } from "./profile.ts";

export type BrowserMode = "headed" | "headless";

export function requestedBrowserMode(flag?: string): BrowserMode {
	return flag === "--headed" ? "headed" : "headless";
}

interface LockOwner {
	pid: number;
	token: string;
	startedAt: string;
	handoffPid?: number;
}

interface ProfileLock {
	path: string;
	owner: LockOwner;
}

export interface HandoffRequest {
	title: string;
	message: string;
}

export type HandoffHandler = (request: HandoffRequest, signal?: AbortSignal) => Promise<boolean>;

function defaultProfilePath(): string {
	if (process.env.PI_FIREFOX_PROFILE) return process.env.PI_FIREFOX_PROFILE;
	if (process.platform === "darwin") {
		return join(homedir(), "Library", "Application Support", "Pi", "firefox-profile");
	}
	const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
	return join(dataHome, "pi", "firefox-profile");
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function createLockFile(path: string, owner: LockOwner): Promise<ProfileLock> {
	const handle = await open(path, "wx", 0o600);
	try {
		await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
	} finally {
		await handle.close();
	}
	return { path, owner };
}

async function readLockOwner(path: string, kind: string): Promise<Partial<LockOwner>> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as Partial<LockOwner>;
	} catch (error) {
		throw new Error(`${kind} is unreadable. Verify no Pi Firefox session is active before removing it.`, {
			cause: error,
		});
	}
}

export class ProfileBusyError extends Error {}
export class ProfileGuardBusyError extends Error {}

export async function acquireProfileLock(profilePath: string): Promise<ProfileLock> {
	const lockPath = `${profilePath}.pi-lock`;
	const guardPath = `${lockPath}.guard`;
	const owner: LockOwner = { pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString() };
	const guardOwner: LockOwner = { pid: process.pid, token: randomUUID(), startedAt: owner.startedAt };
	await mkdir(profilePath, { recursive: true, mode: 0o700 });
	await chmod(profilePath, 0o700);

	let guard: ProfileLock;
	try {
		guard = await createLockFile(guardPath, guardOwner);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const existing = await readLockOwner(guardPath, "Firefox profile acquisition guard");
		const ownerDescription = typeof existing.pid === "number" ? `process ${existing.pid}` : "another process";
		throw new ProfileGuardBusyError(
			`Firefox profile lock is currently being changed by ${ownerDescription}. Retry shortly; if it persists, verify no Pi Firefox session is active.`,
			{ cause: error },
		);
	}

	try {
		try {
			return await createLockFile(lockPath, owner);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const existing = await readLockOwner(lockPath, "Firefox profile lock");
			if ((typeof existing.pid === "number" && processIsAlive(existing.pid)) ||
				(typeof existing.handoffPid === "number" && existing.handoffPid > 0 && processIsAlive(existing.handoffPid))) {
				throw new ProfileBusyError(`Firefox profile is already controlled by Pi process ${existing.pid} or its normal sign-in browser. Close that session first.`, {
					cause: error,
				});
			}
			await unlink(lockPath);
			return await createLockFile(lockPath, owner);
		}
	} finally {
		await releaseProfileLock(guard);
	}
}

export async function releaseProfileLock(lock: ProfileLock | null): Promise<void> {
	if (!lock) return;
	try {
		const existing = JSON.parse(await readFile(lock.path, "utf8")) as Partial<LockOwner>;
		if (existing.pid !== lock.owner.pid || existing.token !== lock.owner.token) return;
		await unlink(lock.path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

async function pinHandoffBrowser(lock: ProfileLock, pid?: number): Promise<void> {
	const existing = await readLockOwner(lock.path, "Firefox profile lock");
	if (existing.pid !== lock.owner.pid || existing.token !== lock.owner.token) {
		throw new Error("Firefox profile reservation changed during handoff");
	}
	const owner = { ...lock.owner, handoffPid: pid };
	const staged = `${lock.path}.${randomUUID()}.tmp`;
	await createLockFile(staged, owner);
	try { await rename(staged, lock.path); }
	finally { await unlink(staged).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }); }
	lock.owner = owner;
}

/** Survives extension reload; release only once Firefox takes over or actually exits. */
export async function guardHandoffProfile(lock: ProfileLock, profile: string, browserExited: () => boolean): Promise<void> {
	for (;;) {
		try {
			if (browserExited() || await nativeLockHolder(profile) !== null) {
				await releaseProfileLock(lock);
				return;
			}
		} catch {
			// Keep the lease on uncertain native-lock or filesystem observations.
		}
		await new Promise<void>((resolve) => { setTimeout(resolve, 100).unref(); });
	}
}

function abortError(): Error {
	const error = new Error("browser command aborted");
	error.name = "AbortError";
	return error;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw abortError();
}

function seleniumManagerExecutable(): string {
	const moduleRequire = createRequire(import.meta.url);
	const packageRoot = dirname(moduleRequire.resolve("selenium-webdriver/package.json"));
	if (process.platform === "darwin") return join(packageRoot, "bin", "macos", "selenium-manager");
	if (process.platform === "win32") return join(packageRoot, "bin", "windows", "selenium-manager.exe");
	const linuxDirectory = process.arch === "arm64" ? "linux-arm64" : "linux-x86_64";
	return join(packageRoot, "bin", linuxDirectory, "selenium-manager");
}

interface SeleniumManagerOutput {
	result?: { driver_path?: string };
}

async function resolveGeckodriver(firefoxBinary: string | undefined, signal?: AbortSignal): Promise<string> {
	const configured = process.env.PI_GECKODRIVER_BIN;
	if (configured) {
		await access(configured, constants.X_OK);
		return configured;
	}
	throwIfAborted(signal);
	const executable = seleniumManagerExecutable();
	await access(executable, constants.X_OK);
	const args = ["--browser", "firefox", "--language-binding", "javascript", "--output", "json"];
	if (firefoxBinary) args.push("--browser-path", firefoxBinary);

	return await new Promise<string>((resolve, reject) => {
		const processHandle = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			processHandle.kill("SIGTERM");
		}, 30_000);
		const onAbort = () => processHandle.kill("SIGTERM");
		signal?.addEventListener("abort", onAbort, { once: true });
		processHandle.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		processHandle.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		processHandle.once("error", (error) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			reject(error);
		});
		processHandle.once("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (signal?.aborted) {
				reject(abortError());
				return;
			}
			if (timedOut) {
				reject(new Error("Selenium Manager timed out while resolving geckodriver"));
				return;
			}
			if (code !== 0) {
				reject(new Error(`Selenium Manager failed: ${stderr.trim() || `exit ${code}`}`));
				return;
			}
			try {
				const output = JSON.parse(stdout) as SeleniumManagerOutput;
				const driverPath = output.result?.driver_path;
				if (!driverPath) throw new Error("Selenium Manager returned no driver path");
				resolve(driverPath);
			} catch (error) {
				reject(new Error("Could not parse Selenium Manager output", { cause: error }));
			}
		});
	});
}

async function freeTcpPort(): Promise<number> {
	return await new Promise<number>((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close();
				reject(new Error("could not allocate a Marionette port"));
				return;
			}
			const port = address.port;
			server.close((error) => (error ? reject(error) : resolve(port)));
		});
	});
}

function requireArg(args: string[], index: number, usage: string): string {
	const value = args[index];
	if (!value) throw new Error(`usage: ${usage}`);
	return value;
}

function parseRef(value: string): string {
	if (!/^@e[1-9]\d*$/.test(value)) throw new Error(`invalid element ref: ${value}`);
	return value;
}

function parseOpenUrl(value: string): string {
	if (value === "about:blank") return value;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("open requires an absolute http(s) URL");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("only http(s) URLs and about:blank are allowed");
	}
	return url.href;
}

const NAMED_KEYS: Record<string, string> = {
	enter: Key.ENTER,
	tab: Key.TAB,
	escape: Key.ESCAPE,
	space: Key.SPACE,
	backspace: Key.BACK_SPACE,
	delete: Key.DELETE,
	arrowup: Key.ARROW_UP,
	arrowdown: Key.ARROW_DOWN,
	arrowleft: Key.ARROW_LEFT,
	arrowright: Key.ARROW_RIGHT,
	home: Key.HOME,
	end: Key.END,
	pageup: Key.PAGE_UP,
	pagedown: Key.PAGE_DOWN,
};

function keyFor(value: string): string {
	const key = NAMED_KEYS[value.toLowerCase()];
	if (!key) throw new Error(`unsupported key: ${value}`);
	return key;
}

async function pause(milliseconds: number): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

interface NormalHandoff {
	url: string;
	mode: BrowserMode;
	exited: boolean;
	launched: boolean;
}

export class FirefoxSession {
	profilePath: string;
	private readonly primaryProfilePath: string;
	private secondaryProfilePath: string | null = null;
	private driver: WebDriver | null = null;
	private mode: BrowserMode | null = null;
	private lock: ProfileLock | null = null;
	private startup: Promise<void> | null = null;
	private startupController: AbortController | null = null;
	private closing: Promise<string> | null = null;
	private owner: FirefoxIdentity | null = null;
	private normalHandoff: NormalHandoff | null = null;
	private handoffWork: Promise<string> | null = null;
	private handoffController: AbortController | null = null;
	private refs = new Map<string, SnapshotElement>();

	constructor(profilePath = defaultProfilePath()) {
		this.primaryProfilePath = profilePath;
		this.profilePath = profilePath;
	}

	private async startDriver(mode: BrowserMode, lock: ProfileLock, signal: AbortSignal): Promise<void> {
		let builtDriver: WebDriver | null = null;
		try {
			throwIfAborted(signal);
			const marionettePort = await freeTcpPort();
			const options = new firefox.Options()
				.addArguments("--profile", this.profilePath, "--marionette-port", String(marionettePort), "--no-remote")
				.setPreference("browser.shell.checkDefaultBrowser", false)
				.setPreference("browser.aboutwelcome.enabled", false)
				.setPreference("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
			if (mode === "headless") options.addArguments("-headless");

			const firefoxBinary = process.env.PI_FIREFOX_BIN;
			if (firefoxBinary) {
				await access(firefoxBinary, constants.X_OK);
				options.setBinary(firefoxBinary);
			}
			const geckodriverBinary = await resolveGeckodriver(firefoxBinary, signal);
			throwIfAborted(signal);
			const service = new firefox.ServiceBuilder(geckodriverBinary);
			if (await bitwardenEnabled(this.profilePath)) service.addArguments("--allow-system-access");
			const builder = new Builder()
				.disableEnvironmentOverrides()
				.forBrowser("firefox")
				.setFirefoxOptions(options)
				.setFirefoxService(service);

			builtDriver = await builder.build();
			this.owner = await recordFirefoxOwner(this.profilePath);
			throwIfAborted(signal);
			await builtDriver.manage().setTimeouts({ implicit: 0, pageLoad: 45_000, script: 15_000 });
			throwIfAborted(signal);
			this.driver = builtDriver;
			builtDriver = null;
			this.mode = mode;
			this.refs.clear();
		} catch (error) {
			try {
				if (builtDriver) await Promise.race([builtDriver.quit().catch(() => undefined), pause(3_000)]);
				// build() can launch Firefox and then fail before returning a driver.
				if (!this.owner && await nativeLockHolder(this.profilePath) !== null) {
					this.owner = await recordFirefoxOwner(this.profilePath);
				}
				if (this.owner) await terminateOwnedFirefox(this.profilePath, this.owner);
				this.owner = null;
			} finally {
				if (this.lock === lock) {
					this.lock = null;
					await releaseProfileLock(lock);
				}
			}
			throw error;
		}
	}

	async start(mode: BrowserMode, signal?: AbortSignal): Promise<string> {
		if (this.closing) throw new Error("Firefox is closing; retry after shutdown completes.");
		if (this.normalHandoff || this.handoffWork) throw new Error("Finish manual sign-in with `handoff` before starting automation.");
		if (this.owner && !this.driver) throw new Error("Firefox shutdown is incomplete. Use close to retry.");
		if (this.driver) {
			if (this.mode !== mode) throw new Error(`Firefox is already running ${this.mode}; close it before changing mode.`);
			return this.status();
		}
		if (this.startup) throw new Error("Firefox is already starting.");
		const controller = new AbortController();
		const onAbort = () => controller.abort(signal?.reason);
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		this.startupController = controller;
		const startup = (async () => {
		let lock: ProfileLock | null = null;
		let busy: ProfileBusyError | null = null;
		for (let attempt = 0; attempt < 50; attempt++) {
			throwIfAborted(controller.signal);
			try {
				lock = await acquireProfileLock(this.profilePath);
				break;
			} catch (error) {
				if (error instanceof ProfileGuardBusyError) {
					await pause(100);
					continue;
				}
				if (error instanceof ProfileBusyError) { busy = error; break; }
				throw error;
			}
		}
		if (!lock) {
			if (!busy || this.secondaryProfilePath) throw busy ?? new Error("Firefox profile lock is still being changed; retry shortly.");
			// Another Pi process owns the primary. Clone a quiescent seed, never its live databases.
			for (let attempt = 0; attempt < 50; attempt++) {
				throwIfAborted(controller.signal);
				try {
					await access(seedPath(this.primaryProfilePath));
					break;
				} catch {
					await pause(100);
				}
			}
			const secondary = await newSecondaryProfile(this.primaryProfilePath);
			this.secondaryProfilePath = secondary;
			this.profilePath = secondary;
			lock = await acquireProfileLock(secondary);
		}
		this.lock = lock;
			try {
				await recoverOrphanedFirefox(this.profilePath, controller.signal);
				if (!this.secondaryProfilePath) {
					try {
						await refreshSeed(this.profilePath);
					} catch (error) {
						await invalidateSeed(this.profilePath);
						throw error;
					}
				}
				await this.startDriver(mode, lock, controller.signal);
			} catch (error) {
				if (this.lock === lock) {
					this.lock = null;
					await releaseProfileLock(lock);
				}
				throw error;
			}
		})();
		this.startup = startup;
		try {
			await startup;
			return [
				`Firefox started in ${mode} mode.`,
				`Profile: ${this.profilePath}`,
				"Use `handoff` for manual sign-in in normal Firefox; the same profile is retained.",
			].join("\n");
		} finally {
			signal?.removeEventListener("abort", onAbort);
			if (this.startup === startup) this.startup = null;
			if (this.startupController === controller) this.startupController = null;
		}
	}

	status(): string {
		if (this.normalHandoff) return `Manual sign-in in normal Firefox. Quit that Firefox instance, then run handoff to resume automation.\nProfile: ${this.profilePath}`;
		if (!this.driver && this.owner) return `Firefox shutdown is incomplete. Use close to retry.\nProfile: ${this.profilePath}`;
		if (!this.driver) return `Firefox is stopped.\nProfile: ${this.profilePath}`;
		return `Firefox is running in ${this.mode} mode.\nProfile: ${this.profilePath}`;
	}

	close(): Promise<string> {
		if (this.closing) return this.closing;
		const closing = this.closeInternal();
		this.closing = closing;
		void closing.finally(() => { if (this.closing === closing) this.closing = null; }).catch(() => undefined);
		return closing;
	}

	private async stopAutomation(): Promise<void> {
		const driver = this.driver;
		this.driver = null;
		this.mode = null;
		this.refs.clear();
		try {
			if (driver) await Promise.race([driver.quit(), pause(3_000)]);
		} catch {
			// A manually closed browser still requires a native-lock check.
		}
		if (this.owner) await terminateOwnedFirefox(this.profilePath, this.owner);
		if (this.lock && await nativeLockHolder(this.profilePath) !== null) {
			throw new Error("Firefox still holds its profile after shutdown; refusing to report it closed");
		}
		this.owner = null;
		if (this.lock) await clearFirefoxOwner(this.profilePath);
	}

	private async closeInternal(): Promise<string> {
		this.startupController?.abort(abortError());
		this.handoffController?.abort(abortError());
		await this.startup?.catch(() => undefined);
		await this.handoffWork?.catch(() => undefined);
		if (this.normalHandoff) {
			await this.requireManualExit();
			this.normalHandoff = null;
		}
		const lock = this.lock;
		const hadOwner = this.owner !== null;
		await this.stopAutomation();
		let seedWarning = "";
		try {
			if ((lock || hadOwner) && !this.secondaryProfilePath) {
				try {
					await refreshSeed(this.profilePath);
				} catch (error) {
					await invalidateSeed(this.profilePath);
					seedWarning = ` Login seed refresh failed: ${error instanceof Error ? error.message : String(error)}. Concurrent browsers cannot inherit logins until a successful refresh.`;
				}
			}
		} finally {
			this.lock = null;
			await releaseProfileLock(lock);
		}
		return `Firefox closed.${seedWarning}`;
	}

	private async requireManualExit(): Promise<void> {
		if (!this.normalHandoff?.exited || await nativeLockHolder(this.profilePath) !== null) {
			throw new Error("Quit normal Firefox first (Cmd+Q on Mac), then run handoff or close again. The profile remains reserved; no browser was terminated.");
		}
	}

	private async performHandoff(handoff: HandoffHandler, signal: AbortSignal, target?: string): Promise<string> {
		throwIfAborted(signal);
		if (!this.normalHandoff) {
			const driver = this.requireDriver();
			if (!this.owner || !this.lock || !this.mode) throw new Error("Firefox ownership is unavailable for handoff");
			const url = target ?? parseOpenUrl(await driver.getCurrentUrl());
			const binary = await firefoxExecutable(this.owner);
			const mode = this.mode;
			await this.stopAutomation();
			throwIfAborted(signal);
			const manual: NormalHandoff = { url, mode, exited: false, launched: false };
			this.normalHandoff = manual;
			const env = { ...process.env };
			delete env.MOZ_MARIONETTE;
			delete env.MOZ_HEADLESS;
			const child = spawn(binary, ["--profile", this.profilePath, "--no-remote", url], {
				env, detached: true, stdio: "ignore",
			});
			child.once("exit", () => { manual.exited = true; });
			await new Promise<void>((resolve, reject) => {
				child.once("spawn", () => { manual.launched = true; resolve(); });
				child.once("error", (error) => { manual.exited = true; reject(error); });
			});
			child.unref();
			await pinHandoffBrowser(this.lock, child.pid);
		} else if (target && target !== this.normalHandoff.url) {
			throw new Error("Finish the current handoff before changing its destination");
		}
		const manual = this.normalHandoff;
		if (!manual.launched) throw new Error("Normal Firefox did not start. Use close, then open and handoff again.");
		throwIfAborted(signal);
		const accepted = await handoff({
			title: "Normal Firefox sign-in",
			message: "Sign in using normal Firefox, including submitting the form. Passwords stay in Firefox. Then quit that Firefox instance (Cmd+Q on Mac, not just closing its window), return here and confirm. Automation will resume with the same profile.",
		}, signal);
		throwIfAborted(signal);
		if (!accepted) return "Handoff canceled. Normal Firefox remains yours to finish or quit. Run handoff again to resume, or quit Firefox and use close.";
		await this.requireManualExit();
		throwIfAborted(signal);
		if (!this.lock) throw new Error("Firefox profile reservation was lost during handoff");
		await pinHandoffBrowser(this.lock);
		if (!this.secondaryProfilePath) {
			try { await refreshSeed(this.profilePath); }
			catch (error) { await invalidateSeed(this.profilePath); throw error; }
		}
		throwIfAborted(signal);
		if (!this.lock) throw new Error("Firefox profile reservation was lost during handoff");
		this.normalHandoff = null;
		await this.startDriver(manual.mode, this.lock, signal);
		throwIfAborted(signal);
		await this.requireDriver().get(manual.url);
		throwIfAborted(signal);
		return "Handoff complete. Automation resumed with the same Firefox profile. Run snapshot to continue.";
	}

	private async handoffBrowser(handoff: HandoffHandler, signal?: AbortSignal, target?: string): Promise<string> {
		if (this.closing || this.handoffWork) throw new Error("Firefox is already changing ownership; retry after it completes");
		const controller = new AbortController();
		const onAbort = () => controller.abort(signal?.reason);
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		this.handoffController = controller;
		const work = this.performHandoff(handoff, controller.signal, target);
		this.handoffWork = work;
		try { return await work; }
		finally {
			signal?.removeEventListener("abort", onAbort);
			if (this.handoffWork === work) this.handoffWork = null;
			if (this.handoffController === controller) this.handoffController = null;
		}
	}

	terminateOnExit(): void {
		if (this.owner) terminateOwnedFirefoxOnExit(this.profilePath, this.owner);
	}

	async shutdown(): Promise<void> {
		this.handoffController?.abort(abortError());
		await this.handoffWork?.catch(() => undefined);
		if (this.normalHandoff && !this.normalHandoff.exited) {
			// A timer-rooted guardian outlives this extension instance. The on-disk
			// child PID also preserves the reservation if Pi exits during startup.
			const lock = this.lock;
			const manual = this.normalHandoff;
			this.lock = null;
			if (lock) {
				const guardian = guardHandoffProfile(lock, this.profilePath, () => manual.exited);
				await Promise.race([guardian, pause(100)]);
			}
			return;
		}
		await this.close();
		if (this.secondaryProfilePath && await nativeLockHolder(this.secondaryProfilePath) === null) {
			await removeSecondaryProfile(this.primaryProfilePath, this.secondaryProfilePath);
		}
	}

	private requireDriver(): WebDriver {
		if (this.normalHandoff) throw new Error("Manual sign-in is in progress. Quit normal Firefox, then use handoff to resume automation.");
		if (!this.driver) throw new Error("Firefox is not running. Use `start`, `start --headed`, or `open <url>` first.");
		return this.driver;
	}

	private requireRef(value: string): SnapshotElement {
		const ref = parseRef(value);
		const entry = this.refs.get(ref);
		if (!entry) throw new Error(`${ref} is unavailable or stale; run snapshot again.`);
		return entry;
	}

	private assertWritable(entry: SnapshotElement): void {
		if (entry.sensitive) {
			throw new Error(`${entry.ref} is a password or credential field. Use autofill with Bitwarden, or handoff.`);
		}
		if (entry.disabled) throw new Error(`${entry.ref} is disabled.`);
	}

	private async snapshot(): Promise<string> {
		const snapshot = await takeSnapshot(this.requireDriver());
		this.refs = new Map(snapshot.elements.map((entry) => [entry.ref, entry]));
		return formatSnapshot(snapshot);
	}

	private async snapshotAfterAction(): Promise<string> {
		await pause(250);
		return await this.snapshot();
	}

	async execute(command: ParsedCommand, handoff: HandoffHandler, signal?: AbortSignal): Promise<string> {
		const { name, args } = command;
		if (name === "help") {
			return [
				"Firefox web_browse commands:",
				"  start [--headed|--headless] | status | close",
				"  open <https-url> | snapshot | screenshot | back | forward | reload | wait <ms>",
				"  click @eN | fill @eN <text> | type @eN <text> | press [@eN] <key>",
				"  select @eN <option> | check @eN | uncheck @eN | autofill @eN | handoff [<https-url>]",
				"autofill focuses a field and requests Bitwarden Cmd+Shift+L in headless or headed macOS Firefox; passwords stay in Bitwarden/Firefox. Unlock and MFA may still need you.",
				"handoff opens normal Firefox for manual sign-in; quit it before confirming to resume automation.",
				"screenshot captures the current viewport as a private PNG and returns its image; visible page content is included.",
				"Direct credential entry and password values in text snapshots remain blocked; cookie/storage APIs, arbitrary JavaScript, and network bodies are not exposed.",
			].join("\n");
		}
		if (name === "status") return this.status();
		if (name === "close") return await this.close();
		if (name === "start") {
			if (args.length > 1 || (args[0] && args[0] !== "--headed" && args[0] !== "--headless")) {
				throw new Error("usage: start [--headed|--headless]");
			}
			return await this.start(requestedBrowserMode(args[0]), signal);
		}
		if (name === "open") {
			if (args.length !== 1) throw new Error("usage: open <https-url>");
			if (!this.driver) await this.start("headless", signal);
			await this.requireDriver().get(parseOpenUrl(args[0]));
			return await this.snapshot();
		}
		if (name === "snapshot") return await this.snapshot();
		if (name === "screenshot") {
			if (args.length !== 0) throw new Error("usage: screenshot");
			const image = await this.requireDriver().takeScreenshot();
			const path = join(await mkdtemp(join(tmpdir(), "pi-firefox-screenshot-")), "screenshot.png");
			await writeFile(path, Buffer.from(image, "base64"), { mode: 0o600 });
			return path;
		}
		if (name === "back" || name === "forward" || name === "reload") {
			if (args.length !== 0) throw new Error(`usage: ${name}`);
			const navigation = this.requireDriver().navigate();
			if (name === "back") await navigation.back();
			else if (name === "forward") await navigation.forward();
			else await navigation.refresh();
			return await this.snapshotAfterAction();
		}
		if (name === "wait") {
			if (args.length !== 1 || !/^\d+$/.test(args[0])) throw new Error("usage: wait <milliseconds>");
			const milliseconds = Number(args[0]);
			if (milliseconds > 600_000) throw new Error("wait is limited to 600000 milliseconds");
			await pause(milliseconds);
			return await this.snapshot();
		}
		if (name === "click") {
			if (args.length !== 1) throw new Error("usage: click @eN");
			await this.requireRef(args[0]).element.click();
			return await this.snapshotAfterAction();
		}
		if (name === "autofill") {
			if (args.length !== 1) throw new Error("usage: autofill @eN");
			const driver = this.requireDriver();
			if (!(driver instanceof firefox.Driver)) throw new Error("Bitwarden requires a local Firefox driver.");
			const entry = this.requireRef(args[0]);
			if (entry.disabled || !["input", "textarea"].includes(entry.tag) || entry.role !== "textbox") {
				throw new Error("Bitwarden autofill requires an enabled login text field.");
			}
			if (!this.owner || (await driver.getAllWindowHandles()).length !== 1) {
				throw new Error("Bitwarden autofill requires one owned Firefox window/tab.");
			}
			const expectedHandle = await driver.getWindowHandle();
			const expectedUrl = await driver.getCurrentUrl();
			const verifyTarget = async () => {
				const handles = await driver.getAllWindowHandles();
				if (handles.length !== 1 || handles[0] !== expectedHandle ||
					await driver.getWindowHandle() !== expectedHandle || await driver.getCurrentUrl() !== expectedUrl) {
					throw new Error("Bitwarden autofill target changed; take a new snapshot before retrying.");
				}
			};
			await entry.element.click();
			await verifyTarget();
			await requestBitwardenAutofill(driver, this.profilePath, this.owner, verifyTarget, () => this.close(), signal);
			return "Sent Bitwarden autofill shortcut. Bitwarden chooses the matching login; filling, submission and login outcomes are unverified. Unlock Bitwarden directly if prompted. Pi did not read credentials or request form submission.";
		}
		if (name === "fill" || name === "type") {
			if (args.length < 2) throw new Error(`usage: ${name} @eN <text>`);
			const entry = this.requireRef(args[0]);
			this.assertWritable(entry);
			if (name === "fill") await entry.element.clear();
			await entry.element.sendKeys(args.slice(1).join(" "));
			return `${name === "fill" ? "Filled" : "Typed into"} ${entry.ref}; text was not echoed.`;
		}
		if (name === "press") {
			if (args.length < 1 || args.length > 2) throw new Error("usage: press [@eN] <key>");
			const hasRef = args[0].startsWith("@e");
			const element = hasRef ? this.requireRef(args[0]).element : await this.requireDriver().switchTo().activeElement();
			const key = keyFor(requireArg(args, hasRef ? 1 : 0, "press [@eN] <key>"));
			await element.sendKeys(key);
			return await this.snapshotAfterAction();
		}
		if (name === "select") {
			if (args.length < 2) throw new Error("usage: select @eN <option>");
			const entry = this.requireRef(args[0]);
			this.assertWritable(entry);
			const wanted = args.slice(1).join(" ");
			const options = await entry.element.findElements(By.css("option"));
			for (const option of options) {
				if ((await option.getText()) === wanted || (await option.getAttribute("value")) === wanted) {
					await option.click();
					return `Selected an option in ${entry.ref}; option text was not echoed.`;
				}
			}
			throw new Error(`no matching option found in ${entry.ref}`);
		}
		if (name === "check" || name === "uncheck") {
			if (args.length !== 1) throw new Error(`usage: ${name} @eN`);
			const entry = this.requireRef(args[0]);
			this.assertWritable(entry);
			const selected = await entry.element.isSelected();
			if ((name === "check" && !selected) || (name === "uncheck" && selected)) await entry.element.click();
			return `${name === "check" ? "Checked" : "Unchecked"} ${entry.ref}.`;
		}
		if (name === "handoff") {
			if (args.length > 1) throw new Error("usage: handoff [<https-url>]");
			return await this.handoffBrowser(handoff, signal, args[0] ? parseOpenUrl(args[0]) : undefined);
		}
		throw new Error(`unknown command: ${name}. Use \`help\` for the Firefox command list.`);
	}
}
