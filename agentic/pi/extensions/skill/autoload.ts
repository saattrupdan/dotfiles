import type { ExtensionAPI, ExtensionContext, Skill } from "@earendil-works/pi-coding-agent";

import { discoverAutoloadSkills, readSkillContent } from "./discovery.ts";
import { extractPathFromPartialInput, matchingAutoloadSkills, targetPathForToolCall } from "./matchers.ts";
import { invokedCommands } from "./shell-commands.ts";
import { AUTOLOAD_TOOL_NAMES, SKILL_AUTOLOAD_EVENT, type DiscoveredSkill } from "./types.ts";

type InjectedSkill = { skill: DiscoveredSkill; content: string };

const loaded = new Set<string>();
let currentSessionId: string | undefined;

function sessionId(ctx: ExtensionContext): string {
	return ctx.sessionManager?.getSessionId() ?? "runtime";
}

function skillKey(session: string, skill: Pick<Skill, "name" | "filePath">): string {
	return `${session}\0${skill.name}\0${skill.filePath}`;
}

function syncSession(ctx: ExtensionContext): string {
	const id = sessionId(ctx);
	if (currentSessionId && currentSessionId !== id) {
		loaded.clear();
	}
	currentSessionId = id;
	return id;
}

export function alreadyLoadedForSession(ctx: ExtensionContext, skill: Pick<Skill, "name" | "filePath">): boolean {
	return loaded.has(skillKey(syncSession(ctx), skill));
}

export function markSkillLoadedForSession(ctx: ExtensionContext, skill: Pick<Skill, "name" | "filePath">): void {
	loaded.add(skillKey(syncSession(ctx), skill));
}

// The summary is the first line of every injection reason. The read/write/edit
// result renderers recognise it via `autoloadSummaryLine` (types.ts) to collapse
// the guidance, so keep the two in sync if this wording changes.
function formatInjectedSummary(skills: DiscoveredSkill[]): string {
	if (skills.length === 1) return `↪ ${skills[0].name} skill injected`;
	const names = skills.map((skill) => skill.name).join(", ");
	return `↪ ${names} skills injected`;
}

function formatInjectedSkill(skill: DiscoveredSkill, content: string): string {
	return [`<skill name="${skill.name}">`, `Skill directory: ${skill.baseDir}`, content.trimEnd(), "</skill>"].join("\n");
}

function formatAutoloadInjection(
	skills: InjectedSkill[],
	toolName: string,
	targetLabel: string,
): string {
	const summary = formatInjectedSummary(skills.map(({ skill }) => skill));
	const injected = skills.map(({ skill, content }) => formatInjectedSkill(skill, content)).join("\n\n");

	return (
		`${summary}\n\n` +
		`Relevant skill${skills.length === 1 ? "" : "s"} matched this ${toolName} call for \`${targetLabel}\`. ` +
		"The original tool call was blocked once so the full skill guidance could be injected directly below. " +
		(toolName === "bash"
			? "Read the guidance and reconsider the command before retrying; change it or do prerequisite work if needed. No explicit skill call is needed.\n\n"
			: "Retry the exact original tool call now; no explicit `skill` tool call is needed for this autoload.\n\n") +
		injected
	);
}

