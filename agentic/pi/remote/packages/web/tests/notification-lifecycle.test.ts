import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runInNewContext } from "node:vm";
import { activateNotifications } from "../src/frontend/lib/notifications.ts";

for (const permission of ["granted", "default", "denied"]) {
  test(`foreground clears delivered notifications and restores only ${permission} permission`, async (t) => {
    const descriptors = ["navigator", "Notification"].map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    t.after(() => {
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    });
    let closed = 0,
      created = 0;
    const requests: string[] = [];
    const subscription = {
      toJSON: () => ({
        endpoint: "https://web.push.apple.com/fixture",
        keys: { auth: "fixture", p256dh: "fixture" },
      }),
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        serviceWorker: {
          getRegistration: async () => ({
            getNotifications: async () => [
              {
                close() {
                  closed++;
                },
              },
              {
                close() {
                  closed++;
                },
              },
            ],
            pushManager: {
              getSubscription: async () => subscription,
              subscribe: async () => {
                created++;
                return subscription;
              },
            },
          }),
        },
      },
    });
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: {
        permission,
        requestPermission() {
          throw new Error("Must not prompt on entry");
        },
      },
    });
    await activateNotifications(
      (async (path: string) => {
        requests.push(path);
        return {};
      }) as never,
      () => true,
    );
    assert.equal(closed, 2);
    assert.equal(created, 0);
    assert.deepEqual(requests, permission === "granted" ? ["/push/subscriptions"] : []);
    closed = 0;
    await activateNotifications(
      (async () => {
        throw new Error("Must not register after lock");
      }) as never,
      () => false,
    );
    assert.equal(closed, 0);
  });
}

const origin = "https://fixture.test.ts.net";
const conversation = "/session/c2d90aba-4820-494b-978d-1991e3e820cf";

function notificationFixture() {
  const stored = new Map<string, Response>();
  const cache = {
    async match(key: string) {
      return stored.get(key)?.clone();
    },
    async put(key: string, value: Response) {
      stored.set(key, value.clone());
    },
    async delete(key: string) {
      return stored.delete(key);
    },
  };
  const messages: Array<{ type: string; url: string; id: string }> = [];
  let focused = 0,
    opened = 0,
    now = Date.now();
  let existing = true;
  let openedClient: typeof client | null;
  let onOpen = async () => {};
  const client = {
    id: "phone",
    type: "window",
    url: origin + "/",
    focused: true,
    visibilityState: "visible",
    async focus() {
      focused++;
      return client;
    },
    postMessage(data: (typeof messages)[number]) {
      messages.push(data);
    },
    navigate() {
      throw new Error("Must not reload an app and lose drafts");
    },
  };
  openedClient = client;
  let shown: { title: string; options: { data: { url: string }; body: string } };
  function start() {
    const handlers = new Map<string, (event: Record<string, unknown>) => void>();
    runInNewContext(
      fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"),
      {
        self: {
          location: { origin },
          addEventListener: (
            type: string,
            handler: (event: Record<string, unknown>) => void,
          ) => handlers.set(type, handler),
          registration: {
            async showNotification(title: string, options: typeof shown.options) {
              shown = { title, options };
            },
            async getNotifications() {
              return [];
            },
          },
        },
        URL,
        Response,
        crypto,
        Date: { now: () => now },
        caches: {
          async open() {
            return cache;
          },
        },
        // The old worker timeout is deliberately not triggered by this fixture.
        setTimeout: () => 1,
        clearTimeout() {},
        clients: {
          async matchAll() {
            return existing ? [client] : [];
          },
          async openWindow() {
            opened++;
            await onOpen();
            return openedClient;
          },
        },
      },
    );
    async function dispatch(type: string, event: Record<string, unknown>) {
      const promises: Promise<unknown>[] = [];
      handlers.get(type)!({
        ...event,
        waitUntil: (promise: Promise<unknown>) => promises.push(promise),
      });
      await Promise.all(promises);
    }
    return {
      click: (url = conversation) =>
        dispatch("notificationclick", { notification: { data: { url }, close() {} } }),
      ready: (source = client) =>
        dispatch("message", { source, data: { type: "notification-ready" } }),
      ack: (id: string, source = client) =>
        dispatch("message", { source, data: { type: "notification-opened", id } }),
      push: (data: unknown) => dispatch("push", { data: { json: () => data } }),
    };
  }
  return {
    start,
    client,
    messages,
    get focused() {
      return focused;
    },
    get opened() {
      return opened;
    },
    get shown() {
      return shown!;
    },
    coldLaunch(callback = async () => {}) {
      existing = false;
      openedClient = null;
      onOpen = callback;
    },
    advance(milliseconds: number) {
      now += milliseconds;
    },
  };
}

