import type {
  ToolLineStyle,
  ToolProgress,
} from "../../../../../../extensions/_tool-display/block-types.ts";
import type { Message } from "../stores/sessions.ts";

export interface ToolRow {
  kind: "tool";
  key: string;
  name: string;
  result?: Message;
  args?: unknown;
  display?: string;
  styles?: ToolLineStyle[];
}
export type TranscriptRow =
  | ToolRow
  | { kind: "message"; key: string; message: Message }
  | { kind: "thinking"; key: string; text: string };

/** Keep generated image sizing notes out of the conversation without changing messages. */
export function messageParts(m: Message) {
  const content =
    typeof m.content === "string"
      ? [{ type: "text", text: m.content }]
      : (m.content ?? []);
  const sizing = new RegExp(
    "(^|\\r?\\n)\\[Image: original \\d+x\\d+, displayed at \\d+x\\d+\\. " +
      "Multiply coordinates by \\d+(?:\\.\\d+)? to map to original image\\.\\]$",
  );
  return content.flatMap((part, index) => {
    if (
      part.type !== "text" ||
      ![content[index - 1], content[index + 1]].some(
        (neighbor) => neighbor?.type === "image",
      )
    )
      return [part];
    let text = part.text ?? "";
    while (sizing.test(text)) text = text.replace(sizing, "");
    if (text === part.text) return [part];
    return text.trim() ? [{ ...part, text }] : [];
  });
}

const identities = new WeakMap<Message, number>();
let identity = 0;
function messageKey(message: Message) {
  if (typeof message.remoteHistoryKey === "string") return message.remoteHistoryKey;
  if (!identities.has(message)) identities.set(message, ++identity);
  return `live:${identities.get(message)}`;
}

/** Pair results at their submitted call positions, preserving text/tool/thinking order. */
export function transcriptRows(
  messages: Message[],
  streaming?: Message,
  progress: Record<string, ToolProgress> = {},
): TranscriptRow[] {
  const all = [...messages, ...(streaming ? [streaming] : [])];
  const calls = new Map<string, ReturnType<typeof messageParts>[number]>();
  const results = new Map<string, Message>();
  for (const message of all) {
    if (message.role === "toolResult" && message.toolCallId)
      results.set(message.toolCallId, message);
    if (message.role === "assistant")
      for (const part of messageParts(message))
        if (part.type === "toolCall" && part.id) calls.set(part.id, part);
  }
  const rows: TranscriptRow[] = [],
    emitted = new Set<string>();
  function tool(
    id: string | undefined,
    base: string,
    call?: ReturnType<typeof messageParts>[number],
    result?: Message,
  ) {
    const key = id ? `tool:${id}` : base;
    if (emitted.has(key)) return;
    emitted.add(key);
    const partial = id ? progress[id] : undefined;
    rows.push({
      kind: "tool",
      key,
      name: call?.name || result?.toolName || "tool",
      result,
      args: call?.arguments ?? result?.remoteToolArguments,
      display: result
        ? result.toolDisplay
        : (partial?.toolDisplay ?? call?.toolDisplay),
      styles: result
        ? result.toolDisplayStyles
        : (partial?.toolDisplayStyles ?? call?.toolDisplayStyles),
    });
  }
  for (const message of all) {
    if (
      message.role === "system" ||
      (message.role === "custom" && message.display !== true)
    )
      continue;
    const base = messageKey(message);
    if (message.role === "custom" && ["background:complete", "background:progress"].includes(message.customType ?? "")) {
      rows.push({ kind: "tool", key: `${base}:background`, name: "background", result: message,
        display: message.toolDisplay ?? "Background job", styles: message.toolDisplayStyles });
      continue;
    }
    if (message.role === "toolResult") {
      if (!message.toolCallId || !calls.has(message.toolCallId))
        tool(message.toolCallId, base, undefined, message);
      continue;
    }
    let normal: ReturnType<typeof messageParts> = [];
    let chunk = 0;
    const flush = () => {
      if (normal.length)
        rows.push({
          kind: "message",
          key: `${base}:message:${chunk++}`,
          message: { ...message, content: normal },
        });
      normal = [];
    };
    for (const [index, part] of messageParts(message).entries()) {
      if (part.type === "thinking" || part.type === "toolCall") {
        flush();
        if (part.type === "thinking")
          rows.push({
            kind: "thinking",
            key: `${base}:thinking:${index}`,
            text: part.thinking || "",
          });
        else tool(part.id, `${base}:tool:${index}`, part, results.get(part.id ?? ""));
      } else normal.push(part);
    }
    flush();
  }
  return rows;
}

