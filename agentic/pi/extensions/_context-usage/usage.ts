import { calculateContextTokens, estimateTokens, type ExtensionContext, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";

export function displayedContextUsage(ctx: ExtensionContext, pi: Pick<ExtensionAPI, "getSettings" | "getActiveTools" | "getAllTools">) {
	const native = ctx.getContextUsage();
	if (!native) return native;
	if (native.tokens === null) return native;
	const projection = ctx.sessionManager.buildSessionProjection();
	if (!projection.messages.some(message => message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted" && calculateContextTokens(message.usage) > 0)) return { ...native, tokens: 0, percent: 0 };
	if (pi.getSettings().codemode?.mode !== "only") return native;
	const active = new Set(pi.getActiveTools());
	if (!active.has("codemode")) return native;
	const hidden = new Set(pi.getAllTools().filter(tool => active.has(tool.name) && tool.name !== "codemode" && (tool.exposure === "direct" || tool.exposure === "codemode")).map(tool => tool.name));
	if (hidden.size === 0) return native;
	const branch = ctx.sessionManager.getBranch();
	const entryIndices = new Map(branch.map((entry, index) => [entry.id, index]));
	let lastInvalidation = -1;
	for (let index = 0; index < branch.length; index++) {
		if (branch[index].type === "context_edit" || branch[index].type === "compaction") lastInvalidation = index;
	}
	const messages = projection.messages.map(message => {
		if (message.role !== "system") return message;
		const { toolsAdded, toolsRemoved, ...rest } = message;
		const added = toolsAdded?.filter(tool => !hidden.has(tool.name)) ?? [];
		const removed = toolsRemoved?.filter(tool => !hidden.has(tool.name)) ?? [];
		return { ...rest, ...(added.length ? { toolsAdded: added } : {}), ...(removed.length ? { toolsRemoved: removed } : {}) };
	});
	let usageIndex = -1;
	let tokens = 0;
	let index = 0;
	for (const entry of projection.entries) {
		const validEntry = (entryIndices.get(entry.sourceEntry.id) ?? -1) > lastInvalidation;
		for (const message of entry.messages) {
			if (validEntry && message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted" && calculateContextTokens(message.usage) > 0) {
				usageIndex = index;
				tokens = calculateContextTokens(message.usage);
			}
			index++;
		}
	}
	if (usageIndex >= 0) {
		for (const message of messages.slice(usageIndex + 1)) tokens += estimateTokens(message);
	} else {
		const system = getCurrentSystemMessage(messages);
		tokens = system ? estimateTokens(system) : 0;
		for (const message of messages) {
			if (message.role !== "system") tokens += estimateTokens(message);
		}
	}
	return { ...native, tokens, percent: tokens / native.contextWindow * 100 };
}
