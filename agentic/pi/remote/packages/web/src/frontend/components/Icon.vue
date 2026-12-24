<script setup lang="ts">
defineProps<{ name: string }>();
const paths: Record<string, string> = {
  phone:
    "M7 2h10a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1ZM11 18h2",
  bell: "M18 8a6 6 0 0 0-12 0c0 7-3 7-3 8h18c0-1-3-1-3-8M10 20h4",
  exit: "M10 4H4v16h6m4-13 5 5-5 5m-5-5h12",
  connection:
    "m3 3 18 18M2 8.5a16 16 0 0 1 3-2m4-2a16 16 0 0 1 13 4M5 12a11 11 0 0 1 4-2m5 0a11 11 0 0 1 5 2M8.5 15.5a5 5 0 0 1 7 0M12 19h.01",
  back: "m15 5-7 7 7 7",
  down: "m5 10 7 7 7-7M12 17V4",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
  compose:
    "M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M10 11l9-9 3 3-9 9-4 1Z",
  send: "M3 4l18 8-18 8 2-8-2-8Zm2 8h9",
  image:
    "M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM3 16l6-6 5 5 3-3 4 4M8 7h.01",
  folder: "M3 6h7l2 2h9v12H3ZM3 6V4h7l2 2h9v2",
  chevron: "m9 5 7 7-7 7",
  sliders: "M4 7h4m4 0h8M4 17h8m4 0h4M8 4v6m8 4v6",
  tools: "M8 7 3 12l5 5m8-10 5 5-5 5m-3-13-2 16",
  brain:
    "M12 5C8 1 4 4 5 7c-4 1-4 6-1 7-1 4 3 7 6 5l2 2 2-2c3 2 7-1 6-5 3-1 3-6-1-7 1-3-3-6-7-2Zm0 0v16",
  pencil: "M4 16 17 3l4 4L8 20l-5 1ZM14 6l4 4",
  model: "m12 2 9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v10",
  server: "M4 4h16v6H4zM4 14h16v6H4zM7 7h1M7 17h1",
  compact: "M3 9h6V3M21 9h-6V3M3 15h6v6M21 15h-6v6M3 3l6 6m6 0 6-6M3 21l6-6m6 0 6 6",
  power: "M12 2v10M6.5 5.5a9 9 0 1 0 11 0",
  jobs: "M10 5 8 2m6 3 2-3M9 9a3.2 3.2 0 1 1 6 0M8 15C1 18 0 7 5 8q2 0 4 3m7 4c7 3 8-8 3-7q-2 0-4 3M12 9c-6 0-6 10 0 12 6-2 6-12 0-12Zm-4 4h8m-8 4h8m-4 4v1",
  stop: "M6 6h12v12H6Z",
  plus: "M12 4v16M4 12h16",
  bookmark: "M6 3h12v18l-6-4-6 4Z",
  check: "m5 12 4 4L19 6",
  close: "m6 6 12 12M6 18 18 6",
  spinner: "M12 3a9 9 0 1 0 9 9",
};
</script>
<template>
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    :class="{ spinning: name === 'spinner' }"
  >
    <path :d="paths[name] || paths.folder" />
  </svg>
</template>
<style scoped>
svg {
  width: 22px;
  height: 22px;
  flex-shrink: 0;
}
.spinning {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .spinning {
    animation: none;
  }
}
</style>
