import test from "node:test";
import assert from "node:assert/strict";
import {
  messageParts as parts,
  transcriptRows,
  toolState,
  statusGlyph,
  toolLabel,
  nestedToolCalls,
} from "../src/frontend/lib/tool-transcript.ts";
import type { Message } from "../src/frontend/stores/sessions.ts";
import { offlineMessages } from "../src/frontend/lib/offline-library.ts";

const annotation =
  "[Image: original 3024x4032, displayed at 1500x2000. Multiply coordinates by 2.02 to map to original image.]";
const image = { type: "image", mimeType: "image/png", data: "fixture" };

test("transcript hides internal sizing annotations next to images, not the image or prompt", () => {
  const prompt = { type: "text", text: "Describe this image." };
  for (const content of [
    [prompt, image, { type: "text", text: annotation }],
    [prompt, { type: "text", text: annotation }, image],
  ]) {
    const result = parts({ role: "user", content });
    assert.equal(result.length, 2);
    assert.equal(result[0], prompt);
    assert.equal(result[1], image);
    assert.equal(content.length, 3, "native message content is not mutated");
  }
});

test("transcript removes an SDK note appended to the prompt text", () => {
  const text =
    "Describe the attached image.\n<!-- pi-remote-command:c2d90aba-4820-494b-978d-1991e3e820cf -->";
  const original = { type: "text", text: `${text}\n${annotation}` };
  const result = parts({ role: "user", content: [original, image] });
  assert.equal(result[0]?.text, text);
  assert.equal(result[1], image);
  assert.equal(original.text, `${text}\n${annotation}`);
});

test("transcript preserves ordinary text, even when it discusses image annotations", () => {
  for (const text of [
    annotation,
    `What does ${annotation} mean?`,
    "[Image: original painting by the artist]",
  ]) {
    assert.equal(parts({ role: "user", content: text })[0]?.text, text);
    const content = [{ type: "text", text }, image];
    if (text !== annotation)
      assert.equal(parts({ role: "user", content })[0]?.text, text);
  }
});

test("transcript preserves sizing text that is not an adjacent generated image block", () => {
  const caption = { type: "text", text: annotation };
  const content = [caption, { type: "text", text: "Quoted metadata." }, image];
  assert.equal(parts({ role: "user", content })[0], caption);
});

const codeCall = (id = "code") => ({
  type: "toolCall",
  id,
  name: "codemode",
  arguments: {
    description: "Inspecting call details",
    code: 'text("retained output");',
  },
});

test("background results are expandable status rows in live, saved and offline transcripts", () => {
  for (const isError of [false, true, undefined]) {
    const completion: Message = { role: "custom", customType: "background:complete", display: true,
      timestamp: 100, isError, toolDisplay: (isError === undefined ? "⋯" : isError ? "✗" : "✓") + " Background: Run checks",
      content: "Background job pi-job-fixture finished.\nFULL_BACKGROUND_OUTPUT" };
    for (const message of [completion, JSON.parse(JSON.stringify(completion)), ...offlineMessages([completion])]) {
      const rows = transcriptRows([message]);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.kind, "tool");
      if (rows[0]!.kind !== "tool") continue;
      assert.equal(toolLabel(rows[0]), "Background: Run checks");
      assert.equal(toolState(rows[0]), isError === undefined ? "running" : isError ? "error" : "success");
      assert.match(String(rows[0].result?.content), /FULL_BACKGROUND_OUTPUT/);
    }
  }
});

test("tools retain submitted order and interleaved text when parallel results arrive in reverse", () => {
  const assistant: Message = {
    role: "assistant",
    content: [
      { type: "text", text: "Before" },
      codeCall(),
      { type: "text", text: "Between" },
      { type: "toolCall", id: "read", name: "read", arguments: { path: "source.ts" } },
      { type: "thinking", thinking: "Thinking" },
      { type: "text", text: "After" },
    ],
  };
  const pending = transcriptRows([assistant]);
  const completed = transcriptRows([
    assistant,
    { role: "toolResult", toolCallId: "read", toolName: "read", content: "file" },
    {
      role: "toolResult",
      toolCallId: "code",
      toolName: "codemode",
      content: "retained output",
    },
  ]);
  assert.deepEqual(
    completed.map((row) => row.kind),
    ["message", "tool", "message", "tool", "thinking", "message"],
  );
  assert.deepEqual(
    completed.map((row) => row.key),
    pending.map((row) => row.key),
  );
  assert.deepEqual(
    completed.filter((row) => row.kind === "tool").map((row) => row.name),
    ["codemode", "read"],
  );
  assert.deepEqual(
    completed
      .filter((row) => row.kind === "message")
      .map((row) => parts(row.message)[0]?.text),
    ["Before", "Between", "After"],
  );
});