test("worker preserves the conversation URL in a session-named notification", async () => {
  const fixture = notificationFixture(),
    worker = fixture.start();
  await worker.push({
    title: "Session fixture",
    body: "A run failed.",
    url: conversation,
  });
  assert.equal(fixture.shown.title, "Session fixture");
  assert.equal(fixture.shown.options.body, "A run failed.");
  assert.equal(fixture.shown.options.data.url, conversation);
  await worker.push({ url: "https://other.test/session/foreign" });
  assert.equal(fixture.shown.options.data.url, "/");
});

test(
  "existing app opens the target without reloading and only its acknowledgement consumes the click",
  { timeout: 2000 },
  async () => {
    const fixture = notificationFixture(),
      worker = fixture.start();
    await worker.click();
    assert.equal(fixture.focused, 1);
    assert.equal(fixture.opened, 0);
    assert.equal(fixture.messages.at(-1)?.url, conversation);
    const delivered = fixture.messages.length;
    await worker.ready({ ...fixture.client, id: "other-window" });
    await worker.ready({ ...fixture.client, url: "https://other.test/" });
    assert.equal(fixture.messages.length, delivered);
    const id = fixture.messages.at(-1)!.id;
    await worker.ack(id, { ...fixture.client, id: "other-window" });
    await worker.ready();
    assert.equal(fixture.messages.length, delivered + 1);
    await worker.ack(id);
    await worker.ready();
    assert.equal(fixture.messages.length, delivered + 1);
  },
);

for (const readiness of ["during launch", "after worker restart"]) {
  test(
    `cold launch without a client handle opens its conversation ${readiness}`,
    { timeout: 2000 },
    async () => {
      const fixture = notificationFixture();
      let worker = fixture.start();
      fixture.coldLaunch(
        readiness === "during launch" ? () => worker.ready() : async () => {},
      );
      const clicked = worker.click();
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (readiness === "after worker restart") {
        worker = fixture.start();
        await worker.ready();
      }
      assert.equal(fixture.opened, 1);
      assert.equal(fixture.messages.at(-1)?.url, conversation);
      await worker.ack(fixture.messages.at(-1)!.id);
      await clicked;
      const delivered = fixture.messages.length;
      worker = fixture.start();
      await worker.ready();
      assert.equal(
        fixture.messages.length,
        delivered,
        "acknowledged clicks must not replay",
      );
    },
  );
}

test(
  "late acknowledgement cannot consume a newer notification",
  { timeout: 2000 },
  async () => {
    const fixture = notificationFixture(),
      worker = fixture.start();
    await worker.click();
    const first = fixture.messages.at(-1)!.id;
    const second = "/session/00000000-0000-4000-8000-000000000022";
    await worker.click(second);
    await worker.ack(first);
    await worker.ready();
    assert.equal(fixture.messages.at(-1)?.url, second);
  },
);

test(
  "a cold-launch target expires instead of redirecting an unrelated later visit",
  { timeout: 2000 },
  async () => {
    const fixture = notificationFixture();
    fixture.coldLaunch();
    await fixture.start().click();
    fixture.advance(10 * 60 * 1000);
    await fixture.start().ready();
    assert.deepEqual(fixture.messages, []);
  },
);
