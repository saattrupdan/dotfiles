/** Render answered questions with the same native message styles as the conversation. */
import { AssistantMessageComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, type Component } from "@earendil-works/pi-tui";

let messages = { AssistantMessageComponent, UserMessageComponent };

/** The CLI bundle has its own theme singleton; use its message classes when attached. */
export function useQuestionMessageClasses(native: typeof messages): void {
	messages = native;
}

export interface QuestionAnswer {
	question: string;
	answer: string;
}

export function answeredQuestions(details: unknown): QuestionAnswer[] {
	if (!details || typeof details !== "object" || !("questionAnswers" in details) || !Array.isArray(details.questionAnswers)) return [];
	return details.questionAnswers.filter((item): item is QuestionAnswer =>
		item && typeof item === "object" && typeof item.question === "string" && typeof item.answer === "string");
}

/** The tool shell already supplies the first message's leading separator. */
export function questionTranscript(questions: QuestionAnswer[], outputPad: number): Component {
	const transcript = new Container();
	for (const { question, answer } of questions) {
		transcript.addChild(new messages.AssistantMessageComponent({
			role: "assistant", content: [{ type: "text", text: question }],
		} as ConstructorParameters<typeof AssistantMessageComponent>[0], true, undefined, "", outputPad));
		transcript.addChild(new Spacer(1));
		transcript.addChild(new messages.UserMessageComponent(answer, undefined, outputPad));
	}
	return {
		render: (width) => {
			const [separator, ...lines] = transcript.render(width);
			// Preserve shell-integration markers carried by the removed blank separator.
			if (separator && lines.length) lines[0] = separator + lines[0];
			return lines;
		},
		invalidate: () => transcript.invalidate(),
	};
}
