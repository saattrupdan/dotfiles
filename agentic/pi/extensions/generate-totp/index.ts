import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { interactiveQueue } from "../_interactive_queue/queue.ts";

const parameters = Type.Object({
	name: Type.Optional(Type.String({ minLength: 1, description: "Saved key name to generate, or the name to add/replace when refreshing a single account." })),
	list: Type.Optional(Type.Boolean({ description: "List saved key names instead of generating a code." })),
	refresh_secret: Type.Optional(Type.Boolean({ description: "Import QR screenshots into macOS Keychain with automatic embedded account names and local save/replace confirmation." })),
	screenshots: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Local QR screenshot paths for refresh_secret only. Omit to open a local file picker. Pass paths, never image contents or decoded secrets." })),
});

const helper = fileURLToPath(new URL("./totp.py", import.meta.url));
const failure = "TOTP operation failed. Check the key name, readable QR screenshots (all Google export batch images), and macOS Keychain access. A named refresh must contain exactly one account. No diagnostic details are exposed.";

export default function generateTotp(pi: ExtensionAPI, overrides: { platform?: string; remote?: boolean } = {}) {
	const platform = overrides.platform ?? process.platform;
	const remote = overrides.remote ?? Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
	const lifecycle = new AbortController();
	pi.on("session_shutdown", () => lifecycle.abort());
	pi.registerTool({
		name: "generate_totp",
		exposure: "codemode",
		label: "Generate TOTP",
		description: "Generate the current TOTP code for a saved key name using macOS Keychain. Use list:true to list names. Use refresh_secret:true with optional local screenshot paths to import standard TOTP or Google Authenticator export QRs. A local file picker opens if paths are omitted. Optional name assigns a single imported account; otherwise key names are automatically derived from embedded service/account labels, with numeric suffixes for duplicates and one local review/save confirmation. Adding or replacing secrets always requires local confirmation. QR contents and long-lived secrets never enter tool output; generated one-time codes do enter the conversation. Requires macOS, uv, and an interactive local Pi session for refresh. Existing private_totp.py Keychain entries are reused.",
		promptSnippet: "Generate a current TOTP by key name, list names, or privately refresh secrets from local QR screenshots.",
		promptGuidelines: ["Use generate_totp with name for a current code, or list:true to discover names. Never read or upload TOTP QR screenshots or extract their secrets into the conversation. For imports, pass only local paths with refresh_secret:true; embedded account labels supply key names automatically, and the user reviews names and confirms saving/replacements in one local dialogue."],
		parameters,
		executionMode: "sequential",
		async execute(_id, params, signal, _onUpdate, ctx) {
			const error = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true, details: undefined });
			if (platform !== "darwin") return error("TOTP storage requires macOS Keychain.");
			const listing = params.list === true;
			const refreshing = params.refresh_secret === true;
			if ((listing && (params.name !== undefined || refreshing || params.screenshots !== undefined)) ||
				(params.screenshots !== undefined && !refreshing) ||
				(!listing && !refreshing && !params.name) ||
				(params.name !== undefined && !/^[A-Za-z0-9_-]+$/.test(params.name)))
				return error("Provide name to generate, list:true alone to list, or refresh_secret:true with optional name and screenshot paths. Names use letters, digits, - or _.");
			if (refreshing && (!ctx.hasUI || remote))
				return error("Refreshing TOTP secrets needs an interactive Pi session running locally on your Mac. You can also run the helper yourself with --refresh-secret.");
			const combined = AbortSignal.any([lifecycle.signal, ...(signal ? [signal] : [])]);
			try {
				const args = ["run", "--quiet", "--script", helper];
				if (listing) args.push("--list");
				if (refreshing) {
					args.push("--refresh-secret");
					for (const screenshot of params.screenshots ?? []) {
						if (!screenshot.trim()) return error("Screenshot paths must not be empty.");
						const expanded = screenshot.startsWith("~/") ? path.join(homedir(), screenshot.slice(2)) : screenshot;
						args.push("--screenshot", path.resolve(ctx.cwd, expanded));
					}
				}
				if (params.name) args.push("--", params.name);
				const run = async (active: AbortSignal) => {
					active.throwIfAborted();
					const result = await pi.exec("uv", args, { cwd: ctx.cwd, signal: active, timeout: refreshing ? 600_000 : 120_000, maxBuffer: 65_536 });
					active.throwIfAborted();
					if (result.code !== 0 || result.killed) return error(failure);
					const value: unknown = JSON.parse(result.stdout);
					if (!value || typeof value !== "object") return error(failure);
					const output = value as Record<string, unknown>;
					const names = output.names;
					const validNames = Array.isArray(names) && names.every(name => typeof name === "string" && /^[A-Za-z0-9_-]+$/.test(name));
					let text: string;
					if (listing && output.status === "listed" && validNames) text = names.length ? names.join("\n") : "No saved TOTP keys.";
					else if (refreshing && output.status === "saved" && validNames && names.length) text = `Saved TOTP keys: ${names.join(", ")}. Secrets remain in macOS Keychain.`;
					else if (refreshing && output.status === "cancelled") text = "TOTP refresh cancelled. Nothing saved.";
					else if (!listing && !refreshing && output.status === "generated" && output.name === params.name &&
						typeof output.code === "string" && /^(?:\d{6}|\d{8})$/.test(output.code) &&
						typeof output.valid_for === "number" && Number.isInteger(output.valid_for) && output.valid_for > 0)
						text = `${output.code} (valid for about ${output.valid_for}s)`;
					else return error(failure);
					return { content: [{ type: "text" as const, text }], details: undefined };
				};
				return refreshing ? await interactiveQueue.run(run, combined) : await run(combined);
			} catch {
				return error(combined.aborted ? "TOTP operation cancelled. If cancellation happened during saving, list the keys to check the outcome before retrying." : failure);
			}
		},
	});
}
