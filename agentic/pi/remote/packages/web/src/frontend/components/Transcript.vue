<script setup lang="ts">
import { computed, ref, watch } from "vue";
import Icon from "./Icon.vue";
import MessageText from "./MessageText.vue";
import { messageReceipt, receiptLabel } from "../lib/receipts.ts";
import type { ToolProgress } from "../../../../../../extensions/_tool-display/block-types.ts";
import type { Message } from "../stores/sessions.ts";
import {
  messageParts,
  transcriptRows,
  toolState,
  statusGlyph,
  toolLabel,
  nestedToolCalls,
  type ToolRow,
} from "../lib/tool-transcript.ts";
const props = defineProps<{
  messages: Message[];
  offline?: boolean;
  streaming?: Message;
  toolsExpanded?: boolean;
  thinkingExpanded?: boolean;
  statuses?: Record<string, string>;
  toolProgress?: Record<string, ToolProgress>;
}>();
const parts = messageParts;
const rows = computed(() =>
  transcriptRows(props.messages, props.streaming, props.toolProgress),
);
const expansion = ref<Record<string, boolean>>({});
watch(
  () => props.toolsExpanded,
  () => {
    expansion.value = {};
  },
);
function expanded(row: ToolRow) {
  return expansion.value[row.key] ?? !!props.toolsExpanded;
}
function toggle(row: ToolRow) {
  expansion.value[row.key] = !expanded(row);
}
function submittedCode(row: ToolRow) {
  if (row.name !== "codemode") return;
  if (typeof row.args === "string") return row.args;
  if (!row.args || typeof row.args !== "object") return;
  const args = row.args as Record<string, unknown>;
  const code = args.code ?? args.script;
  return typeof code === "string" ? code : undefined;
}
function preview(row: ToolRow) {
  return (row.display?.split("\n").slice(1) ?? []).map((text, index) => ({
    text,
    style: row.styles?.[index + 1] ?? "plain",
  }));
}
</script>
<template>
  <div
    class="transcript"
    aria-live="polite"
  >
    <template
      v-for="row in rows"
      :key="row.key"
    >
      <article
        v-if="row.kind === 'tool'"
        class="tool-entry"
        :class="{
          shell: ['bash', 'powershell'].includes(row.name),
          edit: row.name === 'edit',
        }"
        :data-history-row="row.key"
      >
        <button
          type="button"
          class="tool-summary"
          :aria-expanded="expanded(row)"
          :aria-controls="`tool-output-${encodeURIComponent(row.key)}`"
          :aria-label="`${expanded(row) ? 'Collapse' : 'Expand'} tool output: ${toolLabel(row)} (${toolState(row)})`"
          :title="toolLabel(row)"
          @click="toggle(row)"
        >
          <span
            :class="['tool-state', toolState(row)]"
            aria-hidden="true"
            >{{ statusGlyph(toolState(row)) }}</span
          >
          <span class="tool-name">{{ toolLabel(row) }}</span>
        </button>
        <div
          v-if="expanded(row)"
          :id="`tool-output-${encodeURIComponent(row.key)}`"
          class="tool-output"
        >
          <pre
            v-if="submittedCode(row) !== undefined"
            class="submitted-code"
            >{{ submittedCode(row) }}</pre>
          <pre v-else-if="row.args !== undefined">{{
            JSON.stringify(row.args, null, 2)
          }}</pre>
          <div
            v-if="preview(row).length"
            class="tool-preview"
            :class="{ error: row.result?.isError }"
          >
            <span
              v-for="(line, index) in preview(row)"
              :key="index"
              :class="['tool-line', line.style]"
              >{{ line.text || "​" }}</span
            >
          </div>
          <section
            v-if="nestedToolCalls(row.result).calls.length"
            class="nested-calls"
          >
            <h4>Calls</h4>
            <ol>
              <li
                v-for="call in nestedToolCalls(row.result).calls"
                :key="call.id"
                :data-call-id="call.id"
              >
                <span
                  :class="[
                    'tool-state',
                    { error: ['error', 'cancelled'].includes(call.status) },
                  ]"
                  >{{ statusGlyph(call.status) }}</span
                >
                <code>{{ call.name }}</code>
                <span
                  v-if="call.durationMs !== undefined"
                  class="muted call-meta"
                >
                  {{ call.durationMs }} ms</span
                >
                <span
                  v-if="call.cost !== undefined"
                  class="muted call-meta"
                >
                  · ${{ call.cost }}</span
                >
                <span
                  v-if="call.preview && call.args"
                  class="muted call-meta"
                >
                  · arguments preview</span
                >
                <pre v-if="call.args !== undefined">{{ call.args }}</pre>
                <p
                  v-else
                  class="muted"
                >
                  Arguments were not retained.
                </p>
                <pre
                  v-if="call.error"
                  class="error"
                  >{{ call.error }}</pre>
              </li>
            </ol>
          </section>
          <p
            v-if="nestedToolCalls(row.result).incomplete"
            class="muted"
          >
            Some nested call details were not retained in this session.
          </p>
          <p
            v-else-if="
              row.name === 'codemode' && nestedToolCalls(row.result).unavailable
            "
            class="muted"
          >
            Nested call details were not recorded for this result.
          </p>
          <template v-if="row.result">
            <div
              v-for="(part, p) in parts(row.result)"
              :key="p"
            >
              <img
                v-if="
                  part.type === 'image' &&
                  ['image/png', 'image/jpeg', 'image/webp'].includes(
                    part.mimeType || '',
                  )
                "
                :src="`data:${part.mimeType};base64,${part.data}`"
                alt="Tool output image"
              />
              <pre
                v-else-if="part.text && ['codemode', 'background'].includes(row.name)"
                >{{ part.text }}</pre>
              <MessageText
                v-else-if="part.text"
                :text="part.text"
                :offline="offline"
              />
            </div>
          </template>
          <p
            v-else-if="!preview(row).length"
            class="muted"
          >
            Waiting for tool output…
          </p>
        </div>
      </article>
      <div
        v-else-if="row.kind === 'thinking'"
        v-show="thinkingExpanded"
        class="thinking"
        :data-history-row="row.key"
      >
        {{ row.text }}
      </div>
      <article
        v-else-if="row.kind === 'message'"
        :class="['message', row.message.role]"
        :data-history-row="row.key"
      >
        <template
          v-for="(part, p) in parts(row.message)"
          :key="p"
        >
          <img
            v-if="
              part.type === 'image' &&
              ['image/png', 'image/jpeg', 'image/webp'].includes(part.mimeType || '')
            "
            :src="`data:${part.mimeType};base64,${part.data}`"
            alt="Conversation image"
          />
          <MessageText
            v-else-if="part.text"
            class="markdown"
            :text="part.text"
            :offline="offline"
          />
        </template>
        <span
          v-if="messageReceipt(row.message, statuses ?? {})"
          class="receipt"
          role="status"
          :aria-label="receiptLabel(messageReceipt(row.message, statuses ?? {})!)"
          :title="receiptLabel(messageReceipt(row.message, statuses ?? {})!)"
        >
          <span
            v-if="
              ['rejected', 'delivery_unknown'].includes(
                messageReceipt(row.message, statuses ?? {})!,
              )
            "
            >!</span
          >
          <Icon
            v-else
            :name="
              messageReceipt(row.message, statuses ?? {}) === 'received'
                ? 'check'
                : 'spinner'
            "
          />
        </span>
      </article>
    </template>
    <p
      v-if="!messages.length && !streaming"
      class="muted"
    >
      A fresh conversation. What are we working on?
    </p>
  </div>
