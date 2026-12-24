<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useAuth } from "../stores/auth.ts";
import { useSessions } from "../stores/sessions.ts";
import { useOffline } from "../stores/offline.ts";
import { messageParts } from "../lib/tool-transcript.ts";
import Transcript from "../components/Transcript.vue";
import LoadingIndicator from "../components/LoadingIndicator.vue";
import { isUntitled } from "../lib/conversation-name.ts";
import Icon from "../components/Icon.vue";
import MessageMeta from "../components/MessageMeta.vue";
import { remoteCommandId } from "../lib/receipts.ts";
import type { Command } from "../../../../protocol/src/index.ts";
import {
  phoneActionName,
  availableCommands,
  composerCommand,
  matchingCommands,
  slashQuery,
} from "../lib/slash-commands.ts";
const toolsExpanded = ref(false),
  thinkingExpanded = ref(false);
let disposed = false;
const content = ref<HTMLElement>();
const options = ref<HTMLElement>();
const composer = ref<HTMLElement>();
const historyPane = ref<HTMLElement>();
const historyBody = ref<HTMLElement>();
const composerHeight = ref(80);
let scrollFrame: number | undefined;
let resize: ResizeObserver | undefined;
let resizeFrame: number | undefined;
const route = useRoute();
const router = useRouter();
const auth = useAuth();
const store = useSessions();
const offline = useOffline();
const id = computed(() => String(route.params.id));
watch(
  () => store.isHidden(id.value),
  (hidden) => {
    if (hidden) void router.replace("/");
  },
);
const copy = computed(() => offline.copies.find((s) => s.sessionId === id.value));
const session = computed(() =>
  (offline.active ? offline.sessions : store.sessions).find(
    (s) => s.sessionId === id.value,
  ),
);
const jobs = computed(() => (offline.active ? [] : (session.value?.runningJobs ?? [])));
const jobsOpen = ref(false);
watch(
  [id, () => jobs.value.length, () => auth.visible],
  ([target, count, visible], [previous]) => {
    if (target !== previous || !count || !visible) jobsOpen.value = false;
  },
);
const messages = computed(() =>
  offline.active ? (copy.value?.messages ?? []) : (store.messages[id.value] ?? []),
);
const question = computed(() =>
  offline.active ? undefined : (store.prompt[id.value] ?? session.value?.prompt),
);
const recoveryReason = computed(
  () =>
    session.value?.controlBlockedReason ??
    {
      laptop_restart_required:
        "Exit all pre-update Pi sessions on your laptop, then reopen Pi once.",
      laptop_activation_required: "Enable laptop phone control on your Mac to connect.",
      owner_not_connected:
        "Pi is still open on your laptop. Waiting for it to reconnect.",
      ambiguous_session_id:
        "This history has a duplicate session ID. Resolve it on your laptop.",
    }[session.value?.recoveryBlockedReason ?? ""],
);
const outgoing = computed(() =>
  Object.entries(offline.active ? {} : store.outgoing).filter(
    ([commandId, message]) =>
      message.sessionId === id.value &&
      !(store.messages[id.value] ?? []).some(
        (native) => remoteCommandId(native) === commandId,
      ),
  ),
);
const warnings = computed(() =>
  Object.entries(offline.active ? {} : store.statuses).filter(
    ([commandId, status]) =>
      store.commandSessions[commandId] === id.value &&
      store.reloads[id.value]?.id !== commandId &&
      ["delivery_unknown", "rejected"].includes(status),
  ),
);
const error = ref("");
const sending = ref(false);
const acting = ref(false);
const uploading = ref(false);
const loadError = ref("");
const images = ref<string[]>([]);
const previews = ref<string[]>([]);
const photoPicker = ref<HTMLInputElement>();
function removeImage(index: number) {
  URL.revokeObjectURL(previews.value[index]!);
  previews.value.splice(index, 1);
  images.value.splice(index, 1);
}
const answer = ref("");
const multi = ref<string[]>([]);
const provider = ref("");
const model = ref("");
const availableModels = computed(() => {
  const models = [...(session.value?.availableModels ?? [])];
  const [currentProvider, ...parts] = (session.value?.model ?? "").split("/");
  const currentModel = parts.join("/");
  if (
    currentProvider &&
    currentModel &&
    !models.some(
      (item) => item.provider === currentProvider && item.id === currentModel,
    )
  )
    models.push({ provider: currentProvider, id: currentModel, name: currentModel });
  return models;
});
const providers = computed(() =>
  [...new Set(availableModels.value.map((item) => item.provider))].sort(),
);
const providerModels = computed(() =>
  availableModels.value.filter((item) => item.provider === provider.value),
);
watch(providerModels, (models) => {
  if (!models.some((item) => item.id === model.value))
    model.value = models[0]?.id ?? "";
});
const name = ref("");
const now = ref(Date.now());
const reload = computed(() => (offline.active ? undefined : store.reloads[id.value]));
const reloading = computed(
  () =>
    !!reload.value &&
    !reload.value.finished &&
    now.value - reload.value.started < 30000,
);
const reloadNotice = computed(() => {
  const current = reload.value;
  if (!current) return;
  if (reloading.value) return "Reloading…";
  if (!current.finished) return "Reload unconfirmed. Check Pi on your Mac.";
  if (store.statuses[current.id] === "persisted")
    return now.value - current.finished < 3500 ? "Pi reloaded" : undefined;
  return now.value - current.finished < 10000
    ? "Reload failed. Check for a draft or running work on your Mac."
    : undefined;
});
const draft = computed({
  get: () => store.drafts[id.value] ?? "",
  set: (value) => (store.drafts[id.value] = value),
});
watch(
  () => question.value?.id,
  () => {
    answer.value = "";
    multi.value = [];
  },
);
const time = setInterval(() => (now.value = Date.now()), 1000);
let following = true;
const showLatest = ref(false);
let latestTimer: ReturnType<typeof setTimeout> | undefined;
function hideLatest() {
  clearTimeout(latestTimer);
  latestTimer = undefined;
  showLatest.value = false;
}
function updateLatest() {
  if (following || atBottom()) return hideLatest();
  if (showLatest.value || latestTimer !== undefined) return;
  latestTimer = setTimeout(() => {
    latestTimer = undefined;
    showLatest.value = !following && !atBottom();
  }, 200);
}
function jumpToLatest() {
  hideLatest();
  following = true;
  upwardIntent = false;
  heldAnchor = undefined;
  scrollBottom();
}
const opening = ref(true);
const paging = ref(false);
let pagingOperation = 0;
const page = computed(() =>
  offline.active ? undefined : store.historyPages[id.value],
);
let upwardIntent = false;
let lastScroll = 0;
let lastHeight = 0;
let touchY = 0;
type Anchor = { key: string; offset: number };
let heldAnchor: Anchor | undefined;
let prependAnchor: Anchor | undefined;
function captureAnchor(): Anchor | undefined {
  const rows = content.value?.querySelectorAll<HTMLElement>("[data-history-row]");
  for (const row of rows ?? []) {
    const box = row.getBoundingClientRect();
    if (box.height > 0 && box.bottom > 130 && box.top < window.innerHeight)
      return { key: row.dataset.historyRow!, offset: box.top };
  }
}
function restoreAnchor(anchor?: Anchor) {
  if (!anchor) return;
  const row = [
    ...(content.value?.querySelectorAll<HTMLElement>("[data-history-row]") ?? []),
  ].find((row) => row.dataset.historyRow === anchor.key);
  if (row)
    historyPane.value?.scrollBy({
      top: row.getBoundingClientRect().top - anchor.offset,
      behavior: "instant",
    });
}
async function older() {
  if (
    paging.value ||
    opening.value ||
    !page.value?.older ||
    !auth.unlocked ||
    !auth.visible
  )
    return;
  const target = id.value;
  const expected = loadGeneration;
  const operation = ++pagingOperation;
  stopFollowing();
  paging.value = true;
  prependAnchor = undefined;
  try {
    await store.loadOlder(target);
    await nextTick();
    if (!disposed && expected === loadGeneration && target === id.value && !following) {
      restoreAnchor(prependAnchor);
      heldAnchor = captureAnchor();
    }
  } catch (e) {
    if (!disposed) error.value = (e as Error).message;
  } finally {
    if (operation === pagingOperation) {
      paging.value = false;
      if (following) scrollBottom();
    }
  }
  requestAnimationFrame(() => {
    if (!disposed && target === id.value) maybeOlder();
  });
}
function maybeOlder() {
  if (
    upwardIntent &&
    (historyPane.value?.scrollTop ?? 0) <
      (historyPane.value?.clientHeight ?? 0) * 1.5 &&
    !page.value?.error
  )
    void older();
}
watch(
  () => store.messages[id.value],
  (next, previous) => {
    if (paging.value && previous?.length && next?.[0] !== previous[0])
      prependAnchor = captureAnchor();
  },
  { flush: "pre" },
);
const composerInput = ref<HTMLTextAreaElement>();
const inputSurface = ref<HTMLElement>();
const commandMenu = ref<HTMLElement>();
const composerFocused = ref(false);
const commandsDismissed = ref(false);
const activeCommand = ref(0);
const commands = computed(() => availableCommands(session.value?.capabilities ?? []));
const commandMatches = computed(() => matchingCommands(draft.value, commands.value));
const commandsVisible = computed(
  () =>
    composerFocused.value &&
    !sending.value &&
    !commandsDismissed.value &&
    slashQuery(draft.value) !== undefined,
);
watch([draft, id, commandMatches], () => {
  commandsDismissed.value = false;
  activeCommand.value = commandMatches.value.findIndex((command) => command.supported);
});
watch(activeCommand, async () => {
  await nextTick();
  const menu = commandMenu.value;
  const row = menu?.children[activeCommand.value] as HTMLElement | undefined;
  if (!menu || !row) return;
  if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop;
  else if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight)
    menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight;
});
function chooseCommand(index: number) {
  const command = commandMatches.value[index];
  if (!command?.supported) return;
  draft.value = `/${command.name} `;
  composerInput.value?.focus();
}
function composerKeydown(event: KeyboardEvent) {
  if (
    !commandsVisible.value ||
    event.isComposing ||
    event.shiftKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey
  )
    return;
  if (event.key === "Escape") {
    event.preventDefault();
    commandsDismissed.value = true;
  } else if (["ArrowDown", "ArrowUp"].includes(event.key)) {
    event.preventDefault();
    const available = commandMatches.value
      .map((command, index) => (command.supported ? index : -1))
      .filter((index) => index >= 0);
    if (!available.length) return;
    const step = event.key === "ArrowDown" ? 1 : -1;
    const current = available.indexOf(activeCommand.value);
    activeCommand.value =
      available[(current + step + available.length) % available.length]!;
  } else if (["Enter", "Tab"].includes(event.key) && activeCommand.value >= 0) {
    event.preventDefault();
    chooseCommand(activeCommand.value);
  }
}
let loadGeneration = 0;
function atBottom() {
  const pane = historyPane.value;
  return !pane || pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
}
function stopFollowing() {
  following = false;
  if (scrollFrame !== undefined) {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = undefined;
  }
}
function userScroll(event?: Event) {
  if (
    event?.target instanceof Element &&
    event.target.closest(".composer, .conversation-settings")
  )
    return;
  heldAnchor = undefined;
  if (event?.type === "wheel" && (!(event instanceof WheelEvent) || event.deltaY < 0)) {
    stopFollowing();
    upwardIntent = true;
    maybeOlder();
  }
  if (
    typeof TouchEvent !== "undefined" &&
    event instanceof TouchEvent &&
    event.touches[0]
  )
    touchY = event.touches[0].clientY;
}
function touchMoved(event: TouchEvent) {
  if (
    event.target instanceof Element &&
    event.target.closest(".composer, .conversation-settings")
  )
    return;
  if (event.touches[0] && event.touches[0].clientY - touchY > 1) {
    stopFollowing();
    upwardIntent = true;
    maybeOlder();
  }
}
function keyScrolled(event: KeyboardEvent) {
  if (
    !["ArrowUp", "PageUp", "Home"].includes(event.key) ||
    (event.target instanceof Element &&
      event.target.closest(
        "input,textarea,select,[contenteditable=true],.conversation-settings",
      ))
  )
    return;
  stopFollowing();
  upwardIntent = true;
  maybeOlder();
}
function scrolled() {
  const pane = historyPane.value;
  if (!pane) return;
  const height = pane.scrollHeight - pane.clientHeight;
  // Layout-driven scroll events must not replace the reader's anchor.
  const layoutChanged = height !== lastHeight;
  const moved = Math.abs(pane.scrollTop - lastScroll) > 2;
  if (
    !opening.value &&
    !paging.value &&
    !layoutChanged &&
    scrollFrame === undefined &&
    pane.scrollTop < lastScroll - 2 &&
    !atBottom() &&
    !composerFocused.value &&
    !question.value
  ) {
    stopFollowing();
    upwardIntent = true;
  }
  lastScroll = pane.scrollTop;
  lastHeight = height;
  if (composerFocused.value && following && !atBottom()) scrollBottom(true);
  if (!paging.value && atBottom()) {
    following = true;
    upwardIntent = false;
    heldAnchor = undefined;
    // Focus and layout shifts are not reader gestures.
  } else if (upwardIntent && !paging.value && !layoutChanged && moved) {
    following = false;
    heldAnchor = captureAnchor();
  }
  updateLatest();
  maybeOlder();
}
function scrollBottom(smooth = composerFocused.value) {
  if (!following || scrollFrame !== undefined) return;
  const animate =
    smooth &&
    !opening.value &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const start = performance.now();
  const pane = historyPane.value;
  if (!pane) return;
  const from = pane.scrollTop;
  const step = (now: number) => {
    scrollFrame = undefined;
    if (
      disposed ||
      (!auth.unlocked && !offline.active) ||
      !auth.visible ||
      !following ||
      atBottom()
    )
      return;
    const progress = animate ? Math.min(1, Math.max(0, now - start) / 150) : 1;
    const end = pane.scrollHeight - pane.clientHeight;
    pane.scrollTo({
      top: end - (end - from) * (1 - progress) ** 3,
      behavior: "instant",
    });
    if (progress < 1 && !atBottom()) scrollFrame = requestAnimationFrame(step);
  };
  scrollFrame = requestAnimationFrame(step);
}
watch(
  () => [messages.value, store.streaming[id.value], store.outgoing],
  () => scrollBottom(true),
  { deep: true, flush: "post" },
);
async function load(initial = true) {
  const expected = ++loadGeneration;
  const target = id.value;
  if (initial) {
    hideLatest();
    pagingOperation++;
    paging.value = false;
    opening.value = true;
    following = true;
    upwardIntent = false;
    heldAnchor = undefined;
    loadError.value = "";
  }
  if (offline.active) {
    loadError.value = "";
    await nextTick();
    scrollBottom();
    requestAnimationFrame(() => {
      if (expected === loadGeneration) opening.value = false;
    });
    return;
  }
  try {
    await Promise.all([store.detail(target), store.history(target, initial)]);
    if (disposed || expected !== loadGeneration || target !== id.value) return;
    offline.complete();
    store.connect(target);
    // Read receipts must not keep an already-loaded transcript hidden.
    void store.acknowledge(target).catch((e) => {
      if (!disposed && expected === loadGeneration && target === id.value)
        error.value = (e as Error).message;
    });
    syncSettings();
    await nextTick();
    const savedAnchor = offline.resumeAnchor;
    if (savedAnchor?.sessionId === target) {
      following = false;
      opening.value = false;
      if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
      scrollFrame = undefined;
      const row = [
        ...(content.value?.querySelectorAll<HTMLElement>("[data-history-row]") ?? []),
      ].find((item) => item.dataset.historyRow === savedAnchor.key);
      if (row) {
        heldAnchor = { key: savedAnchor.key!, offset: savedAnchor.offset };
        restoreAnchor(heldAnchor);
        requestAnimationFrame(() => {
          if (!disposed) restoreAnchor(heldAnchor);
        });
      } else historyPane.value?.scrollTo(0, savedAnchor.top);
      offline.resumeAnchor = undefined;
    } else scrollBottom();
    requestAnimationFrame(() => {
      if (!disposed && expected === loadGeneration) opening.value = false;
    });
  } catch (e) {
    if (!disposed && expected === loadGeneration)
      loadError.value = (e as Error).message;
    if (expected === loadGeneration) opening.value = false;
  }
}
onMounted(() => {
  resize = new ResizeObserver(() => {
    if (resizeFrame !== undefined) return;
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = undefined;
      if (composer.value)
        composerHeight.value = composer.value.getBoundingClientRect().height;
      if (paging.value) return;
      updateLatest();
      if (!following) restoreAnchor(heldAnchor);
      else scrollBottom();
    });
  });
  if (composer.value) resize.observe(composer.value);
  if (historyBody.value) resize.observe(historyBody.value);
  if (historyPane.value) resize.observe(historyPane.value);
  window.addEventListener("wheel", userScroll, { passive: true });
  window.addEventListener("keydown", keyScrolled);
  window.addEventListener("touchstart", userScroll, { passive: true });
  window.addEventListener("touchmove", touchMoved, { passive: true });
  document.addEventListener("pointerup", blurOutsideComposer, true);
  window.addEventListener("resize", resized);
  window.visualViewport?.addEventListener("resize", resized);
  window.visualViewport?.addEventListener("scroll", alignComposer);
  alignComposer();
  void load(offline.resumeAnchor?.sessionId !== id.value);
});
watch(id, () => {
  previews.value.forEach(URL.revokeObjectURL);
  previews.value = [];
  images.value = [];
  void load();
});
watch([id, () => auth.visible], () => options.value?.hidePopover?.());
watch(
  () => offline.active,
  async (active) => {
    if (active) {
      void load(false);
      return;
    }
    const anchor = captureAnchor();
    heldAnchor = anchor;
    following = false;
    await load(false);
    await nextTick();
    restoreAnchor(anchor);
    requestAnimationFrame(() => {
      if (!disposed) restoreAnchor(anchor);
    });
  },
);
watch(
  () => [auth.visible, auth.online],
  ([visible, online]) => {
    if (visible && online && auth.unlocked && !offline.active) void load(false);
  },
);
onUnmounted(() => {
  disposed = true;
  loadGeneration++;
  clearInterval(time);
  hideLatest();
  resize?.disconnect();
  if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
  window.removeEventListener("wheel", userScroll);
  window.removeEventListener("keydown", keyScrolled);
  window.removeEventListener("touchstart", userScroll);
  window.removeEventListener("touchmove", touchMoved);
  document.removeEventListener("pointerup", blurOutsideComposer, true);
  window.removeEventListener("resize", resized);
  window.visualViewport?.removeEventListener("resize", resized);
  window.visualViewport?.removeEventListener("scroll", alignComposer);
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
  store.disconnect(true);
  previews.value.forEach(URL.revokeObjectURL);
});
function alignComposer() {
  const viewport = window.visualViewport;
  const style = content.value?.closest<HTMLElement>(".shell")?.style;
  if (!viewport || !style || !viewport.height || !viewport.width) return;
  const left = Math.max(0, viewport.offsetLeft);
  const right = Math.max(0, window.innerWidth - left - viewport.width);
  const inset = Math.max(0, window.innerHeight - viewport.height);
  const top = Math.max(0, viewport.offsetTop);
  style.setProperty("--view-top", top + "px");
  style.setProperty("--keyboard-inset", inset + "px");
  style.setProperty("--view-left", left + "px");
  style.setProperty("--view-right", right + "px");
  style.setProperty("--view-height", viewport.height + "px");
}
function blurOutsideComposer(event: PointerEvent) {
  if (!composerFocused.value || !event.isPrimary) return;
  const target = event.target;
  if (
    target === composerInput.value ||
    (target instanceof Node && commandMenu.value?.contains(target))
  )
    return;
  composerInput.value?.blur();
}
function onComposerFocus() {
  if (composerFocused.value) return;
  composerFocused.value = true;
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    inputSurface.value?.animate(
      [
        { backgroundColor: "var(--panel)", boxShadow: "0 0 0 0 var(--panel)" },
        { backgroundColor: "#3b5049", boxShadow: "0 0 0 3px #3b5049", offset: 0.35 },
        { backgroundColor: "#222e2a", boxShadow: "0 0 0 0 #222e2a" },
      ],
      { duration: 420, easing: "ease-out" },
    );
  }
  alignComposer();
  jumpToLatest();
}
function focusComposer(event: PointerEvent) {
  const input = composerInput.value;
  if (
    event.pointerType !== "touch" ||
    !event.isPrimary ||
    !input ||
    input.disabled ||
    input.readOnly
  )
    return;
  if (document.activeElement !== input) input.focus({ preventScroll: true });
  else if (!following) jumpToLatest();
}
function resized() {
  alignComposer();
  scrollBottom();
}
function syncSettings() {
  name.value = isUntitled(session.value?.name) ? "" : (session.value?.name ?? "");
  const parts = (session.value?.model ?? "").split("/");
  provider.value = parts.shift() ?? "";
  model.value = parts.join("/");
}
const canRename = computed(
  () => Boolean(name.value.trim()) && name.value.trim() !== session.value?.name,
);
function stopSession() {
  if (window.confirm("Stop this session and return to conversations?"))
    void action({ action: "stop_session" });
}
async function action(command: Command) {
  if (acting.value || reloading.value) return;
  if (recoveryReason.value) {
    error.value = recoveryReason.value;
    return;
  }
  error.value = "";
  acting.value = true;
  const target = id.value;
  try {
    const commandId = await store.command(target, command);
    if (
      command.action === "stop_session" &&
      !disposed &&
      target === id.value &&
      ["received", "forwarded", "accepted_by_owner", "persisted"].includes(
        store.statuses[commandId] ?? "",
      )
    ) {
      store.folder = undefined;
      await router.replace("/");
    }
    return commandId;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    acting.value = false;
  }
}
async function phoneAction(name: string) {
  error.value = "";
  if (name === "help") {
    draft.value = "/";
    composerInput.value?.focus();
    return;
  }
  if (name === "copy") {
    const last = messages.value.findLast(
      (message) =>
        message.role === "assistant" &&
        messageParts(message).some((part) => part.type === "text" && part.text),
    );
    if (!last) throw new Error("No reply to copy.");
    await navigator.clipboard.writeText(
      messageParts(last)
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
    );
    return;
  }
  if (name === "new" || name === "resume" || name === "settings") {
    if (name === "resume") store.folder = undefined;
    await router.push(name === "resume" ? "/" : "/" + name);
    return;
  }
  if (name === "session") {
    const current = session.value;
    if (!current) throw new Error("Conversation unavailable.");
    window.alert(
      [
        current.name,
        current.cwd,
        current.model,
        current.thinking,
        current.state,
        current.sessionId,
      ]
        .filter(Boolean)
        .join("\n"),
    );
    return;
  }
  if (name === "quit") {
    stopSession();
    return;
  }
  options.value?.showPopover();
  const selector =
    name === "name" ? "input" : name === "model" ? "#chat-model" : "#chat-thinking";
  options.value?.querySelector<HTMLElement>(selector)?.focus();
}
async function send() {
  if (
    offline.active ||
    sending.value ||
    uploading.value ||
    reloading.value ||
    acting.value ||
    opening.value
  )
    return;
  if (recoveryReason.value) {
    error.value = recoveryReason.value;
    return;
  }
  if (!draft.value.trim() && !images.value.length) return;
  sending.value = true;
  const target = id.value;
  const text = draft.value;
  const attached = [...images.value];
  try {
    const local = phoneActionName(text);
    if (local) {
      if (attached.length)
        throw new Error("Remove attached images before running a slash command.");
      await phoneAction(local);
      if (store.drafts[target] === text) store.drafts[target] = "";
      sending.value = false;
      return;
    }
    if (/^\/reload(?:\s|$)/i.test(text)) {
      if (
        session.value?.state !== "idle" ||
        jobs.value.length ||
        session.value.loop ||
        question.value
      ) {
        throw new Error("Wait for Pi and background jobs to finish before reloading.");
      }
    } else await store.ensureOwner(target);
    if (disposed || id.value !== target || !auth.unlocked || !auth.visible) {
      sending.value = false;
      return;
    }
  } catch (e) {
    error.value = (e as Error).message;
    sending.value = false;
    return;
  }
  let command: Command;
  try {
    command = composerCommand(text, attached, commands.value);
  } catch (e) {
    error.value = (e as Error).message;
    sending.value = false;
    return;
  }
  draft.value = "";
  images.value = [];
  const urls = previews.value;
  previews.value = [];
  const sent = await action(command);
  if (
    !sent &&
    !Object.values(store.pending).some(
      (entry) =>
        entry.sessionId === target &&
        JSON.stringify(entry.command) === JSON.stringify(command),
    ) &&
    !disposed &&
    id.value === target &&
    auth.unlocked
  ) {
    draft.value = text;
    images.value = attached;
    previews.value = urls;
  } else urls.forEach(URL.revokeObjectURL);
  sending.value = false;
}
async function upload(event: Event) {
  const input = event.target as HTMLInputElement;
  if (offline.active || uploading.value) return;
  uploading.value = true;
  const target = id.value;
  error.value = "";
  try {
    for (const file of Array.from(input.files ?? [])) {
      try {
        const form = new FormData();
        form.append("image", file);
        const result = await auth.request<{ id: string }>(
          `/uploads?sessionId=${target}`,
          { method: "POST", body: form },
        );
        if (disposed || !auth.unlocked || id.value !== target) return;
        images.value.push(result.id);
        previews.value.push(URL.createObjectURL(file));
      } catch (e) {
        if (!disposed && auth.unlocked && id.value === target)
          error.value = (e as Error).message;
      }
    }
  } finally {
    uploading.value = false;
    input.value = "";
  }
}
</script>
<template>
  <section
    ref="content"
    class="conversation"
    :aria-busy="opening"
    :class="{ positioning: opening }"
    :style="{ '--composer-height': `${composerHeight}px` }"
  >
    <div
      ref="historyPane"
      class="history-pane"
      @scroll.passive="scrolled"
    >
      <div
        ref="historyBody"
        class="history-body"
      >
        <div
          v-if="opening"
          class="opening-indicator"
        >
          <LoadingIndicator label="Opening conversation" />
        </div>
        <div
          v-if="loadError && !offline.active"
          class="card"
          role="alert"
        >
          <p>{{ loadError }}</p>
          <button @click="load()">Try again</button>
        </div>
        <p
          v-if="offline.active && !copy"
          role="status"
        >
          This conversation is not saved on this phone. Reconnect to your Mac to open
          it.
        </p>
        <h1 class="sr-only">
          {{
            isUntitled(session?.name)
              ? "New conversation"
              : session?.name || "Conversation"
          }}
        </h1>
        <LoadingIndicator
          v-if="acting && !sending"
          label="Applying change"
        />
        <Teleport
          defer
          to="#chat-actions"
          ><div
            v-show="auth.visible"
            class="conversation-toolbar"
          >
            <button
              class="icon-button"
              popovertarget="chat-options"
              aria-label="Conversation settings"
              title="Conversation settings"
            >
              <Icon name="sliders" />
            </button>
            <div
              id="chat-options"
              ref="options"
              popover="auto"
              class="conversation-settings"
              role="dialog"
              aria-label="Conversation settings"
              @beforetoggle="syncSettings"
            >
              <div class="sheet-title">
                <strong>Conversation settings</strong
                ><button
                  class="icon-button"
                  aria-label="Close settings"
                  title="Close settings"
                  popovertarget="chat-options"
                  popovertargetaction="hide"
                >
                  <Icon name="close" />
                </button>
              </div>
              <p
                v-if="error"
                class="error"
              >
                {{ error }}
              </p>
              <div class="display-options">
                <button
                  class="display-option"
                  :aria-label="
                    toolsExpanded ? 'Collapse tool outputs' : 'Expand tool outputs'
                  "
                  :aria-pressed="toolsExpanded"
                  @click="toolsExpanded = !toolsExpanded"
                >
                  <Icon name="tools" />Tool outputs
                </button>
                <button
                  class="display-option"
                  :aria-label="
                    thinkingExpanded ? 'Collapse reasoning' : 'Expand reasoning'
                  "
                  :aria-pressed="thinkingExpanded"
                  @click="thinkingExpanded = !thinkingExpanded"
                >
                  <Icon name="brain" />Reasoning
                </button>
              </div>
              <fieldset :disabled="offline.active || acting || opening">
                <form
                  class="setting-row rename"
                  @submit.prevent="canRename && action({ action: 'rename', name })"
                >
                  <Icon name="pencil" /><input
                    v-model="name"
                    aria-label="Name"
                    placeholder="Conversation name"
                    maxlength="160"
                    enterkeyhint="done"
                  />
                  <button
                    class="icon-button apply"
                    type="submit"
                    v-if="canRename"
                    aria-label="Rename"
                    title="Rename"
                  >
                    <Icon name="check" />
                  </button>
                </form>
                <div class="preferences">
                  <label class="setting-row"
                    ><Icon name="server" />Provider<select v-model="provider">
                      <option
                        v-if="!providers.length"
                        value=""
                      >
                        No providers available
                      </option>
                      <option
                        v-for="item in providers"
                        :key="item"
                        :value="item"
                      >
                        {{ item }}
                      </option>
                    </select></label
                  >
                  <div class="setting-row">
                    <label for="chat-model"><Icon name="model" />Model</label
                    ><select
                      id="chat-model"
                      v-model="model"
                    >
                      <option
                        v-if="!providerModels.length"
                        value=""
                      >
                        No models available
                      </option>
                      <option
                        v-for="item in providerModels"
                        :key="item.id"
                        :value="item.id"
                      >
                        {{ item.name }}
                      </option>
                    </select>
                    <button
                      class="icon-button apply"
                      aria-label="Set model"
                      title="Set model"
                      v-if="
                        provider && model && provider + '/' + model !== session?.model
                      "
                      @click="action({ action: 'model', provider, model })"
                    >
                      <Icon name="check" />
                    </button>
                  </div>
                  <label class="setting-row"
                    ><Icon name="brain" />Thinking<select
                      id="chat-thinking"
                      :value="session?.thinking ?? 'off'"
                      @change="
                        action({
                          action: 'thinking',
                          level: ($event.target as HTMLSelectElement).value as 'off',
                        })
                      "
                    >
                      <option
                        v-for="level in [
                          'off',
                          'minimal',
                          'low',
                          'medium',
                          'high',
                          'xhigh',
                        ]"
                        :key="level"
                      >
                        {{ level }}
                      </option>
                    </select></label
                  >
                </div>
                <p
                  v-if="!session?.availableModels"
                  class="small muted"
                  role="status"
                >
                  Reload Pi on your Mac to load all available models.
                </p>

                <div class="session-actions">
                  <button
                    class="icon-button"
                    aria-label="Compact"
                    title="Compact conversation"
                    @click="action({ action: 'compact' })"
                  >
                    <Icon name="compact" />
                  </button>
                  <button
                    class="icon-button danger"
                    aria-label="Stop session"
                    title="Stop session"
                    @click="stopSession"
                  >
                    <Icon name="power" />
                  </button>
                </div>
              </fieldset>
            </div></div
        ></Teleport>
        <p
          v-if="recoveryReason"
          class="small muted"
          role="status"
        >
          {{ recoveryReason }}
        </p>
        <p
          v-if="store.historyLimited[id]"
          class="small muted"
          role="status"
        >
          Showing the latest saved messages from this large conversation.
        </p>
        <div
          v-if="page?.older || page?.loading || page?.error"
          class="older-history"
        >
          <LoadingIndicator
            v-if="paging || page.loading"
            label="Loading earlier messages"
            compact
          />
          <button
            v-else
            @click="older"
          >
            {{
              page.error
                ? "Try loading earlier messages again"
                : "Load earlier messages"
            }}
          </button>
          <p
            v-if="page.error"
            class="error small"
            role="alert"
          >
            {{ page.error }}
          </p>
        </div>
        <Transcript
          :key="id"
          :messages="messages"
          :offline="offline.active"
          :streaming="offline.active ? undefined : store.streaming[id]"
          :tool-progress="offline.active ? undefined : store.toolProgress[id]"
          :tools-expanded="toolsExpanded"
          :thinking-expanded="thinkingExpanded"
          :statuses="offline.active ? {} : store.statuses"
        />
        <article
          v-for="[commandId, pending] in outgoing"
          :key="commandId"
          class="outgoing-message"
        >
          <p>{{ pending.text }}</p>
          <p
            v-if="pending.images.length"
            class="small muted"
          >
            {{ pending.images.length }} photo(s)
          </p>
          <MessageMeta
            :timestamp="pending.timestamp"
            :receipt="pending.status === 'persisted' ? 'received' : pending.status"
          />
        </article>
        <div
          v-for="[commandId, status] in warnings"
          :key="commandId"
          class="send-warning"
          role="status"
        >
          <p class="small error">
            {{
              status === "delivery_unknown"
                ? "Delivery unknown"
                : "Message or command rejected"
            }}
            <span v-if="status === 'delivery_unknown'"
              >. Check the conversation before retrying; another submission may
              duplicate work.</span
            >
          </p>
          <button
            v-if="status === 'delivery_unknown' && store.pending[commandId]"
            @click="
              store
                .command(id, store.pending[commandId]!.command, commandId)
                .catch((e) => (error = e.message))
            "
          >
            Explicitly retry
          </button>
        </div>
      </div>
    </div>
    <button
      v-if="showLatest && !opening && !paging"
      class="icon-button latest"
      aria-label="Jump to latest"
      title="Jump to latest"
      @click="jumpToLatest"
    >
      <Icon name="down" />
    </button>
    <div
      ref="composer"
      class="composer"
    >
      <ul
        v-if="jobs.length && jobsOpen"
        id="running-jobs"
        aria-label="Running jobs"
        class="job-list"
      >
        <li
          v-for="(job, index) in jobs"
          :key="index"
        >
          <Icon name="spinner" />{{ job }}
        </li>
      </ul>
      <div
        v-if="jobs.length || session?.workingMessage || session?.state === 'running'"
        class="run-bar"
      >
        <button
          v-if="session?.state === 'running'"
          class="icon-button danger"
          :disabled="offline.active || acting || opening || Boolean(recoveryReason)"
          aria-label="Stop run"
          title="Stop run"
          @click="action({ action: 'stop_run' })"
        >
          <Icon name="stop" />
        </button>
        <button
          v-if="jobs.length"
          class="job-count"
          :aria-label="
            jobs.length + (jobs.length === 1 ? ' background job' : ' background jobs')
          "
          title="Background jobs"
          :aria-expanded="jobsOpen"
          :aria-controls="jobsOpen ? 'running-jobs' : undefined"
          @click="jobsOpen = !jobsOpen"
        >
          <Icon name="jobs" />{{ jobs.length }}
        </button>
        <div
          v-if="session?.workingMessage"
          class="working-status"
          role="status"
          aria-live="polite"
        >
          <Icon name="spinner" /><span>{{ session.workingMessage }}</span>
        </div>
      </div>
      <div
        v-if="reloadNotice"
        role="status"
        class="working-status"
      >
        <Icon
          v-if="reloading"
          name="spinner"
        />{{ reloadNotice }}
      </div>
      <p
        v-if="error"
        class="error"
        role="alert"
      >
        {{ error }}
      </p>

      <form
        v-if="question?.state === 'pending'"
        class="question card"
        aria-labelledby="active-question"
        @submit.prevent="
          action({
            action: 'answer',
            promptId: question.id,
            answer: question.multiSelect ? multi : answer,
          })
        "
      >
        <h3 id="active-question">{{ question.title }}</h3>
        <p class="muted small">
          {{ Math.max(0, Math.ceil((question.deadline - now) / 60000)) }}m left
        </p>
        <template v-if="question.multiSelect">
          <label
            v-for="option in question.options"
            :key="option"
            ><input
              v-model="multi"
              type="checkbox"
              :value="option"
            />{{ option }}</label
          ><button
            class="primary"
            type="submit"
            :disabled="Boolean(recoveryReason) || !multi.length"
          >
            Submit selections
          </button> </template
        ><template v-else>
          <div class="choices">
            <button
              v-for="option in question.options"
              :key="option"
              type="button"
              @click="
                action({ action: 'answer', promptId: question.id, answer: option })
              "
            >
              {{ option }}
            </button>
          </div>
          <input
            v-model="answer"
            placeholder="Type an answer"
            aria-label="Answer Pi"
          /><button
            class="primary"
            type="submit"
            :disabled="Boolean(recoveryReason) || !answer.trim()"
          >
            Answer
          </button>
        </template>
      </form>
      <div
        v-else-if="question?.state === 'expired'"
        class="question card"
      >
        <h3>Answer needed</h3>
        <p>{{ question.title }}</p>
        <p class="muted">
          The run stopped after 30 minutes. Send your answer as a new message to
          continue.
        </p>
      </div>
      <div
        v-if="commandsVisible && question?.state !== 'pending'"
        class="slash-commands"
      >
        <ul
          id="composer-commands"
          ref="commandMenu"
          role="listbox"
          aria-label="Slash commands"
        >
          <li
            v-for="(command, index) in commandMatches"
            :id="`composer-command-${index}`"
            :key="command.name"
            role="option"
            :aria-selected="index === activeCommand"
            :aria-disabled="!command.supported"
            @pointerdown.prevent
            @click="chooseCommand(index)"
          >
            <span>/{{ command.name }}</span>
            <span
              v-if="!command.supported"
              class="small muted"
            >
              {{ command.reason || "Only available on your laptop" }}
            </span>
          </li>
        </ul>
        <p
          v-if="!commandMatches.length"
          class="small muted"
          role="status"
        >
          No matching commands
        </p>
      </div>
      <form
        v-if="question?.state !== 'pending'"
        class="message-form"
        @submit.prevent="send"
      >
        <div
          v-if="previews.length"
          class="previews"
        >
          <button
            v-for="(preview, index) in previews"
            :key="preview"
            type="button"
            :aria-label="'Remove image ' + (index + 1)"
            title="Remove image"
            :disabled="sending || uploading"
            @click="removeImage(index)"
          >
            <img
              :src="preview"
              alt="Image to attach"
            />
            <Icon name="close" />
          </button>
        </div>
        <div
          ref="inputSurface"
          class="input-surface"
        >
          <span aria-hidden="true">{{ draft + " " }}</span>
          <textarea
            ref="composerInput"
            v-model="draft"
            :readonly="sending"
            :disabled="offline.active"
            rows="1"
            aria-label="Message Pi"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            :aria-controls="commandsVisible ? 'composer-commands' : undefined"
            :aria-activedescendant="
              commandsVisible && activeCommand >= 0
                ? `composer-command-${activeCommand}`
                : undefined
            "
            @pointerup="focusComposer"
            @focus="onComposerFocus"
            @blur="composerFocused = false"
            @keydown="composerKeydown"
          />
        </div>
        <input
          ref="photoPicker"
          class="photo-picker"
          type="file"
          :disabled="offline.active || sending || uploading"
          accept="image/*"
          multiple
          @change="upload"
        />
        <button
          v-if="draft.trim() || images.length || uploading || sending"
          class="composer-action primary icon-button"
          aria-label="Send message"
          title="Send message"
          :disabled="
            offline.active ||
            sending ||
            reloading ||
            acting ||
            uploading ||
            opening ||
            Boolean(recoveryReason)
          "
          type="submit"
        >
          <Icon :name="sending || uploading ? 'spinner' : 'send'" />
        </button>
        <button
          v-else
          type="button"
          class="composer-action icon-button"
          aria-label="Attach image"
          title="Attach image"
          :disabled="offline.active || opening"
          @click="photoPicker?.click()"
        >
          <Icon name="image" />
        </button>
      </form>
    </div>
  </section>
