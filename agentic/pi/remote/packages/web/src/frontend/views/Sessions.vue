<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { RouterLink, onBeforeRouteLeave } from "vue-router";
import { isUsersDirectory } from "../lib/session-paths.ts";
import LoadingIndicator from "../components/LoadingIndicator.vue";
import { isUntitled } from "../lib/conversation-name.ts";
import Icon from "../components/Icon.vue";
import { useOffline } from "../stores/offline.ts";
import { useSessions } from "../stores/sessions.ts";
import { conversationStatus } from "../../../../protocol/src/session-status.ts";
const store = useSessions();
const offline = useOffline();
const folder = computed(() => store.folder);
const search = ref("");
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
function activity(timestamp: number) {
  const value = new Date(timestamp);
  return (value.toDateString() === new Date().toDateString() ? clock : date).format(
    value,
  );
}
const filter = ref("all");
const browseError = ref("");
const browsing = ref(false);
const markingRead = ref(false);
const markReadError = ref("");
const hasFinished = computed(() =>
  store.sessions.some((session) => conversationStatus(session) === "finished"),
);
async function markAllRead() {
  if (offline.active || markingRead.value) return;
  markingRead.value = true;
  markReadError.value = "";
  try {
    await store.acknowledgeAllFinished();
  } catch (e) {
    markReadError.value = (e as Error).message;
  } finally {
    markingRead.value = false;
  }
}
const error = computed(() =>
  offline.active
    ? ""
    : folder.value === undefined
      ? store.homeError
      : browseError.value,
);
const loading = computed(
  () =>
    !offline.active &&
    (browsing.value || (folder.value === undefined && store.homeLoading)),
);
const root = ref<HTMLElement>();
let restoring: typeof store.homePosition;
function captureHome() {
  if (folder.value !== undefined || (!store.homeLoaded && !offline.active)) return;
  const edge = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
  const row = Array.from(
    root.value?.querySelectorAll<HTMLElement>("[data-home-key]") ?? [],
  ).find((row) => row.getBoundingClientRect().bottom > edge);
  store.homePosition = {
    top: window.scrollY,
    search: search.value,
    anchor: row
      ? { key: row.dataset.homeKey!, offset: row.getBoundingClientRect().top }
      : undefined,
  };
}
function restoreHome() {
  if (!restoring || folder.value !== undefined || !store.homeLoaded) return;
  const anchor = restoring.anchor;
  const row =
    anchor &&
    Array.from(root.value?.querySelectorAll<HTMLElement>("[data-home-key]") ?? []).find(
      (row) => row.dataset.homeKey === anchor.key,
    );
  const top =
    row && anchor
      ? window.scrollY + row.getBoundingClientRect().top - anchor.offset
      : restoring.top;
  window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
}
function cancelRestore() {
  restoring = undefined;
}
function openFolder(cwd: string) {
  captureHome();
  cancelRestore();
  store.folder = cwd;
}
onBeforeRouteLeave(() => {
  captureHome();
  cancelRestore();
});
let navigation = 0;
async function browse(cwd?: string) {
  const expected = ++navigation;
  if (cwd !== undefined && !isUsersDirectory(cwd)) {
    store.folder = undefined;
    return;
  }

  restoring = cwd === undefined ? store.homePosition : undefined;
  search.value = restoring?.search ?? "";
  filter.value = "all";
  browseError.value = "";
  browsing.value = true;
  await nextTick();
  if (expected !== navigation) return;
  if (restoring) restoreHome();
  else window.scrollTo({ top: 0, behavior: "instant" });
  try {
    if (offline.active) return;
    if (cwd === undefined) await store.loadFolders();
    else await store.refresh(cwd);
  } catch (e) {
    if (expected === navigation) browseError.value = (e as Error).message;
  } finally {
    if (expected === navigation) {
      browsing.value = false;
      await nextTick();
      if (expected === navigation) {
        restoreHome();
        cancelRestore();
      }
    }
  }
}
onMounted(() => {
  if (!offline.active) store.connect("");
  restoreHome();
  window.addEventListener("wheel", cancelRestore, { passive: true });
  window.addEventListener("touchmove", cancelRestore, { passive: true });
  window.addEventListener("keydown", cancelRestore);
});
watch(folder, browse, { immediate: true });
watch(
  () => offline.active,
  async (active) => {
    if (active) return;
    const currentSearch = search.value;
    const currentFilter = filter.value;
    const edge = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
    const row = [
      ...(root.value?.querySelectorAll<HTMLElement>("[data-home-key]") ?? []),
    ].find((row) => row.getBoundingClientRect().bottom > edge);
    const position = {
      top: window.scrollY,
      key: row?.dataset.homeKey,
      offset: row?.getBoundingClientRect().top,
    };
    try {
      if (folder.value === undefined) await store.loadFolders();
      else await store.refresh(folder.value);
    } catch (e) {
      browseError.value = (e as Error).message;
    }
    search.value = currentSearch;
    filter.value = currentFilter;
    await nextTick();
    const anchor = [
      ...(root.value?.querySelectorAll<HTMLElement>("[data-home-key]") ?? []),
    ].find((row) => row.dataset.homeKey === position.key);
    window.scrollTo({
      top:
        anchor && position.offset !== undefined
          ? window.scrollY + anchor.getBoundingClientRect().top - position.offset
          : position.top,
      behavior: "instant",
    });
  },
);
onUnmounted(() => {
  navigation++;
  cancelRestore();
  window.removeEventListener("wheel", cancelRestore);
  window.removeEventListener("touchmove", cancelRestore);
  window.removeEventListener("keydown", cancelRestore);
  store.disconnect(true);
});
const savedFolders = computed(() =>
  [...new Set(offline.copies.map((copy) => copy.cwd))].map((cwd) => ({
    cwd,
    count: offline.copies.filter((copy) => copy.cwd === cwd).length,
  })),
);
const alphabetical = new Intl.Collator(undefined, { sensitivity: "base" });
const folders = computed(() =>
  (offline.active ? savedFolders.value : store.folders)
    .filter(
      (entry) =>
        isUsersDirectory(entry.cwd) &&
        entry.cwd.toLowerCase().includes(search.value.toLowerCase()),
    )
    .sort(
      (a, b) =>
        alphabetical.compare(basename(a.cwd), basename(b.cwd)) ||
        alphabetical.compare(a.cwd, b.cwd),
    ),
);
const activeStates = new Set(["idle", "running", "waiting", "answer_needed"]);
const showListing = computed(
  () => !loading.value || (folder.value === undefined && store.homeLoaded),
);
const filtered = computed(() =>
  (offline.active
    ? offline.sessions.filter(
        (session) => folder.value === undefined || session.cwd === folder.value,
      )
    : folder.value === undefined
      ? store.homeListing
      : store.listing
  ).filter(
    (session) =>
      !isUntitled(session.name) &&
      isUsersDirectory(session.cwd) &&
      (filter.value === "all" || conversationStatus(session) === filter.value) &&
      `${session.name} ${session.sessionId} ${session.cwd}`
        .toLowerCase()
        .includes(search.value.toLowerCase()),
  ),
);
const listed = computed(() =>
  folder.value !== undefined
    ? filtered.value
    : filtered.value
        .filter((session) => activeStates.has(session.state))
        .sort(
          (a, b) =>
            alphabetical.compare(basename(a.cwd), basename(b.cwd)) ||
            alphabetical.compare(
              a.name || "Saved conversation",
              b.name || "Saved conversation",
            ) ||
            a.sessionId.localeCompare(b.sessionId),
        ),
);
const basename = (cwd: string) => cwd.split("/").filter(Boolean).at(-1) || cwd;
function emblem(cwd: string) {
  let seed = 0;
  for (const char of basename(cwd))
    seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
  return {
    hue: seed % 360,
    turns: Array.from({ length: 4 }, (_, i) => ((seed >>> (i * 2)) % 4) * 90),
  };
}
const badges = computed(
  () => new Map(listed.value.map(({ cwd }) => [cwd, emblem(cwd)])),
);
watch(
  listed,
  (rows) => {
    if (folder.value !== undefined || offline.active) return;
    for (const session of rows) void offline.loadLogo(session);
  },
  { immediate: true },
);
</script>
<template>
  <section
    ref="root"
    :aria-busy="loading"
  >
    <button
      v-if="offline.active"
      class="new icon-button"
      disabled
      aria-label="New conversation"
      title="New conversation"
    >
      <Icon name="compose" />
    </button>
    <RouterLink
      v-else
      to="/new"
      class="new icon-button"
      aria-label="New conversation"
      title="New conversation"
      ><Icon name="compose"
    /></RouterLink>
    <div
      v-if="folder !== undefined"
      class="row context"
    >
      <button
        class="icon-button"
        aria-label="Back to folders"
        title="Back to folders"
        @click="store.folder = undefined"
      >
        <Icon name="back" />
      </button>
      <p class="path selected-folder">{{ folder }}</p>
    </div>
    <div class="filters">
      <div class="search">
        <Icon name="search" />
        <input
          v-model="search"
          type="search"
          :aria-label="
            folder === undefined
              ? 'Search sessions and folders'
              : 'Search conversations'
          "
          placeholder="Search"
          @input="cancelRestore"
        />
      </div>
      <button
        class="icon-button"
        aria-label="Mark all as read"
        title="Mark all as read"
        :disabled="offline.active || markingRead || !hasFinished"
        :aria-busy="markingRead"
        @click="markAllRead"
      >
        <Icon :name="markingRead ? 'spinner' : 'check'" />
      </button>

      <select
        v-if="folder !== undefined"
        v-model="filter"
        aria-label="Filter state"
      >
        <option value="all">All</option>
        <option
          v-for="state in ['needs_input', 'failed', 'finished', 'running', 'idle']"
          :key="state"
          :value="state"
        >
          {{ state.replace("_", " ") }}
        </option>
      </select>
    </div>
    <p
      v-if="markReadError"
      class="error"
      role="alert"
    >
      {{ markReadError }}
    </p>
    <p
      v-if="error"
      class="error"
      role="alert"
    >
      {{ error }}
    </p>
    <button
      v-if="error"
      @click="browse(folder)"
    >
      Try again
    </button>
    <LoadingIndicator
      v-if="!showListing"
      label="Loading conversations"
    />
    <div
      v-if="showListing"
      :class="{ home: folder === undefined }"
    >
      <section
        :aria-labelledby="folder === undefined ? 'active-sessions-heading' : undefined"
      >
        <h2
          v-if="folder === undefined"
          id="active-sessions-heading"
          class="section-title"
        >
          Active sessions
        </h2>
        <div class="list">
          <RouterLink
            v-for="session in listed"
            :key="session.sessionId"
            :to="`/session/${session.sessionId}`"
            class="session"
            :data-home-key="'session:' + session.sessionId"
          >
            <span
              class="avatar"
              :style="{ '--hue': badges.get(session.cwd)?.hue }"
              aria-hidden="true"
            >
              <template v-if="folder !== undefined">{{
                Array.from(basename(session.cwd))[0]?.toUpperCase()
              }}</template>
              <img
                v-else-if="offline.logos[session.cwd]"
                :src="'data:image/png;base64,' + offline.logos[session.cwd]"
                alt=""
              />
              <svg
                v-else
                viewBox="0 0 26 26"
                width="26"
                height="26"
                fill="currentColor"
              >
                <path
                  v-for="(turn, i) in badges.get(session.cwd)?.turns"
                  :key="i"
                  :transform="
                    'translate(' +
                    (i % 2) * 14 +
                    ' ' +
                    (i > 1 ? 14 : 0) +
                    ') rotate(' +
                    turn +
                    ' 6 6)'
                  "
                  :opacity="i === 1 || i === 2 ? 0.65 : 1"
                  d="M0 0h4a8 8 0 0 1 8 8v4H8a8 8 0 0 1-8-8Z"
                />
              </svg>
              <span :class="['dot', conversationStatus(session)]" />
            </span>
            <h3>{{ session.name || "Saved conversation" }}</h3>
            <span class="time">{{ activity(session.lastActivity) }}</span>
            <span class="path">{{
              folder === undefined ? basename(session.cwd) : session.cwd
            }}</span>
            <span :class="['state', conversationStatus(session)]">{{
              conversationStatus(session).replace("_", " ")
            }}</span>
          </RouterLink>
          <LoadingIndicator
            v-if="loading && !listed.length"
            label="Loading active sessions"
            compact
          />
          <p
            v-else-if="!listed.length && !error"
            class="empty muted"
          >
            {{
              search || filter !== "all"
                ? "No matches"
                : folder === undefined
                  ? "No active sessions"
                  : "No recent conversations"
            }}
          </p>
        </div>
      </section>
      <section
        v-if="folder === undefined"
        aria-labelledby="folders-heading"
      >
        <h2
          id="folders-heading"
          class="section-title"
        >
          Folders
        </h2>
        <span class="period">Last 7 days</span>
        <div class="list">
          <button
            v-for="entry in folders"
            :key="entry.cwd"
            class="folder"
            :data-home-key="'folder:' + entry.cwd"
            @click="openFolder(entry.cwd)"
          >
            <span class="avatar"><Icon name="folder" /></span>
            <h3>{{ basename(entry.cwd) }}</h3>
            <span class="count">{{ entry.count }}</span>
            <p class="path">{{ entry.cwd }}</p>
          </button>
          <LoadingIndicator
            v-if="loading && !folders.length"
            label="Loading folders"
            compact
          />
          <p
            v-else-if="!folders.length && !error"
            class="empty muted"
          >
            {{ search ? "No matches" : "No conversations in the last 7 days" }}
          </p>
        </div>
      </section>
    </div>
  </section>