</template>
<style scoped>
.message {
  background: var(--panel);
  padding: 10px 13px;
  border-radius: 3px 14px 14px 14px;
  margin: 8px auto 8px 0;
  width: fit-content;
  max-width: 94%;
  min-width: 40px;
  font-size: 16px;
  line-height: 1.46;
  overflow-wrap: anywhere;
}
.message.user {
  background: var(--outgoing);
  border-radius: 14px 14px 3px 14px;
  margin-left: auto;
  margin-right: 0;
  max-width: 88%;
}
.message:not(.user):not(.assistant) {
  background: transparent;
  margin: 12px auto;
  color: var(--muted);
  font-size: 13px;
}
.receipt {
  display: flex;
  justify-content: end;
  color: #a6c9c2;
  margin: 3px 0 -2px;
}
.receipt :deep(svg) {
  width: 16px;
  height: 16px;
}
.message.assistant {
  border-radius: 5px 18px 18px;
}
.markdown {
  overflow-x: auto;
}
.markdown :deep(pre) {
  background: var(--bg);
}
.markdown :deep(a) {
  color: var(--mint);
}
.markdown :deep(ul),
.markdown :deep(ol) {
  padding-inline-start: 1.35em;
}
.markdown :deep(blockquote) {
  margin-inline: 0;
  padding-left: 12px;
  border-left: 3px solid var(--mint);
}
.tool-entry {
  font-size: 13px;
  background: none;
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
}
.tool-summary {
  display: flex;
  align-items: center;
  color: var(--muted);
  gap: 7px;
  width: 100%;
  min-width: 0;
  min-height: 32px;
  padding: 2px 8px;
  border: 0;
  border-radius: 0;
  text-align: left;
  font-size: 13px;
  line-height: 1.6;
}
.tool-summary::after {
  content: "";
  width: 6px;
  height: 6px;
  border-right: 1.5px solid;
  border-bottom: 1.5px solid;
  transform: rotate(45deg);
  flex: none;
  margin-left: auto;
}
.tool-summary[aria-expanded="true"]::after {
  transform: rotate(225deg);
}
.tool-state {
  flex: none;
  color: var(--muted);
}
.tool-state.success {
  color: #8fdbab;
}
.tool-state.error {
  color: #ffb5a8;
}
.tool-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.tool-preview {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  margin: 5px 0;
  font-size: 13px;
  color: var(--muted);
}
.tool-line {
  display: block;
}
.tool-line.command {
  color: #e9edef;
  font-family: ui-monospace, monospace;
}
.shell .tool-preview,
.edit .tool-preview {
  font-family: ui-monospace, monospace;
}
.shell .tool-preview {
  margin-top: 0;
}
.tool-line.added {
  color: #8fdbab;
  background: #25d36612;
}
.tool-line.removed {
  color: #ffb5a8;
  background: #ff6b6b12;
}
.tool-preview :deep(svg) {
  width: 14px;
  height: 14px;
  align-self: center;
}
.tool-output {
  font-size: 13px;
  overflow-wrap: anywhere;
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  padding: 2px 0 10px 20px;
}
.tool-output :deep(pre) {
  max-width: 100%;
}
.nested-calls h4 {
  margin: 8px 0;
  font-weight: 500;
}
.nested-calls ol {
  list-style: none;
  padding: 0;
  margin: 0;
}
.nested-calls li {
  margin: 6px 0;
}
.nested-calls .tool-state {
  margin-right: 7px;
}
.call-meta {
  margin-left: 6px;
}
.thinking {
  white-space: pre-wrap;
  margin: 12px 0;
  font-size: 12px;
  color: var(--muted);
}
.markdown :deep(> :first-child) {
  margin-top: 0;
}
.markdown :deep(> :last-child) {
  margin-bottom: 0;
}
.transcript {
  padding: 6px 0;
}
</style>
