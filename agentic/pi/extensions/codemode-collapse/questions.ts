/** Preserve full question exchanges, even when scripts do not print their tool results. */
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { QuestionAnswer } from "../_tool-display/question-transcript.ts";

export function captureQuestionAnswers<T extends ToolDefinition>(tool: T): T {
	return {
		...tool,
		async execute(id, args, signal, onUpdate, ctx) {
			const questionAnswers: QuestionAnswer[] = [];
			const enrich = (result: AgentToolResult<unknown>): AgentToolResult<unknown> => questionAnswers.length ? {
				...result,
				details: { ...(result.details && typeof result.details === "object" ? result.details : {}),
					questionAnswers: questionAnswers.map((item) => ({ ...item })) },
			} : result;
			const context = ctx && Object.create(ctx, {
				executeTool: { value: async (...params: Parameters<typeof ctx.executeTool>) => {
					const outcome = await ctx.executeTool(...params);
					const details = outcome.result.details;
					if (params[0] === "question" && !outcome.isError && details && typeof details === "object"
						&& "question" in details && typeof details.question === "string"
						&& "answer" in details && typeof details.answer === "string") {
						questionAnswers.push({ question: details.question, answer: details.answer });
					}
					return outcome;
				} },
			}) as typeof ctx;
			return enrich(await tool.execute(id, args, signal, onUpdate && ((result) => onUpdate(enrich(result))), context));
		},
	};
}