</template>
<style scoped>
.slash-commands {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 14px;
  margin-bottom: 8px;
  overflow: hidden;
}
.slash-commands ul {
  position: relative;
  list-style: none;
  margin: 0;
  padding: 4px;
  max-height: min(240px, var(--view-height, 100dvh) * 0.35);
  overflow-y: auto;
  overscroll-behavior: contain;
}
.slash-commands li {
  display: flex;
  flex-direction: column;
  padding: 8px 10px;
  min-height: 44px;
  justify-content: center;
  border-radius: 10px;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.slash-commands li[aria-selected="true"] {
  background: var(--bg);
  color: var(--accent);
}
.slash-commands li[aria-disabled="true"] {
  cursor: default;
  color: var(--muted);
}
.slash-commands p {
  padding: 8px 14px;
  margin: 0;
}
.working-status {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  font-size: 13px;
  padding: 4px 6px 10px;
}
.working-status :deep(svg) {
  width: 16px;
  height: 16px;
  color: var(--accent);
}

.conversation {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
}
.history-pane {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  overflow-anchor: none;
}
.history-body {
  display: flex;
  flex-direction: column;
}
.older-history {
  min-height: 44px;
  display: grid;
  place-items: center;
  margin: 12px 0;
}
.older-history button {
  border: 0;
  color: var(--muted);
  font-size: 13px;
}
.opening-indicator {
  position: absolute;
  inset: 0 0 var(--composer-height);
  display: grid;
  place-content: center;
  pointer-events: none;
  z-index: 30;
}
.conversation-settings fieldset {
  min-width: 0;
  margin: 0;
}
.conversation-toolbar,
.run-bar,
.sheet-title {
  display: flex;
  align-items: center;
}
.conversation-toolbar {
  color: var(--muted);
}
.display-options {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 12px;
}
.display-option {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  color: var(--muted);
  background: var(--surface);
  border: 0;
  border-radius: 16px;
  padding: 8px 4px;
}
.display-option :deep(svg) {
  width: 19px;
  height: 19px;
}
.display-option[aria-pressed="true"] {
  color: var(--mint);
  background: var(--outgoing);
}
.conversation-settings {
  position: fixed;
  inset: auto 0 0;
  margin: 0 auto;
  border: 0;
  border-radius: 24px 24px 0 0;
  color: inherit;
  background: var(--panel);
  padding: 0 16px max(16px, env(safe-area-inset-bottom));
  width: min(100%, 520px);
  max-height: 85dvh;
  overscroll-behavior: contain;
}
.conversation-settings::backdrop {
  background: #0008;
}
.sheet-title {
  position: sticky;
  top: 0;
  z-index: 1;
  justify-content: space-between;
  padding: 8px 0;
  background: var(--panel);
  font-size: 17px;
  letter-spacing: -0.02em;
}
.sheet-title button {
  color: var(--muted);
  margin-right: -6px;
}
.conversation-settings fieldset {
  border: 0;
  padding: 0;
  display: grid;
  gap: 12px;
  grid-template-columns: minmax(0, 1fr);
}
.preferences,
.rename {
  background: var(--surface);
  border-radius: 18px;
  padding: 0 6px 0 14px;
}
.setting-row,
.setting-row label,
.session-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  color: inherit;
  font-size: 15px;
}
.setting-row {
  min-height: 54px;
}
.setting-row + .setting-row {
  border-top: 1px solid var(--line);
}
.setting-row :deep(svg) {
  width: 20px;
  height: 20px;
  color: var(--mint);
}
.setting-row input,
.setting-row select {
  background: transparent;
  min-width: 0;
  flex: 1;
  margin: 0;
  padding: 6px 0;
  border: 0;
  border-radius: 8px;
}
.setting-row select {
  text-align: right;
  text-align-last: right;
  color: #c0cec8;
  text-overflow: ellipsis;
}
.setting-row select:only-of-type {
  margin-right: 6px;
}
.setting-row .apply {
  background: #a4eacb16;
}
.session-actions {
  justify-content: space-between;
  padding: 0 4px;
}
.session-actions button {
  background: var(--line);
}
.session-actions .danger {
  background: #ff726214;
}
.conversation-settings button[title] {
  position: relative;
}
.conversation-settings button[title]:is(:focus-visible, :hover)::after {
  content: attr(title);
  position: absolute;
  bottom: 100%;
  right: 0;
  z-index: 2;
  white-space: nowrap;
  pointer-events: none;
  background: var(--bg);
  color: #fff;
  border-radius: 8px;
  padding: 4px 8px;
  font-size: 12px;
}
.session-actions button:first-child::after {
  left: 0;
  right: auto;
}
.job-count {
  display: flex;
  align-items: center;
  gap: 5px;
  border: 0;
  color: var(--mint);
  padding: 0 10px;
  min-width: 44px;
  font-variant-numeric: tabular-nums;
}
.job-count[aria-expanded="true"] {
  background: var(--panel);
}
.job-list {
  margin: 0;
  list-style: none;
  padding: 6px 12px;
  border-radius: 16px;
  background: var(--panel);
  max-height: 24dvh;
  overflow: auto;
  overscroll-behavior: contain;
}
.job-list li {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 14px;
  padding: 8px 0;
  overflow-wrap: anywhere;
}
.job-list :deep(svg),
.job-count :deep(svg) {
  width: 17px;
  height: 17px;
  color: var(--mint);
}
.run-bar {
  justify-content: flex-start;
  flex-direction: row-reverse;
}
.working-status {
  margin-right: auto;
  overflow-wrap: anywhere;
  min-width: 0;
}
.latest {
  position: absolute;
  bottom: calc(var(--composer-height) + 10px);
  right: 2px;
  z-index: 29;
  background: var(--panel);
  border: 1px solid var(--line);
  box-shadow: 0 3px 14px #0005;
  color: var(--mint);
}
h1 {
  font-size: 25px;
  margin-bottom: 8px;
}
.composer {
  flex: none;
  min-height: 0;
  z-index: 30;
  max-height: max(
    80px,
    calc(var(--view-height, 100dvh) - env(safe-area-inset-top) - 72px)
  );
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: var(--bg);
  padding: 6px 0 max(8px, env(safe-area-inset-bottom) - var(--keyboard-inset, 0px));
}
.photo-picker {
  display: none;
}
.previews {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  grid-column: 1 / -1;
}
.previews button {
  flex: none;
  position: relative;
  border: 0;
  border-radius: 14px;
  overflow: hidden;
  padding: 0;
}
.previews img {
  display: block;
  width: 72px;
  height: 72px;
  object-fit: cover;
}
.previews :deep(svg) {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 22px;
  height: 22px;
  padding: 3px;
  border-radius: 50%;
  background: #000a;
  color: white;
}
.choices {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.question {
  margin: 0;
  border-color: var(--accent);
}
.question input[type="checkbox"] {
  display: inline;
  width: auto;
  margin-right: 10px;
}
.question h3 {
  margin: 0;
  font-size: 17px;
}
.message-form {
  margin: 0;
  position: sticky;
  bottom: 0;
  background: var(--bg);
  display: grid;
  grid-template-columns: minmax(0, 1fr) 44px;
  gap: 8px;
  align-items: end;
}
.input-surface {
  display: grid;
  min-width: 0;
  background: var(--panel);
  border-radius: 24px;
}
.input-surface:focus-within {
  background: #222e2a;
}
.input-surface span,
.input-surface textarea {
  grid-area: 1/1;
  font-size: 16px;
  line-height: 24px;
  padding: 10px 14px;
  min-height: 44px;
  max-height: clamp(44px, var(--view-height, 100dvh) * 0.32, 140px);
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.input-surface span {
  visibility: hidden;
  overflow: hidden;
  pointer-events: none;
}
.input-surface textarea {
  appearance: none;
  border: 0;
  border-radius: 24px;
  resize: none;
  margin: 0;
  background: transparent;
  height: 100%;
  caret-color: currentColor;
  touch-action: manipulation;
  outline: none;
}
.composer-action:not(.primary) {
  color: var(--mint);
  background: var(--panel);
}
.outgoing-message {
  background: var(--outgoing);
  margin: 8px 0 8px auto;
  padding: 10px 12px 6px;
  border-radius: 14px 14px 3px 14px;
  max-width: 88%;
  width: fit-content;
  overflow-wrap: anywhere;
}
.outgoing-message > p {
  margin: 0;
  white-space: pre-wrap;
}
.send-warning {
  margin: 12px 0;
}
.positioning :deep(.transcript),
.positioning .outgoing-message {
  visibility: hidden;
}
</style>
