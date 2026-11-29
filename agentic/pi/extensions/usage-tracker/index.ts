/** Forward-only skill/tool metadata collection and an offline /usage dashboard. */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { incognitoRequested, isIncognito } from "../_incognito_state/state.js";
import { SKILL_AUTOLOAD_EVENT } from "../skill/types.ts";
import { renderDashboard } from "./dashboard.ts";
import { createJournal, identifyProject } from "./store.ts";

const AGENTS = new Set(["main", "planner", "builder", "explorer", "reviewer"]);

export default function (pi: ExtensionAPI): void {
	const agent = process.env.PI_USAGE_AGENT ?? (process.env.PI_SUBAGENT_CHILD === "1" ? "unknown" : "main");
	const directory = path.join(getAgentDir(), "usage-tracker");
	const journal = createJournal(directory);
	const inventories = new Map<string, string>();
	const offered = new Map<string, string[]>();
	const projects = new Map<string, ReturnType<typeof identifyProject>>();
	let current: ExtensionContext | undefined;
	let warned = false;

	function eligible(ctx: ExtensionContext): boolean {
		return AGENTS.has(agent) && process.env.PI_SUBAGENT_PRIVATE !== "1" &&
			!isIncognito(ctx.sessionManager) &&
			!(incognitoRequested() && ctx.sessionManager.getSessionFile() === undefined) &&
			!(process.env.PI_SUBAGENT_CHILD === "1" && process.env.PI_INCOGNITO_MODE === "1");
	}

	function safely(ctx: ExtensionContext, action: () => void): void {
		try { action(); } catch {
			if (!warned) ctx.ui.notify("Usage tracking could not write local metadata. Check the usage-tracker directory permissions.", "warning");
			warned = true;
		}
	}

	function base(ctx: ExtensionContext) {
		let project = projects.get(ctx.cwd);
		if (!project) { project = identifyProject(ctx.cwd); projects.set(ctx.cwd, project); }
		return { id: randomUUID(), time: Date.now(), session: ctx.sessionManager.getSessionId(), agent, project };
	}

	function inventory(ctx: ExtensionContext, names?: string[]): void {
		current = ctx;
		if (!eligible(ctx)) return;
		safely(ctx, () => {
			const session = ctx.sessionManager.getSessionId();
			if (names) offered.set(session, [...names].sort());
			const skills = offered.get(session) ?? [];
			const record = base(ctx);
			const key = `${record.session}/${record.project.id}`;
			const signature = `${new Date(record.time).toISOString().slice(0, 10)}:${JSON.stringify(skills)}`;
			if (inventories.get(key) === signature) return;
			journal.append({ ...record, kind: "inventory", skills });
			inventories.set(key, signature);
		});
	}

	// /incognito selects persistence after session_start; wait for an actual run before writing.
	pi.on("session_start", (_event, ctx) => { current = ctx; });
	pi.on("before_agent_start", (event, ctx) => inventory(ctx, event.systemPromptOptions.skills.map((skill) => skill.name)));
	pi.on("agent_start", (_event, ctx) => inventory(ctx));
	pi.on("tool_execution_start", (event, ctx) => {
		if (!eligible(ctx)) return;
		inventory(ctx);
		safely(ctx, () => journal.append({ ...base(ctx), kind: "tool-start", call: event.toolCallId,
			name: event.toolName, parent: event.parentToolCallId }));
	});
	pi.on("tool_execution_end", (event, ctx) => {
		if (!eligible(ctx)) return;
		safely(ctx, () => {
			journal.append({ ...base(ctx), kind: "tool-end", call: event.toolCallId, name: event.toolName,
				parent: event.parentToolCallId, error: event.isError,
				duration: event.durationMs !== undefined && Number.isFinite(event.durationMs) ? Math.max(0, event.durationMs) : undefined });
			// The skill tool returns this metadata only when the skill was read successfully.
			const name = event.toolName === "skill" && !event.isError ? event.result?.details?.name : undefined;
			if (typeof name === "string") journal.append({ ...base(ctx), id: `${ctx.sessionManager.getSessionId()}/${event.toolCallId}/skill`,
				kind: "skill", name, source: "explicit" });
		});
	});
	pi.events.on(SKILL_AUTOLOAD_EVENT, (payload: unknown) => {
		const data = payload as { session?: string; names?: string[] } | undefined;
		const ctx = current;
		if (!ctx || !eligible(ctx) || data?.session !== ctx.sessionManager.getSessionId() || !Array.isArray(data.names)) return;
		safely(ctx, () => {
			for (const name of data.names!) {
				if (typeof name === "string") journal.append({ ...base(ctx), kind: "skill", name, source: "automatic" });
			}
		});
	});

	pi.registerCommand("usage", {
		description: "Generate a local skills/tools dashboard with plots; 'open' also opens it in your browser.",
		async handler(args, ctx) {
			if (args.trim() && args.trim() !== "open") {
				ctx.ui.notify("Use /usage or /usage open.", "info");
				return;
			}
			try {
				inventory(ctx, ctx.getSystemPromptOptions().skills?.map((skill) => skill.name) ?? []);
				const { records, skipped } = journal.read();
				const file = path.join(directory, "dashboard.html");
				fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
				fs.chmodSync(directory, 0o700);
				// Atomic replacement keeps snapshots private even when a previous file exists.
				const temporary = path.join(directory, `${randomUUID()}.html`);
				fs.writeFileSync(temporary, renderDashboard(records, Date.now(), skipped), { mode: 0o600 });
				fs.renameSync(temporary, file);
				const url = pathToFileURL(file).href;
				ctx.ui.notify(`Usage dashboard (${records.length} metadata records): ${url}`, "info");
				if (args.trim() === "open") {
					const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
					const result = await pi.exec(command, [url]);
					if (result.code !== 0) ctx.ui.notify(`Open the dashboard manually: ${url}`, "warning");
				}
			} catch { ctx.ui.notify("Could not generate the usage dashboard. Check the usage-tracker directory permissions.", "error"); }
		},
	});
}
