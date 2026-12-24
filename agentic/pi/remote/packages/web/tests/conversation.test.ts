import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { ToolDisplay } from "../../broker/src/tool-display.ts";
import { expect, webkit, type WebSocketRoute, type Route } from "@playwright/test";

const id = "c2d90aba-4820-494b-978d-1991e3e820cf";
declare global {
  interface Window {
    readonly chatPane: HTMLElement;
  }
}
const entry = "/__conversation-fixture.ts";
const toolDisplay = new ToolDisplay(
  fileURLToPath(new URL("../../../../", import.meta.url)),
);
const bootstrap = `
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import App from '/src/frontend/App.vue';
import Conversation from '/src/frontend/views/Conversation.vue';
import Sessions from '/src/frontend/views/Sessions.vue';
import Settings from '/src/frontend/views/Settings.vue';
import NewSession from '/src/frontend/views/NewSession.vue';
import { useAuth } from '/src/frontend/stores/auth.ts';
import { useSessions } from '/src/frontend/stores/sessions.ts';
import '/src/frontend/assets/main.css';
const pinia = createPinia();
const auth = useAuth(pinia);
Object.defineProperty(window,'chatPane',{ get: () => document.querySelector('.history-pane') });
window.__connectionAuth=auth;
window.__homeSessions=useSessions(pinia);
auth.initialize = async () => {};
auth.initializing = false;
auth.unlocked = true;
auth.paired = true;
auth.visible = true;
const router = createRouter({ history: createMemoryHistory(), routes: [
  { path: '/session/:id', component: Conversation },
  { path: '/', component: Sessions },
  { path: '/settings', component: Settings },
  { path: '/new', component: NewSession },
] });
window.__goBack = () => router.back();
window.__paths = [];
router.afterEach(to => window.__paths.push(to.fullPath));
await router.push('/session/${id}');
await router.isReady();
createApp(App).use(pinia).use(router).mount('#app');
`;