export function registerAutoload(pi: ExtensionAPI): void {
	const pending = new Map<string, Map<string, InjectedSkill>>();
	pi.on("session_start", async () => {
		loaded.clear();
		pending.clear();
		currentSessionId = undefined;
	});

	function prepareAutoload(ctx: ExtensionContext, toolName: string, input: unknown) {
		const command = (input as { command?: unknown } | null)?.command;
		const commands = toolName === "bash" && typeof command === "string" ? invokedCommands(command) : undefined;
		const pathTarget = toolName !== "bash" ? targetPathForToolCall(input, ctx.cwd) : undefined;
		const target = pathTarget ?? (commands?.size ? { raw: [...commands].join(", ") } : undefined);
		if (!target) return undefined;

		let matches: DiscoveredSkill[];
		try {
			const skills = discoverAutoloadSkills(ctx.cwd);
			matches = (pathTarget
				? matchingAutoloadSkills(skills, toolName, pathTarget)
				: skills.filter((skill) => !skill.disableModelInvocation && skill.autoload?.tools.includes("bash") &&
					skill.autoload.commands.some((name) => commands?.has(name)))
			).filter((skill) => !alreadyLoadedForSession(ctx, skill));
		} catch {
			return undefined;
		}

		if (matches.length === 0) return undefined;

		const injected = matches.flatMap((skill) => {
			try {
				return [{ skill, content: readSkillContent(skill) }];
			} catch {
				return [];
			}
		});

		if (injected.length === 0) return undefined;

		return { injected, target };
	}

	function markAutoloaded(ctx: ExtensionContext, injected: InjectedSkill[]): void {
		const fresh = injected.filter(({ skill }) => !alreadyLoadedForSession(ctx, skill));
		for (const { skill } of fresh) markSkillLoadedForSession(ctx, skill);
		if (fresh.length) pi.events.emit(SKILL_AUTOLOAD_EVENT, { session: sessionId(ctx), names: fresh.map(({ skill }) => skill.name) });
	}

	function queueAutoload(callId: string, injected: InjectedSkill[]): void {
		const skills = pending.get(callId) ?? new Map<string, InjectedSkill>();
		for (const item of injected) skills.set(item.skill.filePath, item);
		pending.set(callId, skills);
	}

	let earlyAutoloadInFlight = false;

	/**
	 * Handle early skill autoload from streamed tool-call arguments.
	 * This runs during message_update to detect matching skills as soon as
	 * the path is fully available, before large write/edit bodies finish streaming.
	 */
	function handleEarlyDetection(
		ctx: ExtensionContext,
		toolName: string,
		partialInput: unknown,
	): void {
		if (earlyAutoloadInFlight) return;

		const pathStr = extractPathFromPartialInput(partialInput);
		if (!pathStr || pathStr.length === 0) return;

		const prepared = prepareAutoload(ctx, toolName, { path: pathStr });
		if (!prepared) return;

		markAutoloaded(ctx, prepared.injected);
		earlyAutoloadInFlight = true;
		ctx.abort();
		pi.sendUserMessage(formatAutoloadInjection(prepared.injected, toolName, prepared.target.raw), { deliverAs: "followUp" });
		setImmediate(() => {
			earlyAutoloadInFlight = false;
		});
	}

	pi.on("message_update", (event, ctx) => {
		if (!ctx.hasUI) return;

		// Detect toolCall blocks streaming in the message.
		const content = (event.message as { content?: unknown } | undefined)?.content;
		const blocks = Array.isArray(content) ? content : undefined;
		if (!blocks || blocks.length === 0) return;

		const last = blocks[blocks.length - 1];
		if (!last || last.type !== "toolCall") return;

		const toolName = (last as { name?: string }).name;
		if (!toolName || toolName === "read" || toolName === "bash" || !AUTOLOAD_TOOL_NAMES.has(toolName)) return;

		// Try to extract path from raw streamed JSON text. Do not trust partial
		// parsed argument objects here: string fields may still be incomplete.
		const streamed = (last as { text?: unknown; arguments?: unknown }).text;
		const args = typeof streamed === "string" ? streamed : (last as { arguments?: unknown }).arguments;
		handleEarlyDetection(ctx, toolName, args);
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName === "read" || !AUTOLOAD_TOOL_NAMES.has(event.toolName)) return;
		const prepared = prepareAutoload(ctx, event.toolName, event.input);
		if (!prepared) return;
		if (event.parentToolCallId) queueAutoload(event.parentToolCallId, prepared.injected);
		else markAutoloaded(ctx, prepared.injected);
		return { block: true, reason: formatAutoloadInjection(prepared.injected, event.toolName, prepared.target.raw) };
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.toolName === "read" && !event.isError) {
			const prepared = prepareAutoload(ctx, event.toolName, event.input);
			if (prepared) queueAutoload(event.toolCallId, prepared.injected);
		}
		const queued = pending.get(event.toolCallId);
		if (!queued) return;
		pending.delete(event.toolCallId);
		const injected = [...queued.values()];
		// Nested results can be filtered by scripts. Deliver at the outermost result
		// and keep mutations gated until guidance reaches the model there.
		if (event.parentToolCallId) {
			queueAutoload(event.parentToolCallId, injected);
			return;
		}
		markAutoloaded(ctx, injected);
		const guidance = formatInjectedSummary(injected.map(({ skill }) => skill)) + "\n\n" +
			injected.map(({ skill, content }) => formatInjectedSkill(skill, content)).join("\n\n");
		return {
			content: [...event.content, { type: "text" as const, text: guidance }],
			structuredContent: event.structuredContent,
		};
	});
}
