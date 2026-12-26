import { markGuard } from "../_remote_bridge/guards.ts";
/**
 * File Protection Extension for Pi
 *
 * Provides strong file protection against accidental or malicious deletion:
 * - Intercepts destructive bash commands (rm, mv, dd, etc.)
 * Configuration (settings.json):
 * ```json
 * {
 *   "fileProtection": {
 *     "enabled": true,
 *     "autoSnapshot": true,
 *     "blockCriticalCommands": true
 *   }
 * }
 * ```
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

/**
 * Run a command with a timeout. Uses exec's own timeout so the child is killed
 * and no timer outlives the call — the previous Promise.race left a pending
 * timeout per call, which kept the event loop alive for up to 8 s after pi
 * wanted to exit.
 *
 * Everything goes through a no-shell spawn rather than exec. Two reasons:
 * agent-authored text must never be interpolated into a shell command line
 * (`$(...)` in an inspected command used to execute here, outside the tool
 * call), and the timeout must reach the grandchild. The old helper put no
 * timeout on `exec` at all and merely abandoned the promise, so a stalled
 * `tmutil localsnapshot` kept running as an orphan — two of them were left
 * wedged in the volume-snapshot metadata. The child is detached into its own
 * process group and killed with the group, because file-protector spawns tmutil
 * itself and a signal to file-protector alone would orphan exactly that process.
 */
const execFileAsync = (file: string, args: string[], timeoutMs = 8000) =>
	new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
		const child = childProcess.spawn(file, args, {
			detached: true,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		child.stdout?.on('data', (chunk) => { stdout += chunk; });
		child.stderr?.on('data', (chunk) => { stderr += chunk; });
		const timer = setTimeout(() => {
			try {
				process.kill(-(child.pid as number), 'SIGKILL');
			} catch {
				/* already gone */
			}
		}, timeoutMs);
		timer.unref?.();
		child.once('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once('close', (code) => {
			clearTimeout(timer);
			if (code === 0) resolve({ stdout, stderr });
			else reject(Object.assign(new Error(`${file} exited with code ${code}`), { stdout, stderr }));
		});
	});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE_PROTECTOR_PATH = path.join(__dirname, 'file-protector/.build/debug/file-protector');

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

interface FileProtectionConfig {
	enabled: boolean;
	autoSnapshot: boolean;
	blockCriticalCommands: boolean;
}