test(
  "phone question controls remain reachable beside a long transcript",
  { skip: process.env.PI_REMOTE_BROWSER_PROOF !== "1", timeout: 60000 },
  async (t) => {
    // This frontend-only fixture never connects to a broker or a real profile.
    const server = await createServer({
      configFile: false,
      root: fileURLToPath(new URL("..", import.meta.url)),
      logLevel: "error",
      plugins: [
        vue(),
        {
          name: "conversation-layout-fixture",
          resolveId(source) {
            if (source === entry) return entry;
          },
          load(source) {
            if (source === entry) return bootstrap;
          },
          configureServer(vite) {
            vite.middlewares.use((request, response, next) => {
              if (request.url !== "/") return next();
              response.setHeader("Content-Type", "text/html");
              response.end(
                `<meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><script type="module" src="${entry}"></script>`,
              );
            });
          },
        },
      ],
      server: { host: "127.0.0.1", port: 0 },
    });
    let browser: Awaited<ReturnType<typeof webkit.launch>> | undefined;
    try {
      await server.listen();
      const address = server.httpServer!.address();
      assert(address && typeof address !== "string");
      browser = await webkit.launch();
      const page = await browser.newPage({
        viewport: { width: 402, height: 874 },
        isMobile: true,
        hasTouch: true,
      });
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => {
        // WebKit reports cancelled background fetches during reload as page errors.
        if (
          /\/api\/v1\/sessions\/.*\/history\?.* due to access control checks\.$/.test(
            error.message,
          )
        )
          return;
        pageErrors.push(error.message);
      });
      let socket: WebSocketRoute | undefined;
      let prompt: Record<string, unknown> | undefined;
      const submissions: Array<Record<string, unknown>> = [];
      const folderRequests: string[] = [];
      const commandIds: string[] = [];
      let actionStatus = "persisted";
      let runningJobs: string[] = [];
      let reloadSupported = false;
      let extraSessions: unknown[] = [];
      let extraFolders: unknown[] = [];
      let extraHistory: unknown[] = [];
      let historyGate: Promise<void> | undefined;
      let detailRelease!: () => void;
      let detailGate: Promise<void> | undefined = new Promise<void>(
        (resolve) => (detailRelease = resolve),
      );
      let acknowledgeRelease!: () => void;
      let acknowledgeGate: Promise<void> | undefined = new Promise<void>(
        (resolve) => (acknowledgeRelease = resolve),
      );
      let historyRequested = false;
      let emptyHistory = false;
      let homeGate: Promise<void> | undefined;
      let emptyHomeListing = false;
      let pagedHistory = false;
      let olderGate: Promise<void> | undefined;
      let olderFetches = 0;
      const pagingRows = Array.from({ length: 60 }, (_, index) => ({
        role: index % 2 ? "assistant" : "user",
        content: `Paged message ${index}. ` + "Readable history text. ".repeat(35),
        timestamp: 2000 + index,
        remoteHistoryKey: index.toString(16).padStart(64, "0"),
      }));
      let completion: { id: string; outcome: "finished" | "failed" } | undefined = {
        id: "opening-completion",
        outcome: "finished",
      };
      let acknowledgementCount = 0;
      let promptSequence = 0;
      let stopped = false,
        recoveries = 0,
        starts = 0;
      let createError = false;
      let native = false;
      let recoveryError = false;
      const deliveryOrder: string[] = [];
      const session = () => ({
        sessionId: id,
        nativeSessionId: native ? "nvim-phone-resume-fixture" : undefined,
        name: "Phone layout fixture",
        runningJobs,
        model: "anthropic/claude-sonnet",
        availableModels: [
          { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
          { provider: "anthropic", id: "claude-opus", name: "Claude Opus" },
          { provider: "openai", id: "gpt-5", name: "GPT-5" },
        ],
        cwd: "/Users/fixture",
        capabilities: [
          { name: "review", supported: true },
          { name: "implement", supported: true },
          { name: "skill:python", supported: true },
          {
            name: "reload",
            supported: reloadSupported,
            reason: "Use the local terminal",
          },
        ],
        epoch: stopped ? 0 : 1,
        sequence: promptSequence,
        lastActivity: 1000,
        state: stopped ? "stopped" : prompt ? "waiting" : "idle",
        prompt,
        completion,
      });
      await page.routeWebSocket("**/api/v1/events", (route) => {
        socket = route;
      });
      await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        if (
          homeGate &&
          ["/api/v1/sessions", "/api/v1/session-folders"].includes(url.pathname)
        )
          await homeGate;
        if (url.pathname.endsWith("/history")) {
          historyRequested = true;
          if (historyGate) await historyGate;
        }
        if (url.pathname === `/api/v1/sessions/${id}` && detailGate) await detailGate;
        let body: unknown = {};
        if (
          url.pathname === "/api/v1/sessions" &&
          route.request().method() === "POST"
        ) {
          starts++;
          if (createError) {
            await route.fulfill({
              status: 504,
              json: { error: "launch_timeout_check_mac" },
            });
            return;
          }
          body = session();
        } else if (url.pathname.endsWith("/acknowledge")) {
          acknowledgementCount++;
          if (acknowledgeGate) await acknowledgeGate;
          if (route.request().postDataJSON().completionId === completion?.id)
            completion = undefined;
          body = session();
        } else if (url.pathname.endsWith("/recover")) {
          recoveries++;
          deliveryOrder.push("recover");
          if (recoveryError) {
            await route.fulfill({
              status: 504,
              json: { error: "launch_timeout_check_mac" },
            });
            return;
          }
          stopped = false;
          body = session();
        } else if (url.pathname.endsWith("/logo")) {
          body = {
            logo: !url.pathname.match(/00000000004[123]/)
              ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
              : null,
          };
        } else if (url.pathname === "/api/v1/sessions") {
          if (url.searchParams.has("folder"))
            folderRequests.push(url.searchParams.get("folder")!);
          body =
            emptyHomeListing && !url.searchParams.has("folder")
              ? []
              : [session(), ...extraSessions];
        } else if (url.pathname === `/api/v1/sessions/${id}`) body = session();
        else if (url.pathname === "/api/v1/session-folders")
          body = [
            { cwd: "/Users/fixture", count: 1, lastActivity: 1000 },
            ...extraFolders,
            { cwd: "/private/fixture", count: 1, lastActivity: 1000 },
            { cwd: "/tmp/fixture", count: 1, lastActivity: 1000 },
          ];
        else if (
          url.pathname === "/api/v1/devices" ||
          url.pathname === "/api/v1/favorites"
        )
          body = url.pathname.endsWith("/devices")
            ? [{ id: "fixture-phone", name: "Dan’s iPhone", created: 1000 }]
            : [];
        else if (url.pathname === "/api/v1/directories") {
          const current = url.searchParams.get("path") || "/Users/you";
          body = {
            path: current,
            parent: current === "/Users/you" ? null : "/Users/you",
            directories:
              current === "/Users/you"
                ? [{ name: "Projects", path: "/Users/you/Projects" }]
                : current === "/Users/you/Projects"
                  ? [{ name: "Nested", path: "/Users/you/Projects/Nested" }]
                  : [],
          };
        } else if (url.pathname.endsWith("/history") && emptyHistory)
          body = { messages: [] };
        else if (url.pathname.endsWith("/history"))
          body = {
            messages: [
              ...Array.from({ length: 35 }, (_, index) => ({
                role: index % 2 ? "assistant" : "user",
                content: `Transcript message ${index}. `.repeat(12),
                timestamp: index,
              })),
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: "Describe the attached image.\n[Image: original 3024x4032, displayed at 1500x2000. Multiply coordinates by 2.02 to map to original image.]",
                  },
                  {
                    type: "image",
                    mimeType: "image/png",
                    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
                  },
                ],
                timestamp: 36,
              },
              {
                role: "assistant",
                content: [
                  { type: "thinking", thinking: "PRIVATE_REASONING_FIXTURE" },
                  {
                    type: "toolCall",
                    id: "memory1",
                    name: "store_memory",
                    arguments: { text: "FULL_TOOL_ARGUMENT" },
                  },
                ],
              },
              {
                role: "toolResult",
                toolCallId: "memory1",
                toolName: "store_memory",
                content: [
                  { type: "text", text: "Queued memory request 123; FULL_TOOL_OUTPUT" },
                ],
              },
              { role: "system", content: "HIDDEN_SYSTEM_NOTICE" },
              {
                role: "custom",
                customType: "internal",
                display: false,
                content: "HIDDEN_CUSTOM_NOTICE",
              },
              {
                role: "custom",
                customType: "remote:answer-needed",
                display: true,
                content: "Visible answer needed notice",
              },
              {
                role: "assistant",
                content: [
                  {
                    type: "toolCall",
                    id: "skill1",
                    name: "skill",
                    arguments: { name: "diagnosing-bugs" },
                  },
                ],
              },
              {
                role: "toolResult",
                toolCallId: "skill1",
                toolName: "skill",
                details: { name: "diagnosing-bugs" },
                content: [{ type: "text", text: "## Private skill heading" }],
              },
            ],
            next: null,
          };
        else if (url.pathname.endsWith("/uploads"))
          body = { id: "e25ecb86-6672-4616-b293-1f93a24a7913" };
        else if (url.pathname.endsWith("/actions")) {
          deliveryOrder.push("send");
          submissions.push(route.request().postDataJSON().command);
          commandIds.push(route.request().postDataJSON().commandId);
          body = { status: actionStatus };
        }
        if (pagedHistory && url.pathname.endsWith("/history")) {
          const before = url.searchParams.get("before");
          if (before) {
            olderFetches++;
            if (olderGate) await olderGate;
          }
          const end = before ? Number(before) : pagingRows.length;
          const start = Math.max(0, end - 10);
          const anchor = pagingRows.findIndex(
            (row) => row.remoteHistoryKey === url.searchParams.get("anchor"),
          );
          body = {
            messages: pagingRows.slice(start, end),
            revision: "paging-fixture",
            older: start ? String(start) : null,
            anchorFound: anchor >= 0,
            anchoredOlder: anchor > 0 ? String(anchor) : null,
          };
        }
        if (body && typeof body === "object" && "messages" in body)
          body.messages = await toolDisplay.messages(
            [...body.messages, ...extraHistory],
            "/Users/fixture",
            id,
          );
        await route.fulfill({ json: body });
      });
      await page.clock.setFixedTime(1000);
      await t.test(
        "opening overlaps reads and does not wait for read receipts",
        async () => {
          try {
            await page.goto(`http://127.0.0.1:${address.port}/`);
            await expect.poll(() => historyRequested, { timeout: 2000 }).toBe(true);
            detailRelease();
            detailGate = undefined;
            await expect.poll(() => acknowledgementCount).toBe(1);
            await expect(page.locator(".conversation")).toHaveAttribute(
              "aria-busy",
              "false",
              { timeout: 2000 },
            );
            await expect(
              page.getByText("Describe the attached image.", {
                exact: true,
              }),
            ).toBeVisible();
          } finally {
            detailRelease();
            detailGate = undefined;
            acknowledgeRelease();
            acknowledgeGate = undefined;
          }
        },
      );
      await expect(page.getByRole("heading", { name: session().name })).toBeVisible();
      await expect.poll(() => Boolean(socket)).toBe(true);
      await t.test(
        "sent and received text show local times without timestamping tools",
        async () => {
          for (const [role, index] of [
            ["assistant", 33],
            ["user", 34],
          ] as const) {
            const message = page
              .locator(".message." + role)
              .filter({ hasText: "Transcript message " + index + "." });
            const local = await page.evaluate(
              (ms) =>
                new Date(ms).toLocaleTimeString(undefined, {
                  hour: "2-digit",
                  minute: "2-digit",
                }),
              index,
            );
            await expect(message.locator("time")).toHaveText(local, { timeout: 1000 });
            await expect(message.locator("time")).toHaveAttribute(
              "datetime",
              new Date(index).toISOString(),
            );
          }
          await expect(
            page.locator(".tool-entry time, .message.custom time"),
          ).toHaveCount(0);
        },
      );
      await t.test(
        "image and message render without internal sizing text",
        async () => {
          await expect(page.getByText("HIDDEN_SYSTEM_NOTICE")).toHaveCount(0);
          await expect(page.getByText("HIDDEN_CUSTOM_NOTICE")).toHaveCount(0);
          await expect(page.getByText("Visible answer needed notice")).toBeVisible();
          await expect(page.getByAltText("Conversation image")).toHaveCount(1);
          await expect(
            page.getByText("Describe the attached image.", { exact: true }),
          ).toBeVisible();
          await expect(page.getByText(/\[Image: original 3024x4032/)).toHaveCount(0);
        },
      );
      await t.test(
        "composer stays at the viewport bottom while scrolling the conversation",
        async () => {
          for (const viewport of [
            { width: 402, height: 874 },
            { width: 402, height: 480 },
            { width: 1024, height: 874 },
          ]) {
            await page.setViewportSize(viewport);
            const positions = await page.evaluate(async () => {
              window.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
              const positions = [];
              for (const fraction of [0, 0.25, 0.5, 0.75, 1, 0.5, 0, 1]) {
                const end = window.chatPane.scrollHeight - window.chatPane.clientHeight;
                window.chatPane.scrollTo({ top: end * fraction, behavior: "instant" });
                await new Promise<void>((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
                );
                const box = document
                  .querySelector(".composer")!
                  .getBoundingClientRect();
                positions.push({
                  scrollY: window.chatPane.scrollTop,
                  gap: window.innerHeight - box.bottom,
                });
              }
              return positions;
            });
            for (const position of positions)
              assert(
                Math.abs(position.gap) < 3,
                `Composer moved from bottom: ${JSON.stringify({ viewport, position })}`,
              );
            const layout = await page.evaluate(() => {
              const composer = document
                .querySelector(".composer")!
                .getBoundingClientRect();
              const conversation = document
                .querySelector(".conversation")!
                .getBoundingClientRect();
              const rows = document.querySelectorAll("[data-history-row]");
              return {
                left: composer.left - conversation.left,
                right: composer.right - conversation.right,
                overlap:
                  rows[rows.length - 1]!.getBoundingClientRect().bottom - composer.top,
              };
            });
            assert(Math.abs(layout.left) < 2 && Math.abs(layout.right) < 2);
            assert(layout.overlap <= 0, "Composer covers the last history row");
          }
          await page.setViewportSize({ width: 402, height: 874 });
          // Model scrollable space below the app after mobile viewport changes.
          try {
            await page.evaluate(() => {
              document.body.style.paddingBottom = "320px";
              window.scrollTo({
                top: document.documentElement.scrollHeight,
                behavior: "instant",
              });
            });
            await expect
              .poll(() =>
                page
                  .locator(".composer")
                  .evaluate((element) =>
                    Math.abs(
                      window.innerHeight - element.getBoundingClientRect().bottom,
                    ),
                  ),
              )
              .toBeLessThan(3);
          } finally {
            await page.evaluate(() => {
              document.body.style.paddingBottom = "";
              window.scrollTo({
                top: document.documentElement.scrollHeight,
                behavior: "instant",
              });
            });
          }
        },
      );
      await t.test(
        "opens at the bottom instantly; smooth follow never pulls a reader down",
        async () => {
          const gap = () =>
            page.evaluate(
              () =>
                window.chatPane.scrollHeight -
                window.chatPane.scrollTop -
                window.chatPane.clientHeight,
            );
          await expect.poll(gap).toBeLessThan(3);
          const jump = page.getByRole("button", { name: "Jump to latest" });
          const initial = await page.evaluate(() => window.chatPane.scrollHeight);
          socket!.send(
            JSON.stringify({
              version: 1,
              sessionId: id,
              type: "message_end",
              data: {
                role: "assistant",
                timestamp: 1001,
                content: "New message. ".repeat(100),
              },
            }),
          );
          const result = await page.evaluate(async (initial) => {
            let start: number | undefined;
            const deadline = performance.now() + 2000;
            while (performance.now() < deadline) {
              const now = await new Promise<number>((resolve) =>
                requestAnimationFrame(resolve),
              );
              const height = window.chatPane.scrollHeight;
              if (height <= initial) continue;
              start ??= now;
              if (document.querySelector('[aria-label="Jump to latest"]'))
                return "flashed";
              if (
                height - window.chatPane.clientHeight - window.chatPane.scrollTop <=
                1
              )
                return now - start;
            }
            return "timeout";
          }, initial);
          assert(typeof result === "number" && result < 350, String(result));
          const reading = await page.evaluate(() => {
            window.dispatchEvent(new WheelEvent("wheel", { deltaY: -36 }));
            window.chatPane.scrollBy({ top: -36, behavior: "instant" });
            return window.chatPane.scrollTop;
          });
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              ),
          );
          await expect(jump).toBeHidden({ timeout: 50 });
          await expect(jump).toBeVisible({ timeout: 1000 });
          const receive = async (text: string) => {
            socket!.send(
              JSON.stringify({
                version: 1,
                sessionId: id,
                type: "message_end",
                data: { role: "assistant", content: text, timestamp: 1001 },
              }),
            );
            await expect(page.getByText(text, { exact: true })).toBeVisible();
          };
          await receive("Reading history");
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              ),
          );
          assert.equal(await page.evaluate(() => window.chatPane.scrollTop), reading);
          await page.evaluate(() =>
            window.chatPane.scrollTo({
              top: window.chatPane.scrollHeight,
              behavior: "instant",
            }),
          );
          await expect(jump).toBeHidden();
          await receive("Following again");
          await expect.poll(gap).toBeLessThan(3);
          await page.evaluate(() => {
            window.dispatchEvent(new Event("wheel"));
            window.chatPane.scrollTo({ top: 0, behavior: "instant" });
          });
          await expect
            .poll(() => page.evaluate(() => window.chatPane.scrollTop))
            .toBe(0);
          await page.waitForTimeout(80);
          socket!.send(
            JSON.stringify({
              version: 1,
              sessionId: id,
              type: "message_update",
              data: {
                role: "assistant",
                timestamp: 1002,
                content: "Streaming message. ".repeat(300),
              },
            }),
          );
          await expect(page.getByText(/Streaming message/)).toBeAttached();
          await expect(jump).toBeVisible();
          assert.equal(await page.evaluate(() => window.chatPane.scrollTop), 0);
          const input = page.getByRole("textbox", { name: "Message Pi" });
          const box = (await input.boundingBox())!;
          await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
          await expect(input).toBeFocused({ timeout: 1000 });
          await expect.poll(gap, { timeout: 1000 }).toBeLessThan(3);
          await page.evaluate(() => {
            window.dispatchEvent(new WheelEvent("wheel", { deltaY: -300 }));
            window.chatPane.scrollBy({ top: -300, behavior: "instant" });
          });
          await expect(jump).toBeVisible();
          await input.blur();
          await jump.click({ timeout: 2000 });
          await expect.poll(gap).toBeLessThan(3);
          await expect(jump).toBeHidden();
        },
      );
      await t.test(
        "tool summaries, global output toggles, sticky header and zoom guards",
        async () => {
          await expect(
            page.locator(".tool-summary").filter({ hasText: "Queued a memory" }),
          ).toBeVisible();
          await expect(page.locator(".tool-entry details")).toHaveCount(0);
          await expect(
            page.getByText("FULL_TOOL_ARGUMENT", { exact: false }),
          ).toHaveCount(0);
          const memory = page.getByRole("button", {
            name: /Expand tool output: Queued a memory/,
          });
          await memory.click();
          await expect(page.getByText(/FULL_TOOL_ARGUMENT/)).toBeVisible();
          await page
            .getByRole("button", { name: /Collapse tool output: Queued a memory/ })
            .click();
          await expect(page.getByText(/FULL_TOOL_ARGUMENT/)).toHaveCount(0);
          await expect(
            page.getByRole("button", { name: "Expand tool outputs" }),
          ).toHaveCount(0);
          await page.getByRole("button", { name: "Conversation settings" }).click();
          await page.getByRole("button", { name: "Expand tool outputs" }).click();
          await expect(page.getByText(/FULL_TOOL_ARGUMENT/)).toBeVisible();
          await page.getByRole("button", { name: "Expand reasoning" }).click();
          await page.getByRole("button", { name: "Close settings" }).click();
          await expect(
            page.getByText("PRIVATE_REASONING_FIXTURE", { exact: true }),
          ).toBeVisible();
          await page.evaluate(() =>
            window.chatPane.scrollTo({
              top: window.chatPane.scrollHeight,
              behavior: "instant",
            }),
          );
          assert((await page.locator("header").boundingBox())!.y >= 0);
          assert((await page.locator("header").boundingBox())!.y < 2);
          assert(
            await page.evaluate(
              () =>
                !document.dispatchEvent(
                  new Event("gesturestart", { cancelable: true }),
                ),
            ),
          );
          assert.equal(
            await page
              .getByRole("textbox", { name: "Message Pi" })
              .evaluate((e) => getComputedStyle(e).fontSize),
            "16px",
          );
        },
      );
      await t.test(
        "tool labels match the laptop skill renderer instead of raw markdown",
        async () => {
          await expect(
            page.locator(".tool-name").filter({ hasText: /^skill diagnosing-bugs$/ }),
          ).toBeVisible();
          await expect(
            page.getByText('✓ loaded skill "diagnosing-bugs"', { exact: true }),
          ).toBeVisible();
          await expect(
            page
              .locator(".tool-preview")
              .filter({ hasText: "## Private skill heading" }),
          ).toHaveCount(0);
          await page.getByRole("button", { name: "Conversation settings" }).click();
          await page.getByRole("button", { name: "Collapse tool outputs" }).click();
          await page.getByRole("button", { name: "Collapse reasoning" }).click();
          await page.getByRole("button", { name: "Close settings" }).click();
          if (process.env.PI_REMOTE_VISUAL_PROOF_DIR) {
            fs.mkdirSync(process.env.PI_REMOTE_VISUAL_PROOF_DIR, { recursive: true });
            await page.screenshot({
              path: path.join(process.env.PI_REMOTE_VISUAL_PROOF_DIR, "chat.png"),
            });
          }
        },
      );

      await t.test(
        "running subagent previews show live native output and yield to final results",
        async () => {
          const call = {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "live-child",
                name: "subagent",
                arguments: {
                  agent: "builder",
                  taskName: "Fix tests",
                  task: "Fix the tests",
                },
              },
            ],
          };
          const projected = await toolDisplay.messages([call], "/Users/fixture", id);
          socket!.send(
            JSON.stringify({
              version: 1,
              sessionId: id,
              type: "message_end",
              data: projected[0],
            }),
          );
          const send = (type: string, data: unknown) =>
            socket!.send(JSON.stringify({ version: 1, sessionId: id, type, data }));
          const preview = (text: string) => ({
            toolCallId: "live-child",
            toolDisplay: `subagent Builder #2 [user]\n↳ $ npm test\n${text}`,
            toolDisplayStyles: ["plain", "plain", "plain"],
          });
          send("tool_progress_snapshot", [preview("Reading source fixture")]);
          const child = page.locator('[data-history-row="tool:live-child"]');
          await expect(child.locator(".tool-summary")).toContainText("Builder #2");
          await expect(
            page.getByText("Reading source fixture", { exact: true }),
          ).toHaveCount(0);
          await child.getByRole("button").click();
          await expect(
            page.getByText("Reading source fixture", { exact: true }),
          ).toBeVisible();
          send("tool_progress", preview("Fixing failing test fixture"));
          await expect(
            page.getByText("Fixing failing test fixture", { exact: true }),
          ).toBeVisible();
          await expect(
            page.getByText("Reading source fixture", { exact: true }),
          ).toHaveCount(0);
          send("tool_progress", preview("<img src=x onerror=window.previewLeak=1>"));
          await expect(
            page.getByText("<img src=x onerror=window.previewLeak=1>", { exact: true }),
          ).toBeVisible();
          assert.equal(await page.evaluate("window.previewLeak"), undefined);
          const result = {
            role: "toolResult",
            toolCallId: "live-child",
            toolName: "subagent",
            content: [{ type: "text", text: "Child completed fixture" }],
            details: {
              agent: "builder",
              agentSource: "user",
              task: "Fix the tests",
              exitCode: 0,
              sessionLabel: "Builder #2",
              messages: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Child completed fixture" }],
                },
              ],
              usage: {
                input: 5,
                output: 3,
                cacheRead: 0,
                cacheWrite: 0,
                cost: 0,
                contextTokens: 0,
                turns: 1,
              },
            },
          };
          const final = await toolDisplay.messages([result], "/Users/fixture", id);
          send("message_end", final[0]);
          await expect(
            page.getByText("<img src=x onerror=window.previewLeak=1>", { exact: true }),
          ).toHaveCount(0);
          const completedLine = (final[0] as { toolDisplay: string }).toolDisplay
            .split("\n")
            .slice(1)
            .find((line) => line.includes("✓"));
          assert(completedLine);
          await expect(
            page.locator(".tool-preview").filter({ hasText: completedLine }),
          ).toBeVisible();
        },
      );

      await t.test(
        "compact codemode rows retain per-call expansion, every nested call and safe output",
        async () => {
          const callId = "compact-code";
          const description = "Inspecting compact details";
          const code = 'const text = "CODE_FIXTURE";\ntext(text);';
          extraHistory = [
            {
              role: "assistant",
              content: [
                { type: "text", text: "Before compact call" },
                {
                  type: "toolCall",
                  id: callId,
                  name: "codemode",
                  arguments: { description, code },
                },
                { type: "text", text: "After compact call" },
              ],
            },
          ];
          try {
            await page.reload();
            await expect(page.locator(".opening-indicator")).toHaveCount(0);
            const row = page.locator(`[data-history-row="tool:${callId}"]`);
            const summary = row.getByRole("button");
            await expect(summary).toContainText(description);
            await expect(summary).toHaveAttribute("aria-expanded", "false");
            await expect(row.locator(".tool-state")).toHaveText("⋯");
            await expect(row.locator(".tool-output")).toHaveCount(0);
            assert((await row.boundingBox())!.height <= 32);
            assert.equal(
              await row.evaluate((el) => getComputedStyle(el).borderLeftWidth),
              "0px",
            );
            await row.scrollIntoViewIfNeeded();
            if (process.env.PI_REMOTE_VISUAL_PROOF_DIR)
              await page.screenshot({
                path: path.join(
                  process.env.PI_REMOTE_VISUAL_PROOF_DIR,
                  "compact-tools.png",
                ),
              });
            await summary.focus();
            await page.keyboard.press("Enter");
            await expect(row.locator(".submitted-code")).toHaveText(code);
            await expect(row.getByText("Waiting for tool output…")).toBeVisible();
            const calls = Array.from({ length: 12 }, (_, i) => ({
              id: `${callId}/${i}`,
              name: "read",
              arguments: { path: `nested-source-${i}.ts` },
              status: i === 3 ? "error" : "ok",
              error: i === 3 ? "Caught nested failure" : undefined,
              durationMs: i + 1,
            }));
            calls.push({
              id: `${callId}/0/1`,
              name: "search",
              arguments: { path: "grandchild.ts" },
              status: "ok",
              error: undefined,
              durationMs: 1,
            });
            socket!.send(
              JSON.stringify({
                version: 1,
                sessionId: id,
                type: "tool_progress",
                data: {
                  toolCallId: callId,
                  toolDisplay: `⋯ ${description}\n✓ read nested-source-11.ts\nLIVE_CALL_FIXTURE`,
                  toolDisplayStyles: ["plain", "plain", "plain"],
                },
              }),
            );
            await expect(
              row.getByText("LIVE_CALL_FIXTURE", { exact: true }),
            ).toBeVisible();
            await expect(row.locator(".tool-summary .tool-state")).toHaveText("⋯");
            const result = {
              role: "toolResult",
              toolCallId: callId,
              toolName: "codemode",
              isError: false,
              content: [
                {
                  type: "text",
                  text: "CODEMODE_OUTPUT_FIXTURE\n" + "long output ".repeat(300),
                },
              ],
              nestedCalls: { calls, complete: true },
              details: {
                calls: calls.map((c) => ({
                  id: c.id,
                  name: c.name,
                  args: "native preview",
                  status: c.status,
                })),
              },
            };
            const [projected] = await toolDisplay.messages(
              [result],
              "/Users/fixture",
              id,
            );
            socket!.send(
              JSON.stringify({
                version: 1,
                sessionId: id,
                type: "message_end",
                data: projected,
              }),
            );
            await expect(summary).toHaveAttribute("aria-expanded", "true");
            await expect(
              row.getByText("LIVE_CALL_FIXTURE", { exact: true }),
            ).toHaveCount(0);
            await expect(row.locator(".tool-summary .tool-state")).toHaveText("✓");
            await expect(row.locator(".nested-calls li")).toHaveCount(13);
            await expect(
              row.getByText("Caught nested failure", { exact: true }),
            ).toBeVisible();
            await expect(row.getByText(/CODEMODE_OUTPUT_FIXTURE/)).toBeVisible();
            await expect(row.getByText(/grandchild.ts/)).toBeVisible();
            assert(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth,
              ),
            );
            const order = await page
              .locator("[data-history-row]")
              .evaluateAll((elements) => elements.map((el) => el.textContent));
            const before = order.findIndex((text) =>
              text?.includes("Before compact call"),
            );
            const tool = order.findIndex((text) =>
              text?.includes("Inspecting compact details"),
            );
            const after = order.findIndex((text) =>
              text?.includes("After compact call"),
            );
            assert(before >= 0 && before < tool && tool < after);
            if (process.env.PI_REMOTE_VISUAL_PROOF_DIR)
              await row.screenshot({
                path: path.join(
                  process.env.PI_REMOTE_VISUAL_PROOF_DIR,
                  "expanded-codemode.png",
                ),
              });
            await summary.click();
            await expect(row.locator(".tool-output")).toHaveCount(0);
            const failed = await toolDisplay.messages(
              [
                {
                  role: "assistant",
                  content: [
                    {
                      type: "toolCall",
                      id: "compact-error",
                      name: "codemode",
                      arguments: {
                        description: "Failing compact fixture",
                        code: "throw Error();",
                      },
                    },
                  ],
                },
                {
                  role: "toolResult",
                  toolCallId: "compact-error",
                  toolName: "codemode",
                  isError: true,
                  content: [
                    { type: "text", text: "<img src=x onerror=window.compactLeak=1>" },
                  ],
                  details: { calls: [] },
                },
              ],
              "/Users/fixture",
              id,
            );
            for (const data of failed)
              socket!.send(
                JSON.stringify({
                  version: 1,
                  sessionId: id,
                  type: "message_end",
                  data,
                }),
              );
            const failure = page.locator('[data-history-row="tool:compact-error"]');
            await expect(failure.locator(".tool-state")).toHaveText("✗");
            await expect(failure.locator(".tool-output")).toHaveCount(0);
            await failure.getByRole("button").click();
            await expect(
              failure.locator("pre").filter({ hasText: "<img src=x" }),
            ).toBeVisible();
            await expect(failure.locator("img")).toHaveCount(0);
            assert.equal(await page.evaluate("window.compactLeak"), undefined);
          } finally {
            extraHistory = [];
            await page.reload();
          }
        },
      );
      const publish = async (next: typeof prompt) => {
        prompt = next;
        socket!.send(
          JSON.stringify({
            version: 1,
            sessionId: id,
            sequence: ++promptSequence,
            type: "prompt",
            data: next ?? null,
          }),
        );
      };
      await page.getByRole("textbox", { name: "Message Pi" }).fill("Keep this draft");
      await page.evaluate(() =>
        window.chatPane.scrollTo(0, window.chatPane.scrollHeight),
      );
      const question = {
        id: "question-one",
        title: "Choose blue or green.",
        options: ["blue", "green"],
        deadline: 1801000,
        state: "pending",
      };
      await publish(question);
      await t.test(
        "an arriving question is actionable without scrolling up",
        async () => {
          const green = page.getByRole("button", { name: "green", exact: true });
          await expect(green).toBeInViewport({ ratio: 1 });
          assert.equal(submissions.length, 0);
          await green.click();
          await expect.poll(() => submissions.length).toBe(1);
          assert.deepEqual(submissions[0], {
            action: "answer",
            promptId: question.id,
            answer: "green",
          });
          await publish(undefined);
          await expect(green).toHaveCount(0);
          await expect(page.getByRole("textbox", { name: "Message Pi" })).toHaveValue(
            "Keep this draft",
          );
        },
      );
      await t.test(
        "choices remain reachable with a reduced keyboard viewport",
        async () => {
          await page.setViewportSize({ width: 402, height: 480 });
          await publish({ ...question, id: "question-two" });
          await expect(
            page.getByRole("button", { name: "green", exact: true }),
          ).toBeInViewport({ ratio: 1 });
        },
      );
      await t.test(
        "Enter answers the question without sending the saved draft",
        async () => {
          await page.getByRole("textbox", { name: "Answer Pi" }).fill("violet");
          await page.getByRole("textbox", { name: "Answer Pi" }).press("Enter");
          await expect.poll(() => submissions.length).toBe(2);
          assert.deepEqual(submissions[1], {
            action: "answer",
            promptId: "question-two",
            answer: "violet",
          });
          await page.getByRole("textbox", { name: "Answer Pi" }).fill("Old answer");
          await publish({ ...question, id: "question-three" });
          await expect(page.getByRole("textbox", { name: "Answer Pi" })).toHaveValue(
            "",
          );
          await expect(
            page.getByRole("button", { name: "Answer", exact: true }),
          ).toBeDisabled();
          assert.equal(submissions.length, 2);
        },
      );
      await t.test(
        "long multi-select questions scroll within the bottom panel",
        async () => {
          await publish({
            ...question,
            id: "question-four",
            multiSelect: true,
            options: Array.from({ length: 40 }, (_, index) => `Choice ${index}`),
          });
          const submit = page.getByRole("button", { name: "Submit selections" });
          await expect(submit).toBeDisabled();
          const panel = page.locator(".composer");
          await expect
            .poll(() =>
              page.evaluate(
                () =>
                  window.chatPane.scrollHeight -
                  window.chatPane.scrollTop -
                  window.chatPane.clientHeight,
              ),
            )
            .toBeLessThan(3);
          // A browser restoring focus scroll is not a gesture to read older messages.
          await page.evaluate(() => {
            window.chatPane.scrollTo({
              top: window.chatPane.scrollTop - 185,
              behavior: "instant",
            });
            window.dispatchEvent(new Event("scroll"));
            window.dispatchEvent(new Event("resize"));
          });
          await expect
            .poll(() =>
              page.evaluate(
                () =>
                  window.chatPane.scrollHeight -
                  window.chatPane.scrollTop -
                  window.chatPane.clientHeight,
              ),
            )
            .toBeLessThan(3);
          const beforeScroll = await panel.evaluate((element) => ({
            documentY: window.chatPane.scrollTop,
            height: element.clientHeight,
            contentHeight: element.scrollHeight,
          }));
          assert(beforeScroll.contentHeight > beforeScroll.height);
          await page.getByRole("checkbox", { name: "Choice 39", exact: true }).check();
          await submit.click();
          const afterScroll = await panel.evaluate((element) => ({
            documentY: window.chatPane.scrollTop,
            panelY: element.scrollTop,
          }));
          assert(afterScroll.panelY > 0);
          assert.equal(afterScroll.documentY, beforeScroll.documentY);
          await expect.poll(() => submissions.length).toBe(3);
          assert.deepEqual(submissions[2], {
            action: "answer",
            promptId: "question-four",
            answer: ["Choice 39"],
          });
          await publish({ ...question, id: "question-five", multiSelect: true });
          await expect(submit).toBeDisabled();
          await expect(
            page.getByRole("checkbox", { name: "green", exact: true }),
          ).not.toBeChecked();
          await publish(undefined);
          await expect(page.getByRole("textbox", { name: "Message Pi" })).toHaveValue(
            "Keep this draft",
          );
          assert.equal(
            submissions.some((command) => command.action === "message"),
            false,
          );
        },
      );
      await t.test(
        "a new question recovered through metadata replaces a completed question",
        async () => {
          await publish({ ...question, id: "completed-question", state: "resolved" });
          await expect(page.getByRole("textbox", { name: "Answer Pi" })).toHaveCount(0);
          promptSequence++;
          prompt = {
            ...question,
            id: "next-question",
            title: "Choose the next decision",
            options: ["Next choice", "Other choice"],
          };
          socket!.send(
            JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
          );
          await expect(
            page.getByRole("button", { name: "Next choice", exact: true }),
          ).toBeVisible();
          await expect(
            page.getByText("Choose the next decision", { exact: true }),
          ).toBeVisible();
          await publish(undefined);
          await expect(page.getByRole("textbox", { name: "Message Pi" })).toHaveValue(
            "Keep this draft",
          );
        },
      );
      await t.test(
        "delivery foldouts are absent and failures stay visible",
        async () => {
          await expect(page.getByText("Delivery", { exact: true })).toHaveCount(0);
          socket!.send(
            JSON.stringify({
              version: 1,
              sessionId: id,
              sequence: 2,
              type: "command.status",
              data: { id: "fixture-rejected", status: "rejected" },
            }),
          );
          await expect(
            page.getByRole("status").filter({ hasText: "rejected" }),
          ).toBeVisible();
          socket!.send(
            JSON.stringify({
              version: 1,
              sessionId: id,
              sequence: 3,
              type: "command.status",
              data: { id: "fixture-unknown", status: "delivery_unknown" },
            }),
          );
          await expect(
            page.getByRole("status").filter({ hasText: "rejected" }),
          ).toBeVisible();
          await expect(
            page.getByText(/another submission may duplicate work/),
          ).toBeVisible();
          await expect(page.locator(".delivery details")).toHaveCount(0);
          assert.equal(submissions.length, 3);
        },
      );
      await t.test(
        "a sent bubble gets a tick only after native persistence",
        async () => {
          actionStatus = "forwarded";
          await page
            .getByRole("textbox", { name: "Message Pi" })
            .fill("Native receipt fixture");
          await page.getByRole("button", { name: "Send message" }).click();
          await expect(page.locator(".outgoing-message")).toHaveCount(1);
          await expect(
            page.getByRole("status", { name: "Received by your laptop", exact: true }),
          ).toHaveCount(0);
          const commandId = commandIds.at(-1)!;
          socket!.send(
            JSON.stringify({
              version: 1,
              sessionId: id,
              type: "command.status",
              data: { id: commandId, status: "accepted_by_owner" },
            }),
          );
          socket!.send(
            JSON.stringify({
              version: 1,
              sessionId: id,
              type: "message_end",
              data: {
                role: "user",
                timestamp: 9900,
                content: `<!-- pi-remote-command:${commandId} -->\nNative receipt fixture`,
              },
            }),
          );
          await expect(
            page.locator(".message.user").filter({ hasText: "Native receipt fixture" }),
          ).toHaveCount(1);
          await expect(page.locator(".outgoing-message")).toHaveCount(0);
          await expect(
            page.getByRole("status", { name: "Received by your laptop", exact: true }),
          ).toHaveCount(0);
          socket!.send(
            JSON.stringify({
              version: 1,
              sessionId: id,
              type: "command.status",
              data: { id: commandId, status: "persisted" },
            }),
          );
          await expect(
            page.getByRole("status", { name: "Received by your laptop", exact: true }),
          ).toBeVisible();
          await expect(page.locator(".message.user .receipt svg")).toHaveCount(1);
          actionStatus = "persisted";
        },
      );
      await t.test(
        "live working status matches laptop wording and clears when finished",
        async () => {
          for (const message of ["Thinking...", "Storing to memory…", "Bashing..."]) {
            socket!.send(
              JSON.stringify({
                version: 1,
                type: "working_status",
                sessionId: id,
                data: { message },
              }),
            );
            await expect(page.locator(".working-status")).toHaveText(message);
            await expect(page.locator(".working-status svg.spinning")).toHaveCount(1);
          }
          socket!.send(
            JSON.stringify({
              version: 1,
              type: "working_status",
              sessionId: id,
              data: { message: null },
            }),
          );
          await expect(page.locator(".working-status")).toHaveCount(0);
        },
      );
      await t.test(
        "running jobs stay folded until tapped and clear on completion",
        async () => {
          runningJobs = ["Build mobile app", "Check WebKit"];
          socket!.send(
            JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
          );
          const jobs = page.getByRole("button", { name: "2 background jobs" });
          await expect(jobs).toBeVisible({ timeout: 1500 });
          await expect(page.getByText("Build mobile app")).toBeHidden();
          await jobs.tap();
          await expect(page.getByText("Build mobile app")).toBeVisible();
          await expect(page.getByText("Check WebKit")).toBeVisible();
          runningJobs = [];
          socket!.send(
            JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
          );
          await expect(jobs).toHaveCount(0);
          await expect(page.getByText("Check WebKit")).toHaveCount(0);
        },
      );
      await t.test("home separates active sessions from folder history", async () => {
        await page.setViewportSize({ width: 402, height: 874 });
        await publish(undefined);
        extraSessions = [
          "running",
          "idle",
          "waiting",
          "answer_needed",
          "stopped",
          "interrupted",
          "disconnected",
          "stopping",
        ].map((state, index) => ({
          ...session(),
          sessionId: `00000000-0000-4000-8000-00000000000${index}`,
          name: `Home ${state} fixture`,
          state,
        }));
        extraSessions.push({
          ...session(),
          sessionId: "00000000-0000-4000-8000-000000000009",
          name: "Private active fixture",
          cwd: "/private/fixture",
          state: "running",
        });
        for (const [index, name] of ["Untitled", " untitled ", "UNTITLED"].entries())
          extraSessions.push({
            ...session(),
            sessionId: `00000000-0000-4000-8000-00000000001${index}`,
            name,
          });
        await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
        const active = page.getByRole("region", {
          name: "Active sessions",
          exact: true,
        });
        const folders = page.getByRole("region", { name: "Folders", exact: true });
        await expect(active.getByRole("link")).toHaveCount(5);
        const row = active.getByRole("link").first();
        await page.mouse.move(0, 0);
        const border = await row.evaluate(
          (el) => getComputedStyle(el).borderBottomColor,
        );
        await row.hover();
        const box = await row.boundingBox();
        assert(box);
        await page.mouse.down();
        await page.mouse.move(box.x + 30, box.y + 35);
        await page.mouse.up();
        assert.equal(
          await row.evaluate((el) => getComputedStyle(el).borderBottomColor),
          border,
          "Dragging list rows must not create a green border",
        );
        await expect(active.getByRole("link", { name: /untitled/i })).toHaveCount(0);
        for (const state of ["running", "idle", "waiting", "answer_needed"])
          await expect(
            active.getByRole("link", { name: new RegExp(`Home ${state} fixture`) }),
          ).toHaveCount(1);
        await expect(page.getByText("Private active fixture")).toHaveCount(0);
        await expect(folders.locator("button.folder")).toHaveCount(1);
        const top = await active.boundingBox(),
          bottom = await folders.boundingBox();
        assert(top && bottom && top.y < bottom.y);
        const search = page.getByRole("searchbox", {
          name: "Search sessions and folders",
        });
        await search.fill("running");
        await expect(active.getByRole("link")).toHaveCount(1);
        await expect(folders.locator("button.folder")).toHaveCount(0);
        await search.fill("");
        const screenshots = process.env.PI_REMOTE_VISUAL_PROOF_DIR;
        if (screenshots) {
          fs.mkdirSync(screenshots, { recursive: true });
          await page.screenshot({
            path: path.join(screenshots, "home-active-folders.png"),
            fullPage: true,
          });
        }
        extraSessions = [];
        stopped = true;
        socket!.send(
          JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
        );
        await expect(active.getByRole("link")).toHaveCount(0);
        await expect(
          active.getByText("No active sessions", { exact: true }),
        ).toBeVisible();
        stopped = false;
        socket!.send(
          JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
        );
        const live = active.getByRole("link", { name: /Phone layout fixture/ });
        await expect(live).toHaveCount(1);
        await live.click();
        await expect(page.getByRole("textbox", { name: "Message Pi" })).toBeVisible();
        await page.getByRole("button", { name: "Go back", exact: true }).click();
        await expect(
          page.getByRole("region", { name: "Active sessions", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("region", { name: "Folders", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Back to folders", exact: true }),
        ).toHaveCount(0);
        assert.equal(folderRequests.length, 0);
      });
      await t.test(
        "conversation slides in from the right and back out to the right",
        async () => {
          try {
            for (const entering of [true, false]) {
              const link = entering
                ? page.getByRole("link", { name: /Phone layout fixture/ }).first()
                : page.getByRole("button", { name: "Go back" });
              await link.click();
              await page.waitForFunction(
                (entering) =>
                  document.getAnimations().some((animation) => {
                    const effect = animation.effect as KeyframeEffect;
                    const frames = effect?.getKeyframes();
                    if (!frames?.length) return false;
                    if (effect.getTiming().direction === "reverse") frames.reverse();
                    const right = entering ? frames[0] : frames.at(-1);
                    return String(right?.transform).includes("100%");
                  }),
                entering,
                { timeout: 1200 },
              );
              await page.evaluate(() =>
                Promise.allSettled(
                  document
                    .getAnimations()
                    .filter((a) => a.effect?.getTiming().iterations !== Infinity)
                    .map((a) => a.finished),
                ),
              );
            }
          } finally {
            if (await page.getByRole("button", { name: "Go back" }).isVisible())
              await page.getByRole("button", { name: "Go back" }).click();
          }
        },
      );
      await t.test("browser Back returns to Home without a second slide", async () => {
        await page
          .getByRole("link", { name: /Phone layout fixture/ })
          .first()
          .click();
        await expect(page.getByRole("textbox", { name: "Message Pi" })).toBeVisible();
        await page.evaluate(async () => {
          await Promise.allSettled(
            document
              .getAnimations()
              .filter((a) => a.effect?.getTiming().iterations !== Infinity)
              .map((a) => a.finished),
          );
          (window as unknown as { __goBack: () => void }).__goBack();
        });
        await expect(
          page.getByRole("heading", { name: "Conversations", exact: true }),
        ).toBeVisible();
        const replay = await page.evaluate(async () => {
          for (let i = 0; i < 5; i++) {
            await new Promise(requestAnimationFrame);
            if (
              document
                .getAnimations()
                .some((a) =>
                  (a.effect as KeyframeEffect)
                    ?.getKeyframes()
                    .some((frame) => String(frame.transform).includes("100%")),
                )
            )
              return true;
          }
          return false;
        });
        assert.equal(replay, false);
      });
      await t.test(
        "Home sorts active sessions by status, repository and name and keeps status colours",
        async () => {
          extraSessions = [
            {
              ...session(),
              sessionId: "00000000-0000-4000-8000-000000000041",
              cwd: "/Users/fixture/apple",
              name: "Newest idle",
              state: "idle",
              lastActivity: 9000,
            },
            {
              ...session(),
              sessionId: "00000000-0000-4000-8000-000000000042",
              cwd: "/Users/fixture/apple",
              name: "Older running",
              state: "running",
              lastActivity: 1,
            },
            {
              ...session(),
              sessionId: "00000000-0000-4000-8000-000000000043",
              cwd: "/Users/fixture/Zebra",
              name: "Answer needed",
              state: "answer_needed",
              lastActivity: 8000,
            },
            {
              ...session(),
              sessionId: "00000000-0000-4000-8000-000000000044",
              name: "Failed run",
              completion: {
                id: "00000000-0000-4000-8000-000000000054",
                outcome: "failed",
              },
            },
            {
              ...session(),
              sessionId: "00000000-0000-4000-8000-000000000045",
              name: "Finished run",
              completion: {
                id: "00000000-0000-4000-8000-000000000055",
                outcome: "finished",
              },
            },
          ];
          extraSessions.push({
            ...session(),
            sessionId: "00000000-0000-4000-8000-000000000046",
            name: "Another idle",
            state: "idle",
          });
          extraFolders = [
            { cwd: "/Users/fixture/Zebra", count: 1, lastActivity: 2000 },
            { cwd: "/Users/fixture/apple", count: 1, lastActivity: 1 },
            { cwd: "/Users/fixture/Banana", count: 1, lastActivity: 3000 },
          ];
          await page.waitForLoadState("networkidle");
          await page.reload();
          await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
          const active = page.getByRole("region", { name: "Active sessions" });
          await expect(active.locator("h3")).toHaveText([
            "Failed run",
            "Answer needed",
            "Finished run",
            "Older running",
            "Newest idle",
            "Another idle",
            "Phone layout fixture",
          ]);
          const avatar = (name: string) =>
            active.getByRole("link", { name: new RegExp(name) }).locator(".avatar");
          await expect
            .poll(() =>
              avatar("Phone layout fixture")
                .locator("img")
                .evaluate((el: HTMLImageElement) => el.naturalWidth),
            )
            .toBeGreaterThan(0);
          const symbol = (name: string) =>
            avatar(name)
              .locator("svg")
              .evaluate((el) => el.innerHTML);
          assert.equal(await symbol("Newest idle"), await symbol("Older running"));
          assert.notEqual(await symbol("Newest idle"), await symbol("Answer needed"));
          for (const [name, colour] of [
            ["Older running", "rgb(240, 207, 132)"],
            ["Finished run", "rgb(37, 211, 102)"],
            ["Newest idle", "rgb(165, 177, 184)"],
            ["Failed run", "rgb(255, 107, 107)"],
            ["Answer needed", "rgb(196, 160, 255)"],
          ])
            await expect(
              active.getByRole("link", { name: new RegExp(name!) }).locator(".dot"),
            ).toHaveCSS("background-color", colour!);
          await expect(page.locator("button.folder h3")).toHaveText([
            "apple",
            "Banana",
            "fixture",
            "Zebra",
          ]);
          extraSessions = [];
          extraFolders = [];
          await page.waitForLoadState("networkidle");
          await page.reload();
          await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
        },
      );
      await t.test(
        "Home search filters sessions without marking them read",
        async () => {
          const active = page.getByRole("region", { name: "Active sessions" });
          const row = active.getByRole("link", { name: /Phone layout fixture/ });
          const check = page.getByRole("button", { name: "Mark all as read" });
          const before = acknowledgementCount;
          completion = {
            id: "00000000-0000-4000-8000-000000000062",
            outcome: "finished",
          };
          socket!.send(
            JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
          );
          await expect(row.locator(".state")).toHaveText("finished");
          await expect(check).toHaveCount(0);
          const search = page.getByRole("searchbox");
          await search.fill("no matching conversation");
          await expect(row).toHaveCount(0);
          await search.fill("");
          await expect(row.locator(".state")).toHaveText("finished");
          assert.equal(acknowledgementCount, before);
        },
      );
      await t.test(
        "entry and app resume acknowledge finished conversations",
        async () => {
          const active = page.getByRole("region", { name: "Active sessions" });
          const row = active.getByRole("link", { name: /Phone layout fixture/ });
          const before = acknowledgementCount;
          completion = {
            id: "00000000-0000-4000-8000-000000000060",
            outcome: "finished",
          };
          socket!.send(
            JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
          );
          await expect(row.locator(".state")).toHaveText("finished");
          assert.equal(acknowledgementCount, before);
          await row.click();
          await expect(page.locator(".opening-indicator")).toHaveCount(0);
          await expect.poll(() => acknowledgementCount).toBe(before + 1);
          completion = {
            id: "00000000-0000-4000-8000-000000000061",
            outcome: "finished",
          };
          socket!.send(
            JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
          );
          await page.waitForLoadState("networkidle");
          assert.equal(acknowledgementCount, before + 1);
          await page.evaluate("window.__connectionAuth.visible=false");
          await page.evaluate("window.__connectionAuth.visible=true");
          await expect.poll(() => completion).toBe(undefined);
          await page.getByRole("button", { name: "Go back", exact: true }).click();
          await expect(row.locator(".state")).toHaveText("idle");
        },
      );
      await t.test(
        "opening a conversation shows an immediate spinner until the transcript is ready",
        async () => {
          let release!: () => void;
          historyGate = new Promise((resolve) => (release = resolve));
          try {
            await page
              .getByRole("region", { name: "Active sessions", exact: true })
              .getByRole("link", { name: /Phone layout fixture/ })
              .click();
            await expect(
              page.getByRole("status").filter({ hasText: "Opening conversation" }),
            ).toBeVisible();

            await expect(page.locator(".transcript")).toBeHidden();
            await expect
              .poll(() =>
                page
                  .locator(".composer")
                  .evaluate((el) =>
                    Math.abs(innerHeight - el.getBoundingClientRect().bottom),
                  ),
              )
              .toBeLessThan(3);
            await expect
              .poll(() =>
                page.evaluate(() => {
                  const spinner = document
                    .querySelector(".opening-indicator .loading-indicator")!
                    .getBoundingClientRect();
                  const header = document
                    .querySelector("header")!
                    .getBoundingClientRect();
                  const composer = document
                    .querySelector(".composer")!
                    .getBoundingClientRect();
                  return Math.abs(
                    spinner.top +
                      spinner.height / 2 -
                      (header.bottom + composer.top) / 2,
                  );
                }),
              )
              .toBeLessThan(3);
            const screenshots = process.env.PI_REMOTE_VISUAL_PROOF_DIR;
            if (screenshots)
              await page.screenshot({
                path: path.join(screenshots, "opening-conversation.png"),
              });
            release();
            await expect(
              page.getByRole("status").filter({ hasText: "Opening conversation" }),
            ).toHaveCount(0);
            await expect(
              page.getByRole("textbox", { name: "Message Pi" }),
            ).toBeVisible();
            await expect
              .poll(() =>
                page.evaluate(
                  () =>
                    window.chatPane.scrollHeight -
                    window.chatPane.scrollTop -
                    window.chatPane.clientHeight,
                ),
              )
              .toBeLessThan(3);
          } finally {
            release();
            historyGate = undefined;
          }
        },
      );

      await t.test(
        "typing stays inside the visible phone viewport as the keyboard opens and pans",
        async () => {
          const input = page.getByRole("textbox", { name: "Message Pi" });
          await page.setViewportSize({ width: 402, height: 874 });
          await input.tap();
          try {
            for (const [left, top, height, event] of [
              [24, 0, 390, "resize"],
              [32, 86, 390, "scroll"],
              [32, 86, 244, "resize"],
            ] as const) {
              const gaps = await page.evaluate(
                async ({ left, top, height, event }) => {
                  const viewport = window.visualViewport!;
                  for (const [key, value] of Object.entries({
                    offsetLeft: left,
                    offsetTop: top,
                    width: 350,
                    height,
                  }))
                    Object.defineProperty(viewport, key, { value, configurable: true });
                  viewport.dispatchEvent(new Event(event));
                  const gaps = [];
                  const pane = window.chatPane;
                  if (top === 0) {
                    for (let frame = 0; frame < 32; frame++) {
                      gaps.push(pane.scrollHeight - pane.scrollTop - pane.clientHeight);
                      if (gaps.at(-1)! <= 1) break;
                      await new Promise(requestAnimationFrame);
                    }
                  }
                  return gaps;
                },
                { left, top, height, event },
              );
              if (top === 0) {
                assert(
                  gaps.some((gap) => gap > 1 && gap < gaps[0]! - 1),
                  JSON.stringify(gaps),
                );
                assert(gaps.at(-1)! <= 1, JSON.stringify(gaps));
              }
              await page.evaluate(() => {
                document.body.style.paddingBottom = "calc(100vh + 180px)";
              });
              await input.blur();
              const field = (await input.boundingBox())!;
              await page.touchscreen.tap(field.x + 18, field.y + field.height / 2);
              await expect(input).toBeFocused({ timeout: 1000 });
              await input.fill(height < 300 ? "/" : "A long draft\n".repeat(9));
              await expect
                .poll(
                  async () => {
                    const box = (await input.boundingBox())!;
                    const action = (await page
                      .getByRole("button", { name: "Send message", exact: true })
                      .boundingBox())!;
                    return {
                      left: box.x - left,
                      right: left + 350 - action.x - action.width,
                      bottom: Math.round(top + height - box.y - box.height),
                      visible: box.y >= top,
                    };
                  },
                  { timeout: 1200 },
                )
                .toEqual({ left: 12, right: 12, bottom: 8, visible: true });
              await expect(input).toBeFocused();
              await expect(input).toHaveCSS("outline-style", "none");
              if (event === "scroll") {
                await expect
                  .poll(() =>
                    page.evaluate(
                      () =>
                        window.chatPane.scrollHeight -
                        window.chatPane.clientHeight -
                        window.chatPane.scrollTop,
                    ),
                  )
                  .toBeLessThanOrEqual(1);
                const displacement = await page.evaluate(async () => {
                  for (const offset of [110, 40, 150, 0, 86]) {
                    window.scrollTo({ top: offset, behavior: "instant" });
                    await new Promise(requestAnimationFrame);
                  }
                  return window.scrollY;
                });
                assert(displacement > 0);
              }
              await expect
                .poll(() =>
                  page.evaluate(() => {
                    const last = [...document.querySelectorAll("[data-history-row]")]
                      .filter((row) => row.getBoundingClientRect().height > 0)
                      .at(-1)!;
                    const top = document
                      .querySelector(".composer")!
                      .getBoundingClientRect().top;
                    const gap = top - last.getBoundingClientRect().bottom;
                    return (
                      window.chatPane.getBoundingClientRect().bottom <= top &&
                      gap >= 0 &&
                      gap < 20
                    );
                  }),
                )
                .toBe(true);
              if (event === "scroll") {
                const positions = await page.evaluate(async () => {
                  const viewport = window.visualViewport!;
                  await new Promise(requestAnimationFrame);
                  await new Promise(requestAnimationFrame);
                  const positions = [];
                  for (const offset of [0, 86, 0, 86, 0, 86]) {
                    Object.defineProperty(viewport, "offsetTop", {
                      value: offset,
                      configurable: true,
                    });
                    viewport.dispatchEvent(new Event("scroll"));
                    await new Promise(requestAnimationFrame);
                    await new Promise(requestAnimationFrame);
                    const last = document.querySelectorAll("[data-history-row]");
                    positions.push({
                      scroll: window.scrollY,
                      bottom:
                        last[last.length - 1]!.getBoundingClientRect().bottom - offset,
                    });
                  }
                  return positions;
                });
                for (const key of ["scroll", "bottom"] as const) {
                  const values = positions.map((p) => p[key]);
                  assert(
                    Math.max(...values) - Math.min(...values) <= 1,
                    JSON.stringify(positions),
                  );
                }
              }
            }
          } finally {
            await page.evaluate(() => {
              const viewport = window.visualViewport!;
              document.body.style.paddingBottom = "";
              for (const key of ["offsetLeft", "offsetTop", "width", "height"])
                Reflect.deleteProperty(viewport, key);
              viewport.dispatchEvent(new Event("resize"));
            });
            await input.fill("");
            await input.blur();
          }
          const box = (await input.boundingBox())!;
          await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
          await expect(input).toBeFocused({ timeout: 1000 });
          await input.blur();
        },
      );
      await t.test(
        "empty conversations keep the composer at the bottom through resizing and multiline drafts",
        async () => {
          emptyHistory = true;
          try {
            await page.waitForLoadState("networkidle");
            await page.reload();
            await expect(page.locator(".opening-indicator")).toHaveCount(0);
            await expect
              .poll(() =>
                page
                  .locator(".composer")
                  .evaluate((el) =>
                    Math.abs(innerHeight - el.getBoundingClientRect().bottom),
                  ),
              )
              .toBeLessThan(3);
            await page.setViewportSize({ width: 402, height: 480 });
            await page
              .getByRole("textbox", { name: "Message Pi" })
              .fill("A multiline draft\n".repeat(10));
            await expect
              .poll(() =>
                page
                  .locator(".composer")
                  .evaluate((el) =>
                    Math.abs(innerHeight - el.getBoundingClientRect().bottom),
                  ),
              )
              .toBeLessThan(3);
            await page.getByRole("textbox", { name: "Message Pi" }).fill("");
          } finally {
            emptyHistory = false;
            await page.setViewportSize({ width: 402, height: 874 });
            await page.waitForLoadState("networkidle");
            await page.reload();
          }
        },
      );

      await t.test(
        "Home waits for newer live refresh after its browse request has finished",
        async () => {
          await page.waitForLoadState("networkidle");
          const requests: Route[] = [];
          const pending = new Set<Route>();
          const intercept = (route: Route) => {
            requests.push(route);
            pending.add(route);
          };
          let release!: () => void;
          homeGate = new Promise((resolve) => (release = resolve));
          await page.route("**/api/v1/sessions", intercept);
          try {
            await page.evaluate(
              "window.__homeSessions.homeListing=[];window.__homeSessions.folders=[];window.__homeSessions.homeLoaded=true",
            );
            await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
            await expect.poll(() => requests.length).toBe(2);
            const first = requests[0]!;
            pending.delete(first);
            await first.fulfill({ json: [] });
            release();
            homeGate = undefined;
            await expect
              .poll(() => page.evaluate("window.__connectionAuth.pending"))
              .toBe(1);
            await page.evaluate(
              () =>
                new Promise((resolve) =>
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => resolve(null)),
                  ),
                ),
            );
            const active = page.getByRole("region", {
              name: "Active sessions",
              exact: true,
            });
            await expect(
              active.getByRole("status").filter({ hasText: "Loading active sessions" }),
            ).toBeVisible();
            await expect(
              page.getByText("No active sessions", { exact: true }),
            ).toHaveCount(0);
            const latest = requests[1]!;
            pending.delete(latest);
            await latest.fulfill({ json: [session()] });
            await expect(
              active.getByRole("link", { name: /Phone layout fixture/ }),
            ).toBeVisible();
          } finally {
            release();
            homeGate = undefined;
            await page.unroute("**/api/v1/sessions", intercept);
            for (const route of pending) await route.fulfill({ json: [] });
            await page.waitForLoadState("networkidle");
            await page.reload();
          }
        },
      );
      await t.test(
        "background session invalidation shows loading without a new browse",
        async () => {
          await page.waitForLoadState("networkidle");
          emptyHomeListing = true;
          let release = () => {};
          try {
            await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
            await expect(
              page.getByText("No active sessions", { exact: true }),
            ).toBeVisible();
            homeGate = new Promise((resolve) => (release = resolve));
            emptyHomeListing = false;
            socket!.send(
              JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
            );
            const active = page.getByRole("region", {
              name: "Active sessions",
              exact: true,
            });
            await expect(
              active.getByRole("status").filter({ hasText: "Loading active sessions" }),
            ).toBeVisible();
            await expect(
              page.getByText("No active sessions", { exact: true }),
            ).toHaveCount(0);
            release();
            await expect(
              active.getByRole("link", { name: /Phone layout fixture/ }),
            ).toBeVisible();
          } finally {
            release();
            homeGate = undefined;
            emptyHomeListing = false;
            await page.waitForLoadState("networkidle");
            await page.reload();
          }
        },
      );
      await t.test(
        "Home shows loading instead of empty claims until requests settle",
        async () => {
          await page.waitForLoadState("networkidle");
          let release!: () => void;
          const failListing = (route: Route) =>
            route.fulfill({ status: 503, json: { error: "session_list_unavailable" } });
          homeGate = new Promise((resolve) => (release = resolve));
          try {
            await page.evaluate(
              "window.__homeSessions.homeListing=[];window.__homeSessions.folders=[];window.__homeSessions.homeLoaded=true",
            );
            await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
            const active = page.getByRole("region", {
              name: "Active sessions",
              exact: true,
            });
            await expect(
              active.getByRole("status").filter({ hasText: "Loading active sessions" }),
            ).toBeVisible();
            await expect(
              page.getByText("No active sessions", { exact: true }),
            ).toHaveCount(0);
            await expect(
              page.getByText("No conversations in the last 7 days", { exact: true }),
            ).toHaveCount(0);
            release();
            await expect(
              active.getByRole("link", { name: /Phone layout fixture/ }),
            ).toBeVisible();
            await expect(active.getByRole("status")).toHaveCount(0);
            await active.getByRole("link", { name: /Phone layout fixture/ }).click();
            emptyHomeListing = true;
            homeGate = new Promise((resolve) => (release = resolve));
            await page.evaluate("window.__homeSessions.homeListing=[]");
            await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
            await expect(
              active.getByRole("status").filter({ hasText: "Loading active sessions" }),
            ).toBeVisible();
            await expect(
              page.getByText("No active sessions", { exact: true }),
            ).toHaveCount(0);
            release();
            await expect(
              page.getByText("No active sessions", { exact: true }),
            ).toBeVisible();
            homeGate = undefined;
            await page.getByRole("link", { name: "Settings", exact: true }).click();
            await page.route("**/api/v1/sessions", failListing);
            await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
            await expect(page.getByRole("alert")).toHaveText(
              "session_list_unavailable",
            );
            await expect(
              page.getByText("No active sessions", { exact: true }),
            ).toHaveCount(0);
          } finally {
            await page.unroute("**/api/v1/sessions", failListing);
            release();
            homeGate = undefined;
            emptyHomeListing = false;
            await page.waitForLoadState("networkidle");
            await page.reload();
          }
        },
      );
      await t.test(
        "Home keeps its memory snapshot visible while refreshing after Back",
        async () => {
          await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
          await expect(page.locator("button.folder")).toHaveCount(1);
          await page.locator("button.folder").click();
          await page.getByRole("link", { name: /Phone layout fixture/ }).click();
          await expect(page.locator(".opening-indicator")).toHaveCount(0);
          let release!: () => void;
          homeGate = new Promise((resolve) => (release = resolve));
          extraSessions = [
            {
              ...session(),
              sessionId: "00000000-0000-4000-8000-000000000033",
              name: "Fresh background fixture",
            },
          ];
          try {
            await page.getByRole("button", { name: "Go back", exact: true }).click();
            const active = page.getByRole("region", {
              name: "Active sessions",
              exact: true,
            });
            await expect(
              active.getByRole("link", { name: /Phone layout fixture/ }),
            ).toBeVisible();
            await expect(page.locator("button.folder")).toBeVisible();
            await expect(
              page.getByText("Loading conversations", { exact: true }),
            ).toHaveCount(0);
            await expect(
              active.getByRole("link", { name: /Fresh background fixture/ }),
            ).toHaveCount(0);
            release();
            await expect(
              active.getByRole("link", { name: /Fresh background fixture/ }),
            ).toBeVisible();
          } finally {
            release();
            homeGate = undefined;
            extraSessions = [];
            folderRequests.length = 0;
          }
        },
      );
      await t.test(
        "Send starts a stopped native conversation before dispatch and preserves failed drafts",
        async () => {
          await publish(undefined);
          native = true;
          stopped = true;
          recoveries = 0;
          deliveryOrder.length = 0;
          await page.goto(`http://127.0.0.1:${address.port}/`);
          const message = page.getByRole("textbox", { name: "Message Pi" });
          await message.fill("Resume my native conversation");
          await expect(
            page.getByRole("button", { name: "Send message" }),
          ).toBeEnabled();
          await page.getByRole("button", { name: "Send message" }).click();
          await expect
            .poll(
              () =>
                submissions.filter(
                  (command) => command.text === "Resume my native conversation",
                ).length,
            )
            .toBe(1);
          assert.deepEqual(deliveryOrder, ["recover", "send"]);
          assert.equal(recoveries, 1);
          stopped = true;
          recoveryError = true;
          deliveryOrder.length = 0;
          await page.waitForLoadState("networkidle");
          await page.reload();
          await message.fill("Keep my unsent draft");
          await page.getByRole("button", { name: "Send message" }).click();
          await expect(page.getByRole("alert")).toBeVisible();
          await expect(message).toHaveValue("Keep my unsent draft");
          assert.deepEqual(deliveryOrder, ["recover"]);
          assert.equal(
            submissions.filter((command) => command.text === "Keep my unsent draft")
              .length,
            0,
          );
          native = false;
          stopped = false;
          recoveryError = false;
          recoveries = 0;
        },
      );
      await t.test(
        "history opens five turns and prefetches before the top without moving the reader",
        async () => {
          await publish(undefined);
          pagedHistory = true;
          olderFetches = 0;
          let release!: () => void;
          try {
            await page.waitForLoadState("networkidle");
            await page.reload();
            await expect(page.locator(".message")).toHaveCount(10);
            await expect(page.locator(".opening-indicator")).toHaveCount(0);
            assert.equal(olderFetches, 0);
            await page.evaluate(() => {
              const host = window as Window & {
                queuedFrames?: Map<number, () => void>;
                releaseFrames?: () => void;
              };
              const request = window.requestAnimationFrame.bind(window),
                cancel = window.cancelAnimationFrame.bind(window);
              const queued = new Map<number, () => void>();
              host.queuedFrames = queued;
              window.requestAnimationFrame = (callback) => {
                const frame = request((time) =>
                  queued.set(frame, () => callback(time)),
                );
                return frame;
              };
              window.cancelAnimationFrame = (frame) => {
                queued.delete(frame);
                cancel(frame);
              };
              host.releaseFrames = () => {
                window.requestAnimationFrame = request;
                window.cancelAnimationFrame = cancel;
                for (const callback of queued.values()) callback();
                queued.clear();
              };
            });
            socket!.send(
              JSON.stringify({
                version: 1,
                type: "working_status",
                sessionId: id,
                data: { message: "Thinking..." },
              }),
            );
            await expect
              .poll(() =>
                page.evaluate(
                  () =>
                    (window as Window & { queuedFrames?: Map<number, () => void> })
                      .queuedFrames?.size ?? 0,
                ),
              )
              .toBeGreaterThan(0);
            olderGate = new Promise((resolve) => (release = resolve));
            await page.evaluate(() => {
              window.dispatchEvent(new WheelEvent("wheel", { deltaY: -600 }));
              window.chatPane.scrollTo({ top: 600, behavior: "instant" });
              (window as Window & { releaseFrames?: () => void }).releaseFrames?.();
            });
            await expect.poll(() => olderFetches).toBe(1);
            await expect(
              page.getByText("Loading earlier messages", { exact: true }),
            ).toHaveCount(1);
            assert(
              await page.evaluate(() => window.chatPane.scrollTop > 100),
              "Prefetch must start before the top",
            );
            socket!.send(
              JSON.stringify({
                version: 1,
                type: "message_end",
                sessionId: id,
                data: {
                  role: "assistant",
                  content: "Concurrent live message",
                  timestamp: 9000,
                },
              }),
            );
            await expect(
              page.getByText("Concurrent live message", { exact: true }),
            ).toHaveCount(1);
            const anchor = await page.evaluate(() =>
              [...document.querySelectorAll<HTMLElement>("[data-history-row]")]
                .map((el) => ({
                  key: el.dataset.historyRow!,
                  top: el.getBoundingClientRect().top,
                  bottom: el.getBoundingClientRect().bottom,
                }))
                .find((row) => row.bottom > 130 && row.top < innerHeight)!,
            );
            release();
            olderGate = undefined;
            await expect(page.locator(".message")).toHaveCount(21);
            const top = await page.evaluate(
              (key) =>
                [...document.querySelectorAll<HTMLElement>("[data-history-row]")]
                  .find((el) => el.dataset.historyRow === key)!
                  .getBoundingClientRect().top,
              anchor.key,
            );
            assert(
              Math.abs(top - anchor.top) < 3,
              `Reader moved ${top - anchor.top}px after prepend`,
            );
            assert.equal(olderFetches, 1);
            await page.evaluate(() => {
              (document.querySelector(".message") as HTMLElement).style.height =
                "1200px";
            });
            await expect
              .poll(async () =>
                Math.abs(
                  (await page.evaluate(
                    (key) =>
                      [...document.querySelectorAll<HTMLElement>("[data-history-row]")]
                        .find((el) => el.dataset.historyRow === key)!
                        .getBoundingClientRect().top,
                    anchor.key,
                  )) - anchor.top,
                ),
              )
              .toBeLessThan(3);
          } finally {
            release?.();
            olderGate = undefined;
            pagedHistory = false;
            await page.waitForLoadState("networkidle");
            await page.reload();
          }
        },
      );
      await t.test(
        "edit diffs retain native colours and every shell command line has one format",
        async () => {
          extraHistory = [
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "styled-shell",
                  name: "bash",
                  arguments: { command: "printf first\n\nprintf second" },
                },
                {
                  type: "toolCall",
                  id: "styled-edit",
                  name: "edit",
                  arguments: { path: "styles.ts", oldText: "OLD", newText: "NEW" },
                },
              ],
            },
            {
              role: "toolResult",
              toolCallId: "styled-shell",
              toolName: "bash",
              content: [{ type: "text", text: "firstsecond" }],
            },
            {
              role: "toolResult",
              toolCallId: "styled-edit",
              toolName: "edit",
              content: [{ type: "text", text: "Edited" }],
              details: {
                diff: '-1 const OLD = "<img src=x onerror=alert(1)>";\n+1 const NEW = "safe";\n 2 unchanged',
              },
            },
          ];
          try {
            await page.reload();
            await expect(page.locator(".opening-indicator")).toHaveCount(0);
            await page.getByRole("button", { name: "Conversation settings" }).click();
            await page.getByRole("button", { name: "Expand tool outputs" }).click();
            await page.getByRole("button", { name: "Close settings" }).click();
            const shell = page.locator(".tool-entry.shell");
            await expect(shell).toContainText("printf second");
            const styles = await shell
              .locator(".tool-line.command")
              .evaluateAll((elements) =>
                elements.map((element) => {
                  const css = getComputedStyle(element);
                  return {
                    font: css.fontFamily,
                    size: css.fontSize,
                    color: css.color,
                    whiteSpace: css.whiteSpace,
                  };
                }),
              );
            assert(styles.length >= 1);
            for (const style of styles) assert.deepEqual(style, styles[0]);
            await expect(page.locator(".tool-line.removed")).toHaveCSS(
              "color",
              "rgb(255, 181, 168)",
            );
            await expect(page.locator(".tool-line.added")).toHaveCSS(
              "color",
              "rgb(143, 219, 171)",
            );
            await expect(page.locator(".tool-entry.edit")).toContainText(
              "<img src=x onerror=alert(1)>",
            );
            await expect(page.locator(".tool-entry.edit img")).toHaveCount(0);
          } finally {
            extraHistory = [];
            await page.waitForLoadState("networkidle");
            await page.reload();
          }
        },
      );
      await t.test(
        "Back restores Home independently, anchors after refresh, and respects a new scroll",
        async () => {
          let release: (() => void) | undefined;
          extraSessions = Array.from({ length: 40 }, (_, index) => ({
            ...session(),
            sessionId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
            name: `Earlier session ${index}`,
            state: "running",
            lastActivity: 2000 + index,
          }));
          extraFolders = Array.from({ length: 15 }, (_, index) => ({
            cwd: `/Users/more-${index}`,
            count: 1,
            lastActivity: 1000,
          }));
          const active = page
            .locator(".home .session")
            .filter({ hasText: session().name });
          try {
            await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
            await expect(page.locator(".home .session")).toHaveCount(41);
            await page
              .getByRole("heading", { name: "Conversations", exact: true })
              .tap();
            await active.evaluate((element) =>
              window.scrollTo({
                top: window.scrollY + element.getBoundingClientRect().top - 200,
                behavior: "instant",
              }),
            );
            const originalY = (await active.boundingBox())!.y;
            assert(originalY > 190 && originalY < 210);
            assert((await page.evaluate(() => window.scrollY)) > 1000);
            await active.click();
            await expect(page.locator(".history-pane")).toBeVisible();
            await expect(page.locator(".opening-indicator")).toHaveCount(0);
            await expect
              .poll(() =>
                page.evaluate(
                  () =>
                    window.chatPane.scrollHeight -
                    window.chatPane.clientHeight -
                    window.chatPane.scrollTop,
                ),
              )
              .toBeLessThan(3);
            homeGate = new Promise((resolve) => (release = resolve));
            await page.getByRole("button", { name: "Go back", exact: true }).click();
            await expect(active).toBeVisible();
            await expect
              .poll(async () => Math.abs((await active.boundingBox())!.y - originalY))
              .toBeLessThan(2);
            extraSessions.push({
              ...session(),
              sessionId: "00000000-0000-4000-8000-999999999999",
              name: "A new top session",
              lastActivity: 5000,
              state: "waiting",
            });
            homeGate = undefined;
            release();
            await expect(page.locator(".home .session")).toHaveCount(42);
            await expect(page.locator("main > section")).toHaveAttribute(
              "aria-busy",
              "false",
            );
            await expect
              .poll(async () => Math.abs((await active.boundingBox())!.y - originalY))
              .toBeLessThan(2);
            await active.click();
            await expect(page.locator(".opening-indicator")).toHaveCount(0);
            homeGate = new Promise((resolve) => (release = resolve));
            await page.getByRole("button", { name: "Go back", exact: true }).click();
            await expect(active).toBeVisible();
            await page.evaluate(() => {
              window.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
              window.scrollTo({ top: 0, behavior: "instant" });
            });
            homeGate = undefined;
            release();
            await expect(page.locator("main > section")).toHaveAttribute(
              "aria-busy",
              "false",
            );
            await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
          } finally {
            homeGate = undefined;
            release?.();
            extraSessions = [];
            extraFolders = [];
            await page.waitForLoadState("networkidle");
            await page.reload();
          }
        },
      );
      await t.test(
        "model dropdowns only offer models from the chosen provider",
        async () => {
          await page.reload();
          await page.getByRole("button", { name: "Conversation settings" }).click();
          await expect(
            page.getByRole("combobox", { name: "Command", exact: true }),
          ).toHaveCount(0, { timeout: 1000 });
          const screenshots = process.env.PI_REMOTE_VISUAL_PROOF_DIR;
          if (screenshots)
            await page.screenshot({
              path: path.join(screenshots, "conversation-settings.png"),
            });
          const provider = page.getByRole("combobox", {
            name: "Provider",
            exact: true,
          });
          const model = page.getByRole("combobox", { name: "Model", exact: true });
          await expect(provider).toHaveValue("anthropic");
          await expect(model).toHaveValue("claude-sonnet");
          const rename = page.getByRole("button", { name: "Rename", exact: true });
          const name = page.getByRole("textbox", { name: "Name", exact: true });
          await expect(rename).toBeHidden();
          await expect(page.getByRole("button", { name: "Set model" })).toBeHidden();
          await name.fill("Different name");
          await expect(rename).toBeVisible();
          await name.fill("Phone layout fixture");
          await expect(rename).toBeHidden();
          await model.selectOption("claude-opus");
          await page.getByRole("button", { name: "Set model", exact: true }).click();
          await expect
            .poll(() => submissions.at(-1))
            .toEqual({
              action: "model",
              provider: "anthropic",
              model: "claude-opus",
            });
          await provider.selectOption("openai");
          await expect(model.locator("option")).toHaveText(["GPT-5"]);
          await expect(model).toHaveValue("gpt-5");
          await page.getByRole("button", { name: "Set model", exact: true }).click();
          await expect
            .poll(() => submissions.at(-1))
            .toEqual({
              action: "model",
              provider: "openai",
              model: "gpt-5",
            });
        },
      );
      await t.test(
        "stopping a session returns Home without waiting for a stopped event",
        async () => {
          const stop = page.getByRole("button", { name: "Stop session", exact: true });
          const before = submissions.length;
          page.once("dialog", (dialog) => dialog.dismiss());
          await stop.click();
          assert.equal(submissions.length, before);
          actionStatus = "rejected";
          page.once("dialog", (dialog) => dialog.accept());
          await stop.click();
          await expect.poll(() => submissions.at(-1)?.action).toBe("stop_session");
          await expect(page.getByRole("textbox", { name: "Message Pi" })).toBeVisible();
          actionStatus = "forwarded";
          page.once("dialog", (dialog) => dialog.accept());
          await stop.click();
          await expect(
            page.getByRole("heading", { name: "Active sessions" }),
          ).toBeVisible();
          await expect(
            page.getByRole("heading", { name: "Folders", exact: true }),
          ).toBeVisible();
          actionStatus = "persisted";
          await page.reload();
        },
      );
      await t.test(
        "minimal navigation keeps the cog accessible and mobile screens usable",
        async () => {
          await page.setViewportSize({ width: 402, height: 874 });
          await page.evaluate(() => window.scrollTo(0, 0));
          const settings = page.getByRole("link", { name: "Settings", exact: true });
          await expect(settings).toHaveCount(0);
          await expect(
            page.getByRole("button", { name: "Conversation settings" }),
          ).toBeVisible();
          await page.getByRole("button", { name: "Go back" }).click();
          await expect(settings.locator("svg")).toHaveCount(1);
          await expect(settings).toHaveText("");
          const bounds = await settings.boundingBox();
          assert(bounds && bounds.width >= 44 && bounds.height >= 44);
          const screenshots = process.env.PI_REMOTE_VISUAL_PROOF_DIR;
          if (screenshots) fs.mkdirSync(screenshots, { recursive: true });
          await settings.click();
          await expect(
            page.getByRole("heading", { name: "Settings", exact: true }),
          ).toBeVisible();
          await expect(page.getByText("Privacy", { exact: true })).toHaveCount(0);
          await expect(page.locator("details")).toHaveCount(0);
          await expect(
            page.getByRole("heading", { name: "Notifications", exact: true }),
          ).toBeVisible();
          await expect(page.getByText("Dan’s iPhone", { exact: true })).toBeVisible();
          const revokeBounds = await page
            .getByRole("button", { name: "Revoke", exact: true })
            .boundingBox();
          assert(revokeBounds && revokeBounds.height >= 44);
          if (screenshots)
            await page.screenshot({
              path: path.join(screenshots, "settings.png"),
              fullPage: true,
            });
          await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
          await expect(
            page.getByRole("heading", { name: "Conversations", exact: true }),
          ).toBeVisible();
          assert.equal(folderRequests.length, 0);
          await expect(page.locator("header .brand")).toHaveText("");
          assert.equal(
            await page
              .locator("header .brand")
              .evaluate((el) => getComputedStyle(el).paddingLeft),
            "4px",
          );
          await expect(page.locator("button.folder")).toHaveCount(1);
          await expect(page.getByText("/private/fixture", { exact: true })).toHaveCount(
            0,
          );
          await expect(page.getByText("/tmp/fixture", { exact: true })).toHaveCount(0);
          extraSessions = [
            {
              ...session(),
              sessionId: "00000000-0000-4000-8000-000000000022",
              name: "Untitled",
            },
          ];
          await page.locator("button.folder").click();
          await expect(page.getByRole("link", { name: /untitled/i })).toHaveCount(0);
          extraSessions = [];
          await expect(
            page.getByRole("link", { name: /Phone layout fixture/ }),
          ).toBeVisible();
          assert(folderRequests.every((folder) => folder === "/Users/fixture"));
          assert(folderRequests.length > 0);
          await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
          await expect(page.locator("button.folder")).toBeVisible();
          await expect(
            page.getByRole("button", { name: "Back to folders" }),
          ).toHaveCount(0);
          await page.locator("button.folder").click();
          if (screenshots)
            await page.screenshot({
              path: path.join(screenshots, "conversations.png"),
              fullPage: true,
            });
          await page
            .getByRole("link", { name: "New conversation", exact: true })
            .click();
          await expect(
            page.getByRole("heading", { name: "Choose a folder", exact: true }),
          ).toBeVisible();
          await expect(
            page.getByRole("button", { name: "Start here", exact: true }),
          ).toBeEnabled();
          if (screenshots)
            await page.screenshot({
              path: path.join(screenshots, "folder.png"),
              fullPage: true,
            });
          await page.getByRole("button", { name: "Projects", exact: true }).click();
          await expect(
            page.getByRole("button", { name: "Nested", exact: true }),
          ).toBeVisible();
          await page.getByRole("button", { name: "Nested", exact: true }).click();
          await page.getByRole("button", { name: "Start here", exact: true }).click();
          await expect(
            page.getByRole("heading", { name: session().name }),
          ).toBeVisible();
          assert.equal(starts, 1);
          await page.evaluate(() =>
            (window as unknown as { __goBack: () => void }).__goBack(),
          );
          await expect(
            page.getByRole("heading", { name: "Active sessions" }),
          ).toBeVisible();
          await expect(
            page.getByRole("heading", { name: "Folders", exact: true }),
          ).toBeVisible();
          await page
            .getByRole("link", { name: /Phone layout fixture/ })
            .first()
            .click();
          await expect(page.getByRole("textbox", { name: "Message Pi" })).toBeEnabled();
          stopped = true;
          await page.waitForLoadState("networkidle");
          await page.reload();
          await expect(page.getByRole("button", { name: "Resume on Mac" })).toHaveCount(
            0,
          );
          await page
            .getByRole("textbox", { name: "Message Pi" })
            .fill("Resume and send once");
          await page.getByRole("button", { name: "Send message" }).click();
          await expect.poll(() => recoveries).toBe(1);
          await expect
            .poll(
              () =>
                submissions.filter((command) => command.text === "Resume and send once")
                  .length,
            )
            .toBe(1);
          await page.getByRole("button", { name: "Go back", exact: true }).click();
          await expect(
            page.getByRole("heading", { name: "Active sessions" }),
          ).toBeVisible();
          await expect(
            page.getByRole("heading", { name: "Folders", exact: true }),
          ).toBeVisible();
          await page.getByRole("link", { name: "New conversation" }).click();
          createError = true;
          await page.getByRole("button", { name: "Start here", exact: true }).click();
          await expect(page.getByRole("alert")).toBeVisible();
          await expect(
            page.getByRole("button", { name: "Start here", exact: true }),
          ).toBeDisabled();
          assert.equal(starts, 2);
          assert.deepEqual(pageErrors, []);
          assert(
            (
              await page.evaluate(
                () => (window as unknown as { __paths: string[] }).__paths,
              )
            ).every(
              (path) =>
                !path.includes("?") &&
                !path.includes("fixture") &&
                !path.includes("Users"),
            ),
          );
          await page.getByRole("button", { name: "Go back", exact: true }).click();
          await settings.click();
          await page
            .getByRole("button", { name: "Close sessions", exact: true })
            .click();
          await expect(
            page.getByRole("button", { name: "Open sessions", exact: true }),
          ).toBeVisible();
          await expect(settings).toHaveCount(0);
          if (screenshots)
            await page.screenshot({
              path: path.join(screenshots, "unlock.png"),
              fullPage: true,
            });
          assert.equal(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= window.innerWidth,
            ),
            true,
          );
        },
      );

      await t.test(
        "notification opens its conversation from Home without losing a draft",
        async () => {
          await page.reload();
          await expect(page.getByRole("textbox", { name: "Message Pi" })).toBeVisible();
          await page
            .getByRole("textbox", { name: "Message Pi" })
            .fill("Draft saved before the notification");
          await page.getByRole("link", { name: "Pi Remote", exact: true }).click();
          await expect(
            page.getByRole("heading", { name: "Conversations", exact: true }),
          ).toBeVisible();
          await page.evaluate((sessionId) => {
            const channel = new MessageChannel();
            const received: unknown[] = [];
            Object.assign(window, {
              __notificationAcks: received,
              __notificationChannel: channel,
            });
            channel.port1.onmessage = (event) => received.push(event.data);
            navigator.serviceWorker.dispatchEvent(
              new MessageEvent("message", {
                origin: location.origin,
                source: channel.port2,
                data: {
                  type: "notification-open",
                  url: `/session/${sessionId}`,
                  id: 7,
                },
              }),
            );
          }, id);
          await expect(
            page.getByRole("heading", { name: session().name, exact: true }),
          ).toBeVisible();
          await expect(page.getByRole("textbox", { name: "Message Pi" })).toHaveValue(
            "Draft saved before the notification",
          );
          await expect
            .poll(() => page.evaluate("window.__notificationAcks"))
            .toEqual([{ type: "notification-opened", id: 7 }]);
        },
      );
      await t.test("the empty message field has no placeholder", async () => {
        const input = page.getByRole("textbox", { name: "Message Pi" });
        await expect(input).toHaveJSProperty("placeholder", "", { timeout: 500 });
      });
      await t.test(
        "focusing the message field pulses once unless motion is reduced",
        async () => {
          const input = page.getByRole("textbox", { name: "Message Pi" });
          try {
            for (const reducedMotion of ["no-preference", "reduce"] as const) {
              await page.emulateMedia({ reducedMotion });
              await input.blur();
              await input.tap();
              await expect(input).toBeFocused();
              const shades = await input.evaluate((input) => {
                const el = input.parentElement!;
                const frames = new Set<string>();
                for (const animation of el.getAnimations()) {
                  if (animation.effect?.getTiming().iterations !== 1) continue;
                  const duration = Number(
                    animation.effect.getComputedTiming().duration,
                  );
                  for (const fraction of [0, 0.35, 1]) {
                    animation.currentTime = duration * fraction;
                    frames.add(getComputedStyle(el).backgroundColor);
                  }
                }
                return [...frames];
              });
              assert.equal(
                shades.length,
                reducedMotion === "no-preference" ? 3 : 0,
                JSON.stringify(shades),
              );
            }
          } finally {
            await input.blur();
            await page.emulateMedia({ reducedMotion: "no-preference" });
          }
        },
      );
      await t.test(
        "typing preserves the insertion point without replaying focus feedback",
        async () => {
          const input = page.getByRole("textbox", { name: "Message Pi" });
          await input.tap();
          await input.fill("first line");
          const single = (await input.boundingBox())!.height;
          await input.fill("first line\nlast line");
          assert((await input.boundingBox())!.height > single);
          await input.evaluate(async (el: HTMLTextAreaElement) => {
            await Promise.all(
              el.form!.getAnimations({ subtree: true }).map((a) => a.finished),
            );
            el.setSelectionRange(6, 6);
          });
          for (const letter of "new ") {
            await page.keyboard.insertText(letter);
            await expect(input).toBeFocused();
            const state = await input.evaluate(async (el: HTMLTextAreaElement) => {
              await new Promise(requestAnimationFrame);
              return {
                caret: el.selectionStart,
                animations: el.form!.getAnimations({ subtree: true }).length,
              };
            });
            assert.equal(state.caret, (await input.inputValue()).indexOf("line"));
            assert.equal(state.animations, 0);
          }
          await expect(input).toHaveValue("first new line\nlast line");
          await input.fill("");
          await input.blur();
        },
      );
      await t.test(
        "the left edge of the message field focuses text, not attachments",
        async () => {
          const input = page.getByRole("textbox", { name: "Message Pi" });
          const box = (await input.boundingBox())!;
          await page.touchscreen.tap(box.x + 8, box.y + box.height / 2);
          await expect(input).toBeFocused({ timeout: 1000 });
          await input.fill("");
          const photo = page.getByRole("button", { name: "Attach image" });
          const send = page.getByRole("button", { name: "Send message", exact: true });
          await expect(photo).toBeVisible({ timeout: 1000 });
          await expect(send).toHaveCount(0);
          const position = (await photo.boundingBox())!;
          assert(position.x >= box.x + box.width);
          await input.fill("Hi");
          await page.touchscreen.tap(200, 300);
          await expect(input).not.toBeFocused({ timeout: 1000 });
          await expect(input).toHaveValue("Hi");
          await page.touchscreen.tap(box.x + 8, box.y + box.height / 2);
          await expect(input).toBeFocused({ timeout: 1000 });
          await expect(photo).toHaveCount(0);
          assert.equal((await send.boundingBox())!.x, position.x);
          await input.fill("");
          const chooser = page.waitForEvent("filechooser", { timeout: 2000 });
          await photo.tap();
          const file = {
            name: "photo.png",
            mimeType: "image/png",
            buffer: Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              "base64",
            ),
          };
          await (await chooser).setFiles(file);
          await expect(send).toBeEnabled();
          await expect(photo).toHaveCount(0);
          await page.getByRole("button", { name: "Remove image 1" }).tap();
          await expect(photo).toBeVisible();
          await page.locator('input[type="file"]').setInputFiles(file);
          await send.tap();
          await expect(photo).toBeEnabled();
          assert.deepEqual(submissions.at(-1), {
            action: "message",
            text: "",
            images: ["e25ecb86-6672-4616-b293-1f93a24a7913"],
          });
          await input.focus();
        },
      );
      await t.test(
        "reload waits for the new owner and keeps a draft typed during restart",
        async () => {
          const input = page.getByRole("textbox", { name: "Message Pi" });
          const send = page.getByRole("button", { name: "Send message", exact: true });
          const changed = () =>
            socket!.send(
              JSON.stringify({ version: 1, type: "sessions.changed", data: null }),
            );
          reloadSupported = true;
          runningJobs = ["Build"];
          changed();
          try {
            await expect(
              page.getByRole("button", { name: "1 background job" }),
            ).toBeVisible();
            await input.fill("/reload");
            const before = submissions.length;
            await send.click();
            await expect(input).toHaveValue("/reload");
            assert.equal(submissions.length, before);
            runningJobs = [];
            changed();
            await expect(
              page.getByRole("button", { name: "1 background job" }),
            ).toHaveCount(0);
            actionStatus = "accepted_by_owner";
            await send.click();
            await expect(page.getByText("Reloading…", { exact: true })).toBeVisible();
            assert.deepEqual(submissions.at(-1), { action: "reload" });
            await input.fill("Next question");
            await expect(send).toBeDisabled();
            detailGate = new Promise<void>((resolve) => (detailRelease = resolve));
            const refreshOwner = page.waitForRequest("**/api/v1/sessions/" + id, {
              timeout: 3000,
            });
            socket!.send(
              JSON.stringify({
                version: 1,
                sessionId: id,
                type: "command.status",
                data: { id: commandIds.at(-1), status: "persisted" },
              }),
            );
            await refreshOwner;
            await expect(send).toBeDisabled();
            detailRelease();
            await expect(page.getByText("Pi reloaded", { exact: true })).toBeVisible();
            await expect(input).toHaveValue("Next question");
            await expect(send).toBeEnabled();
          } finally {
            detailRelease();
            detailGate = undefined;
            actionStatus = "persisted";
            runningJobs = [];
            reloadSupported = false;
            changed();
          }
        },
      );
      await t.test(
        "composer completes and sends slash commands without treating them as messages",
        async () => {
          const input = page.getByRole("textbox", { name: "Message Pi" });
          const menu = page.getByRole("listbox", { name: "Slash commands" });
          const before = submissions.length;
          await input.fill("/");
          await expect(
            menu.getByRole("option", { name: "/compact", exact: true }),
          ).toBeVisible({ timeout: 1000 });
          await input.press("ArrowDown");
          await expect(input).toHaveAttribute(
            "aria-activedescendant",
            "composer-command-1",
          );
          await input.press("Escape");
          await expect(menu).toHaveCount(0);
          await input.fill("/re");
          await expect(
            menu.getByRole("option", { name: "/resume", exact: true }),
          ).toBeVisible();
          await expect(menu.getByRole("option", { name: /reload/ })).toHaveAttribute(
            "aria-disabled",
            "true",
          );
          await menu.getByRole("option", { name: /reload/ }).click({ force: true });
          await expect(input).toHaveValue("/re");
          await input.press("ArrowDown");
          await input.press("Enter");
          await expect(input).toHaveValue("/review ");
          await expect(menu).toHaveCount(0);
          assert.equal(submissions.length, before);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect.poll(() => submissions.length).toBe(before + 1);
          assert.deepEqual(submissions.at(-1), {
            action: "slash",
            name: "review",
            args: "",
          });
          await expect(input).toHaveValue("");

          await input.fill("/skill:p");
          await menu
            .getByRole("option", { name: "/skill:python", exact: true })
            .click();
          await expect(input).toBeFocused();
          await expect(input).toHaveValue("/skill:python ");
          await input.fill("/skill:python explain this\nand that");
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect.poll(() => submissions.length).toBe(before + 2);
          assert.deepEqual(submissions.at(-1), {
            action: "slash",
            name: "skill:python",
            args: "explain this\nand that",
          });

          await input.fill("/im");
          await input.press("Tab");
          await expect(input).toHaveValue("/implement ");
          await input.fill("/no-such-command");
          await expect(
            page.getByText("No matching commands", { exact: true }),
          ).toBeVisible();
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect(page.getByRole("alert")).toHaveText(
            "Unknown command /no-such-command.",
          );
          await expect(input).toHaveValue("/no-such-command");
          await input.fill("/reload");
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect(page.getByRole("alert")).toHaveText("Use the local terminal");
          assert.equal(submissions.length, before + 2);
          await input.fill("ordinary /review text");
          await expect(menu).toHaveCount(0);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect.poll(() => submissions.length).toBe(before + 3);
          assert.deepEqual(submissions.at(-1), {
            action: "message",
            text: "ordinary /review text",
            images: [],
          });

          let attempts = 0;
          const failCommand = async (route: Route) => {
            attempts++;
            await route.fulfill({ status: 503, json: { error: "lost_response" } });
          };
          const unknownStatus = (route: Route) =>
            route.fulfill({ json: { status: "delivery_unknown" } });
          await page.route("**/api/v1/sessions/*/actions", failCommand);
          await page.route("**/api/v1/commands/*", unknownStatus);
          try {
            await input.fill("/review   check this");
            await page
              .getByRole("button", { name: "Send message", exact: true })
              .click();
            await expect(page.getByRole("alert")).toHaveText("lost_response");
            await expect(input).toHaveValue("");
            assert.equal(attempts, 1);
            await expect(
              page.getByRole("button", { name: "Explicitly retry" }),
            ).toBeVisible();
          } finally {
            await page.unroute("**/api/v1/sessions/*/actions", failCommand);
            await page.unroute("**/api/v1/commands/*", unknownStatus);
          }
        },
      );
      await t.test(
        "hiding the current private session clears it and returns Home without clearing other drafts",
        async () => {
          await page.evaluate(
            "window.__homeSessions.drafts['other-public']='Keep the other draft'",
          );
          socket!.send(
            JSON.stringify({
              version: 1,
              type: "session.hidden",
              sessionId: id,
              data: null,
            }),
          );
          await expect(
            page.getByRole("heading", { name: "Active sessions", exact: true }),
          ).toBeVisible();
          await expect(
            page.getByRole("link", { name: /Phone layout fixture/ }),
          ).toHaveCount(0);
          await expect
            .poll(() =>
              page.evaluate(
                `window.__homeSessions.messages['${id}']===undefined&&window.__homeSessions.prompt['${id}']===undefined&&window.__homeSessions.drafts['${id}']===undefined`,
              ),
            )
            .toBe(true);
          assert.equal(
            await page.evaluate("window.__homeSessions.drafts['other-public']"),
            "Keep the other draft",
          );
          await page.reload();
          await expect(page.getByRole("textbox", { name: "Message Pi" })).toBeVisible();
        },
      );
      await t.test(
        "connection failures show read-only copies and restore drafts after recovery",
        async () => {
          await page.reload();
          await expect(
            page.getByRole("heading", { name: session().name }),
          ).toBeVisible();
          await page
            .getByRole("textbox", { name: "Message Pi" })
            .fill("Keep this draft through reconnects");
          await page.clock.install();
          const abort = (route: Route) => route.abort();
          await page.route("**/api/v1/**", abort);
          const failed = () =>
            page.evaluate(
              "window.__connectionAuth.online=false;window.__connectionAuth.connectionFailed=true",
            );
          const recovered = () =>
            page.evaluate(
              "window.__connectionAuth.online=true;window.__connectionAuth.connectionFailed=false",
            );
          const warning = page.getByRole("heading", {
            name: "Can't reach your Mac",
            exact: true,
          });
          await failed();
          await page.clock.fastForward(9000);
          await expect(page.getByText("Offline", { exact: true })).toHaveCount(0);
          await expect(warning).toHaveCount(0);
          await page.unroute("**/api/v1/**", abort);
          await recovered();
          await page.waitForLoadState("networkidle");
          await page.clock.fastForward(25000);
          await expect(page.getByText("Offline", { exact: true })).toHaveCount(0);
          await page.waitForLoadState("networkidle");
          await expect(warning).toHaveCount(0);
          await page.route("**/api/v1/**", abort);
          await failed();
          await page.clock.fastForward(20001);
          await expect(page.getByText("Offline", { exact: true })).toBeVisible();
          await expect(
            page.getByRole("button", { name: "Send message", exact: true }),
          ).toBeDisabled();
          await page.unroute("**/api/v1/**", abort);
          await recovered();
          await expect(warning).toHaveCount(0);
          await expect(page.getByRole("textbox", { name: "Message Pi" })).toHaveValue(
            "Keep this draft through reconnects",
          );
        },
      );
      await t.test(
        "background jobs share compact expandable laptop rows in history and live updates",
        async () => {
          const completion = (label: string, exit_code: number) => ({
            role: "custom",
            customType: "background:complete",
            display: true,
            timestamp: Date.now() + exit_code,
            content:
              "Background job pi-job-browser (" +
              label +
              ") finished. Exit code: " +
              exit_code +
              "\nBACKGROUND_OUTPUT_<b>literal</b>",
            details: { label, exit_code, job_id: "pi-job-browser" },
          });
          extraHistory = [completion("Saved checks", 0)];
          await page.evaluate(() => localStorage.clear());
          await page.goto(`http://127.0.0.1:${address.port}/`);
          const saved = page.getByRole("button", {
            name: "Expand tool output: Background: Saved checks (success)",
            exact: true,
          });
          await expect(saved).toBeVisible();
          await expect(
            page.getByText("BACKGROUND_OUTPUT_<b>literal</b>", { exact: false }),
          ).toHaveCount(0);
          await saved.click();
          await expect(
            page
              .locator(".tool-output pre")
              .filter({ hasText: "BACKGROUND_OUTPUT_<b>literal</b>" }),
          ).toBeVisible();
          await page
            .getByRole("button", {
              name: "Collapse tool output: Background: Saved checks (success)",
              exact: true,
            })
            .click();
          const [live] = await toolDisplay.messages(
            [completion("Live checks", 7)],
            "/Users/fixture",
            id,
          );
          socket!.send(
            JSON.stringify({
              version: 1,
              sessionId: id,
              type: "message_end",
              data: live,
            }),
          );
          const failed = page.getByRole("button", {
            name: "Expand tool output: Background: Live checks (error)",
            exact: true,
          });
          await expect(failed).toBeVisible();
          await expect(
            page.getByText("BACKGROUND_OUTPUT_<b>literal</b>", { exact: false }),
          ).toHaveCount(0);
          await failed.click();
          await expect(
            page
              .locator(".tool-output pre")
              .filter({ hasText: "BACKGROUND_OUTPUT_<b>literal</b>" }),
          ).toBeVisible();
          await expect(page.locator(".tool-output b")).toHaveCount(0);
        },
      );
    } finally {
      await browser?.close();
      await server.close();
    }
  },
);
