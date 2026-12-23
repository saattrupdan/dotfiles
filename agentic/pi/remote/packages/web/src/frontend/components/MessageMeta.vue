<script lang="ts">
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});
</script>
<script setup lang="ts">
import { computed } from "vue";
import { receiptLabel } from "../lib/receipts.ts";
import Icon from "./Icon.vue";
const props = defineProps<{ timestamp?: number; receipt?: string }>();
const time = computed(() => {
  if (typeof props.timestamp !== "number") return undefined;
  const date = new Date(props.timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  return { label: clock.format(date), iso: date.toISOString() };
});
</script>
<template>
  <span
    v-if="time || receipt"
    class="message-meta"
  >
    <time
      v-if="time"
      :datetime="time.iso"
      >{{ time.label }}</time
    >
    <span
      v-if="receipt"
      class="receipt"
      role="status"
      :aria-label="receiptLabel(receipt)"
      :title="receiptLabel(receipt)"
    >
      <span v-if="['rejected', 'delivery_unknown'].includes(receipt)">!</span>
      <Icon
        v-else
        :name="receipt === 'received' ? 'check' : 'spinner'"
      />
    </span>
  </span>
</template>
<style scoped>
.message-meta {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  color: var(--muted);
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  margin-inline-start: auto;
}
.user .message-meta,
.outgoing-message .message-meta {
  color: #b3d8cd;
}
.receipt {
  display: flex;
}
.receipt :deep(svg) {
  width: 16px;
  height: 16px;
}
</style>