export default function (pi: ExtensionAPI, overrides: { checkSafety?: (command: string) => Promise<{ safe: boolean; reason?: string }> } = {}) {
	/** Resolved once: tmutil is not going to appear mid-session. */
	let systemSupport: Promise<{ supported: boolean; reason?: string }> | null = null;
	let config: FileProtectionConfig = {
		enabled: true,
		autoSnapshot: true,
		blockCriticalCommands: true,
	};

	/**
	 * Load configuration from settings
	 */
	function loadConfig() {
		try {
			const settingsPath = path.join(os.homedir(), '.pi/agent/settings.json');
			if (fs.existsSync(settingsPath)) {
				const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
				if (settings.fileProtection) {
					config = { ...config, ...settings.fileProtection };
				}
			}
		} catch {
			// Use defaults on error
		}
	}

	/**
	 * Check if macOS with APFS support
	 */
	async function checkSystemSupport(): Promise<{ supported: boolean; reason?: string }> {
		if (!systemSupport) {
			systemSupport = (async (): Promise<{ supported: boolean; reason?: string }> => {
				if (os.platform() !== 'darwin') {
					return { supported: false, reason: 'File protection requires macOS' };
				}

				if (!fs.existsSync('/usr/bin/tmutil')) {
					return { supported: false, reason: 'tmutil not available' };
				}
				return { supported: true };
			})();
		}
		return systemSupport;
	}

	/**
	 * List available snapshots
	 */
	async function listSnapshots(): Promise<string[]> {
		try {
			const { stdout } = await execFileAsync(FILE_PROTECTOR_PATH, ['list-snapshots']);
			// Extract JSON line from output (tmutil may prepend NOTE messages)
			const jsonLine = stdout.trim().split('\n').find(line => line.startsWith('{'));
			if (!jsonLine) return [];
			const result = JSON.parse(jsonLine);
			return result.snapshots || [];
		} catch {
			return [];
		}
	}

	/**
	 * Check if a command is dangerous
	 */
	async function checkCommandSafety(command: string): Promise<{
		safe: boolean;
		severity: 'none' | 'low' | 'medium' | 'high' | 'critical';
		reason?: string;
	}> {
		try {
			const { stdout } = await execFileAsync(FILE_PROTECTOR_PATH, ['check-command', command]);
			// Extract JSON line from output (tmutil may prepend NOTE messages)
			const jsonLine = stdout.trim().split('\n').find(line => line.startsWith('{'));
			if (!jsonLine) return { safe: true, severity: 'none' };
			const result = JSON.parse(jsonLine);

			// The runner answers with booleans (`"critical":true`), not arrays, so
			// `result.critical.length` was always undefined and these reasons were dead
			// code — every block reported the generic "Blocked destructive command".
			if (result.critical) {
				return { safe: false, severity: 'critical', reason: 'Critical pattern detected' };
			}
			if (result.high) {
				return { safe: false, severity: 'high', reason: 'High-risk pattern detected' };
			}
			if (result.medium) {
				return { safe: true, severity: 'medium', reason: 'Medium-risk pattern - proceed with caution' };
			}
			if (result.shouldBlock) {
				return { safe: false, severity: 'high', reason: 'Blocked destructive command' };
			}

			return { safe: true, severity: 'none' };
		} catch (err) {
			// Fail-secure: if we can't check, block the command. Name the reason so a
			// lockout is diagnosable — an unreadable runner response and a missing
			// binary look identical otherwise.
			return { safe: false, severity: 'high', reason: `Safety check unavailable - command blocked (${errorMessage(err)})` };
		}
	}

	// Load config
	loadConfig();

	pi.on('agent_start', (_event, ctx) => {
		if (config.enabled && config.autoSnapshot && ctx.hasUI) void refreshSnapshots(ctx);
	});

	async function refreshSnapshots(ctx: ExtensionContext) {
		const system = await checkSystemSupport();
		if (!system.supported) return;
		try {
			const { stdout } = await execFileAsync(FILE_PROTECTOR_PATH, ['scheduled-snapshot']);
			if (JSON.parse(stdout).status !== 'success') throw new Error('Snapshot schedule unavailable');
		} catch {
			ctx.ui.notify('Automatic snapshot maintenance failed', 'warning');
		}
	}

	// Intercept bash tool calls to check for dangerous commands
	pi.on('tool_call', async (event, _ctx) => {
		if (!config.enabled || !config.blockCriticalCommands || event.toolName !== 'bash') return;
		const command = (event.input as { command?: unknown }).command;
		if (typeof command !== 'string' || !command) return;
		if (command.includes('\0')) return { block: true, reason: 'Invalid command: literal NUL bytes cannot be passed to bash.' };
		if (!overrides.checkSafety) {
			const supported = await checkSystemSupport();
			if (!supported.supported) return;
		}
		const result = await (overrides.checkSafety ?? checkCommandSafety)(command);
		if (!result.safe) return { block: true, reason: result.reason ?? 'Blocked destructive command.' };
	});

	// Register slash command for file protection control
	pi.registerCommand('protect', {
		description: 'Control file protection and snapshots',
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const subcommand = args.trim().split(/\s+/)[0] || 'status';

			switch (subcommand) {
				case 'status': {
					const systemCheck = await checkSystemSupport();
					const snapshots = await listSnapshots();
					const message = [
						'**File Protection Status**',
						`- Enabled: ${config.enabled}`,
						`- Auto-snapshot: ${config.autoSnapshot}`,
						`- Block critical commands: ${config.blockCriticalCommands}`,
						`- System support: ${systemCheck.supported ? '✅' : '❌'}${systemCheck.reason ? ` (${systemCheck.reason})` : ''}`,
						`- Recent snapshots: ${snapshots.length > 0 ? snapshots.slice(-5).join(', ') : 'None'}`,
					].join('\n');
					ctx.ui.notify(message, 'info');
					break;
				}

				case 'on':
					config.enabled = true;
					ctx.ui.notify('File protection enabled', 'info');
					break;

				case 'off':
					config.enabled = false;
					ctx.ui.notify('File protection disabled', 'info');
					break;

				case 'snapshots': {
					const snapshots = await listSnapshots();
					if (snapshots.length > 0) {
						ctx.ui.notify(`Snapshots:\n${snapshots.map(s => `- ${s}`).join('\n')}`, 'info');
					} else {
						ctx.ui.notify('No snapshots found', 'info');
					}
					break;
				}

				case 'rollback':
					ctx.ui.notify('Rollback unavailable. Use Time Machine to recover files.', 'warning');
					break;

				case 'snapshot':
					try {
						const { stdout } = await execFileAsync(FILE_PROTECTOR_PATH, ['manual-snapshot']);
						const { snapshotName } = JSON.parse(stdout);
						if (snapshotName) {
							ctx.ui.notify(`Snapshot created: ${snapshotName}`, 'info');
						} else {
							ctx.ui.notify('Snapshot failed', 'warning');
						}
					} catch (error) {
						ctx.ui.notify(`Snapshot failed: ${errorMessage(error)}`, 'error');
					}
					break;

				default:
					ctx.ui.notify('Usage: /protect [status|on|off|snapshots|snapshot]', 'warning');
			}
		},
	});

	markGuard("file-protection");
}
