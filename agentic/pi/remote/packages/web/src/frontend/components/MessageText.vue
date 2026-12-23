<script setup lang="ts">
import { computed } from "vue";
import DOMPurify from "dompurify";
import { marked } from "marked";
const props = defineProps<{ text: string; offline?: boolean }>();
const html = computed(() =>
  DOMPurify.sanitize(
    marked.parse(
      props.text.replace(/<!-- pi-remote-command:[0-9a-f-]{36} -->\n?/g, ""),
      {
        async: false,
      },
    ),
    {
      FORBID_TAGS: [
        "script",
        "style",
        "iframe",
        "form",
        "input",
        "button",
        ...(props.offline ? ["img", "svg", "video", "audio", "source", "object"] : []),
      ],
      FORBID_ATTR: ["style"],
    },
  ),
);
</script>
<template>
  <div v-html="html" />
</template>