export function toolState(row: ToolRow): "running" | "success" | "error" {
  if (row.name === "background" && typeof row.result?.isError !== "boolean") return "running";
  return row.result ? (row.result.isError ? "error" : "success") : "running";
}
export function statusGlyph(status: string): string {
  return status === "success" || status === "ok"
    ? "✓"
    : ["error", "cancelled"].includes(status)
      ? "✗"
      : "⋯";
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
export function toolLabel(row: ToolRow): string {
  const description =
    record(row.args) && row.name === "codemode" ? row.args.description : undefined;
  const lines = row.display?.trim().split("\n") ?? [];
  const native =
    lines[0] === row.name
      ? (lines.find((line) => /^[✓✗] /u.test(line)) ?? lines[0])
      : lines[0];
  return (
    (typeof description === "string" && description.trim()
      ? description
      : native || row.name
    )
      .replace(/^[✓✗⋯]\s*/u, "")
      .replace(/\s+/g, " ")
      .trim() || row.name
  );
}

export interface NestedCall {
  id: string;
  name: string;
  args?: string;
  preview: boolean;
  status: string;
  error?: string;
  durationMs?: number;
  cost?: number;
}
/** Native history has bounded arguments; codemode details also contain model calls and previews. */
export function nestedToolCalls(result?: Message): {
  calls: NestedCall[];
  incomplete: boolean;
  unavailable: boolean;
} {
  const native = record(result?.nestedCalls) ? result.nestedCalls : undefined;
  const details = record(result?.details) ? result.details : undefined;
  const calls = new Map<string, NestedCall>();
  for (const [index, call] of (Array.isArray(native?.calls)
    ? native.calls
    : []
  ).entries()) {
    if (!record(call) || typeof call.name !== "string") continue;
    const id = typeof call.id === "string" ? call.id : `native:${index}`;
    calls.set(id, {
      id,
      name: call.name,
      args:
        call.arguments === undefined
          ? undefined
          : JSON.stringify(call.arguments, null, 2),
      preview: false,
      status: typeof call.status === "string" ? call.status : "unfinished",
      error: typeof call.error === "string" ? call.error : undefined,
      durationMs: typeof call.durationMs === "number" ? call.durationMs : undefined,
    });
  }
  const nativeOrder = [...calls.keys()],
    detailOrder: string[] = [];
  for (const [index, call] of (Array.isArray(details?.calls)
    ? details.calls
    : []
  ).entries()) {
    if (!record(call) || typeof call.name !== "string") continue;
    const id = typeof call.id === "string" ? call.id : `detail:${index}`;
    detailOrder.push(id);
    const previous = calls.get(id);
    calls.set(id, {
      id,
      name: call.name,
      args: previous?.args ?? (typeof call.args === "string" ? call.args : undefined),
      preview: previous?.args === undefined,
      status:
        previous?.status ??
        (typeof call.status === "string" ? call.status : "unfinished"),
      error:
        previous?.error ?? (typeof call.error === "string" ? call.error : undefined),
      durationMs:
        previous?.durationMs ??
        (typeof call.durationMs === "number" ? call.durationMs : undefined),
      cost: typeof call.cost === "number" ? call.cost : undefined,
    });
  }
  // Shared IDs anchor the two recorded sequences; descendants stay in native order.
  const order: string[] = [];
  let nextNative = 0;
  for (const id of detailOrder) {
    const position = nativeOrder.indexOf(id, nextNative);
    if (position >= 0) {
      order.push(...nativeOrder.slice(nextNative, position + 1));
      nextNative = position + 1;
    } else if (!nativeOrder.includes(id)) order.push(id);
  }
  order.push(...nativeOrder.slice(nextNative));
  return {
    calls: [...new Set(order)].map((id) => calls.get(id)!),
    incomplete: native?.complete === false,
    unavailable: !!result && !native && !Array.isArray(details?.calls),
  };
}