test("one-line labels prefer the submitted description and use actual result state", () => {
  const pending = transcriptRows([{ role: "assistant", content: [codeCall()] }])[0]!;
  assert.equal(pending.kind, "tool");
  if (pending.kind !== "tool") return;
  assert.equal(toolLabel(pending), "Inspecting call details");
  assert.equal(statusGlyph(toolState(pending)), "⋯");
  assert.equal(
    statusGlyph(
      toolState({
        ...pending,
        result: { isError: false },
        display: "✗ misleading text",
      }),
    ),
    "✓",
  );
  assert.equal(
    statusGlyph(
      toolState({
        ...pending,
        result: { isError: true },
        display: "✓ misleading text",
      }),
    ),
    "✗",
  );
  assert.equal(toolLabel({ ...pending, args: undefined, display: "✓" }), "codemode");
});

test("result-only windows have useful arguments and native labels without a prior call cache", () => {
  const rows = transcriptRows([
    {
      role: "toolResult",
      toolName: "codemode",
      toolCallId: "orphan",
      remoteToolArguments: codeCall().arguments,
      toolDisplay: "✓ Inspecting call details",
      content: "output",
    },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, "tool");
  if (rows[0]!.kind === "tool") {
    assert.equal(toolLabel(rows[0]), "Inspecting call details");
    assert.deepEqual(rows[0].args, codeCall().arguments);
  }
});

test("expanded detail keeps every retained nested call, native arguments and model calls", () => {
  const calls = Array.from({ length: 12 }, (_, i) => ({
    id: `code/${i}`,
    name: "read",
    arguments: { path: `source-${i}.ts` },
    status: i === 3 ? "error" : "ok",
    error: i === 3 ? "missing" : undefined,
  }));
  calls.push({
    id: "code/0/1",
    name: "search",
    arguments: { path: "descendant" },
    status: "ok",
    error: undefined,
  });
  const output: Message = {
    role: "toolResult",
    nestedCalls: { calls, complete: false },
    details: {
      calls: [
        { id: "code/0", name: "read", args: "short preview", status: "ok" },
        {
          id: "model",
          name: "models.classify",
          args: "classification preview",
          status: "ok",
          cost: 0.001,
        },
      ],
    },
  };
  const detail = nestedToolCalls(output);
  assert.equal(detail.calls.length, 14);
  assert.equal(detail.calls[0]?.args, JSON.stringify({ path: "source-0.ts" }, null, 2));
  assert.equal(detail.calls[0]?.preview, false);
  assert.equal(detail.calls.find((call) => call.id === "code/3")?.error, "missing");
  assert.equal(
    detail.calls.find((call) => call.name === "models.classify")?.cost,
    0.001,
  );
  assert.equal(detail.incomplete, true);
  assert.equal(nestedToolCalls({ role: "toolResult" }).unavailable, true);
  assert.equal(nestedToolCalls({ details: { calls: [] } }).unavailable, false);
});

test("offline copies retain text-only submitted code and nested detail without arbitrary metadata or images", () => {
  const output: Message = {
    role: "toolResult",
    toolName: "codemode",
    toolCallId: "code",
    remoteToolArguments: codeCall().arguments,
    content: "retained output",
    nestedCalls: {
      complete: true,
      calls: [
        {
          id: "read",
          name: "read",
          status: "ok",
          arguments: {
            path: "image.png",
            image: { type: "image", data: "PRIVATE_BYTES" },
          },
          unexpected: "PRIVATE_METADATA",
        },
      ],
    },
    details: {
      calls: [
        {
          id: "read",
          name: "read",
          args: "read preview",
          status: "ok",
          unexpected: "PRIVATE_METADATA",
        },
      ],
      other: "PRIVATE_METADATA",
    },
  };
  const copy = offlineMessages([output])[0]!;
  assert.equal(nestedToolCalls(copy).calls.length, 1);
  assert.deepEqual(copy.remoteToolArguments, codeCall().arguments);
  assert.doesNotMatch(JSON.stringify(copy), /PRIVATE_BYTES|PRIVATE_METADATA/);
  assert.match(nestedToolCalls(copy).calls[0]!.args!, /image.png/);
});

test("interleaved model calls retain their position relative to tools and native descendants", () => {
  const result: Message = {
    nestedCalls: {
      complete: true,
      calls: [
        { id: "first", name: "read", status: "ok" },
        { id: "child", name: "search", status: "ok" },
        { id: "last", name: "write", status: "ok" },
      ],
    },
    details: {
      calls: [
        { id: "before", name: "models.classify", status: "ok" },
        { id: "first", name: "read", status: "ok" },
        { id: "between", name: "models.classify", status: "ok" },
        { id: "last", name: "write", status: "ok" },
        { id: "after", name: "models.classify", status: "ok" },
      ],
    },
  };
  const ids = nestedToolCalls(result).calls.map((call) => call.id);
  assert.equal(ids.length, 6);
  assert(ids.indexOf("before") < ids.indexOf("first"));
  assert(
    ids.indexOf("first") < ids.indexOf("between") &&
      ids.indexOf("between") < ids.indexOf("last"),
  );
  assert(ids.indexOf("last") < ids.indexOf("after"));
  assert(
    ids.indexOf("first") < ids.indexOf("child") &&
      ids.indexOf("child") < ids.indexOf("last"),
  );
});