</template>
<style scoped>
section[aria-busy] {
  padding-bottom: 68px;
}
.context {
  margin-bottom: 10px;
  flex-wrap: nowrap;
}
.context .path {
  white-space: normal;
  overflow-wrap: anywhere;
}
.filters,
.search {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.filters {
  margin-bottom: 12px;
}
.search {
  flex: 1;
  background: var(--panel);
  border-radius: 24px;
  padding: 0 12px;
  color: var(--muted);
}
.search:focus-within {
  box-shadow: inset 0 0 0 1px var(--mint);
}
.search input {
  padding: 8px 0;
  border: 0;
  background: transparent;
  outline: none;
  color: #edf6f1;
  min-width: 0;
  margin: 0;
}
.search input::placeholder {
  color: var(--muted);
}
.filters select {
  order: 1;
  max-width: 38%;
  margin: 0;
  border-radius: 22px;
}
.new {
  position: fixed;
  bottom: calc(18px + env(safe-area-inset-bottom));
  right: max(18px, calc(50% - 380px));
  width: 56px;
  height: 56px;
  z-index: 5;
  background: var(--accent);
  color: var(--bg);
  box-shadow: 0 4px 16px #0006;
}
.list {
  clear: both;
}
.session,
.folder {
  display: grid;
  grid-template-columns: 46px minmax(0, 1fr) auto;
  gap: 2px 12px;
  align-items: center;
  text-decoration: none;
  border: 0;
  border-bottom: 1px solid var(--line);
  border-radius: 0;
  padding: 13px 2px;
  text-align: left;
  width: 100%;
}
.avatar {
  grid-row: 1/3;
  position: relative;
  display: grid;
  place-items: center;
  width: 46px;
  height: 46px;
  border-radius: 50%;
  background: linear-gradient(
    145deg,
    hsl(var(--hue) 48% 26%),
    hsl(calc(var(--hue) + 32) 40% 14%)
  );
  color: hsl(var(--hue) 78% 79%);
}
.avatar img {
  width: 36px;
  height: 36px;
  border-radius: 50%;
}
.folder .avatar {
  background: var(--panel);
  color: var(--muted);
}
h3 {
  font-size: 16px;
  line-height: 1.35;
  margin: 0;
  font-weight: 600;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.path {
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--muted);
  margin: 0;
}
.state,
.time,
.count,
.period {
  font-size: 12px;
  text-align: right;
  color: var(--muted);
}
.state:first-letter {
  text-transform: uppercase;
}
.state.finished {
  color: var(--accent);
}
.state.needs_input {
  color: #c4a0ff;
}
.state.failed {
  color: #ff9797;
}
.state.running {
  color: #f0cf84;
}
.count {
  grid-column: 3;
  grid-row: 1/3;
  border-radius: 16px;
  background: var(--panel);
  padding: 3px 10px;
}
.dot {
  position: absolute;
  bottom: 1px;
  right: 1px;
  box-shadow: 0 0 0 3px var(--bg);
  height: 10px;
  width: 10px;
  border-radius: 50%;
  background: var(--muted);
}
.dot.running {
  background: #f0cf84;
}
.dot.finished {
  background: var(--accent);
}
.dot.failed {
  background: #ff6b6b;
}
.dot.needs_input {
  background: #c4a0ff;
}
.section-title {
  display: inline-block;
  margin: 12px 0 0 2px;
  font-size: 15px;
  color: var(--mint);
}
.period {
  float: right;
  margin-top: 14px;
}
.home .empty {
  padding: 18px 0;
}
.empty {
  padding: 38px 22px;
}
</style>
