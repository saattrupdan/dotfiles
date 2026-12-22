import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { createPinia, setActivePinia } from "pinia";
import { useSessions } from "../src/frontend/stores/sessions.ts";
import { useOffline } from "../src/frontend/stores/offline.ts";
import { useAuth } from "../src/frontend/stores/auth.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const credential = () => ({
  id: "Y3JlZGVudGlhbA",
  rawId: new Uint8Array([1]).buffer,
  type: "public-key",
  authenticatorAttachment: "platform",
  getClientExtensionResults: () => ({}),
  response: {
    authenticatorData: new Uint8Array([1]).buffer,
    clientDataJSON: new TextEncoder().encode("{}").buffer,
    signature: new Uint8Array([1]).buffer,
    userHandle: null,
  },
});
function fixture(get: () => Promise<unknown> = async () => credential()) {
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const documentEvents: Record<string, () => void> = {};
  const windowEvents: Record<string, () => void> = {};
  const doc = {
    visibilityState: "visible",
    addEventListener: (name: string, fn: () => void) => (documentEvents[name] = fn),
  };
  const globals = {
    document: doc,
    window: {
      addEventListener: (name: string, fn: () => void) => (windowEvents[name] = fn),
    },
    location: { hash: "", hostname: "fixture.test.ts.net" },
    PublicKeyCredential: class {},
    navigator: { credentials: { get }, userAgent: "Firefox" },
  };
  const previous = new Map(
    Object.keys(globals).map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, {
      value,
      writable: true,
      configurable: true,
    });
  const calls: string[] = [];
  mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    const body = url.endsWith("/me")
      ? { paired: true, csrf: "fixture", device: "iPhone" }
      : url.endsWith("/auth/options")
        ? {
            ceremony: "fixture",
            options: {
              challenge: "Y2hhbGxlbmdl",
              rpId: "fixture.test.ts.net",
              userVerification: "required",
              hints: ["client-device"],
              allowCredentials: [
                { id: "Y3JlZGVudGlhbA", type: "public-key", transports: ["internal"] },
              ],
            },
          }
        : { verified: true, unlocked: true };
    return new Response(JSON.stringify(body));
  });
  setActivePinia(createPinia());
  const auth = useAuth();
  return {
    auth,
    calls,
    doc,
    documentEvents,
    windowEvents,
    close() {
      auth.clear();
      mock.restoreAll();
      mock.timers.reset();
      for (const [name, descriptor] of previous)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    },
  };
}

test("failed offline copy updates do not interrupt live reading", async () => {
  const f = fixture();
  try {
    await f.auth.initialize();
    const offline = useOffline();
    mock.method(globalThis, "fetch", async () => {
      throw new TypeError("Network unavailable");
    });
    await offline.synchronize();
    await offline.synchronize();
    mock.timers.tick(10001);
    assert(f.auth.online);
    assert(!offline.active);
  } finally {
    f.close();
  }
});

test("an in-flight offline copy lock response cancels pending fallback", async () => {
  const f = fixture();
  try {
    await f.auth.initialize();
    const offline = useOffline();
    const lock = Promise.withResolvers<Response>();
    mock.method(globalThis, "fetch", async (url: string) => {
      if (url.includes("/offline-catalog")) return lock.promise;
      throw new TypeError("Network unavailable");
    });
    const syncing = offline.synchronize();
    await assert.rejects(f.auth.request("/sessions"), /connect/i);
    await assert.rejects(f.auth.request("/sessions"), /connect/i);
    assert(!f.auth.online);
    lock.resolve(new Response('{"error":"locked"}', { status: 423 }));
    await syncing;
    assert(!f.auth.unlocked);
    mock.timers.tick(10001);
    assert(!offline.active);
  } finally {
    f.close();
  }
});

test("live reading tolerates a single failure and cancels fallback on recovery", async () => {
  const f = fixture();
  const original = globalThis.fetch;
  try {
    await f.auth.initialize();
    const offline = useOffline();
    mock.method(globalThis, "fetch", async (url: string) => {
      if (url.endsWith("/sessions")) throw new TypeError("Network unavailable");
      return original(url);
    });
    const fail = () => assert.rejects(f.auth.request("/sessions"), /connect/i);
    await fail();
    assert(f.auth.online);
    await f.auth.request("/me");
    await fail();
    assert(f.auth.online);
    await fail();
    assert(!f.auth.online);
    mock.timers.tick(9000);
    await f.auth.request("/me");
    mock.timers.tick(1001);
    assert(!offline.active);
    await fail();
    await fail();
    mock.timers.tick(10001);
    assert(offline.active);
  } finally {
    f.close();
  }
});

test("a paired app opens and resumes without calling biometric browser APIs", async () => {
  let prompts = 0;
  const f = fixture(async () => {
    prompts++;
    throw new Error("No biometrics");
  });
  try {
    await f.auth.initialize();
    assert(f.auth.unlocked);
    assert.equal(prompts, 0);
    assert.equal(f.calls.filter((url) => url.endsWith("/auth/unlock")).length, 1);
    f.windowEvents.pagehide!();
    f.documentEvents.visibilitychange!();
    await flush();
    await flush();
    assert(f.auth.unlocked);
    assert.equal(prompts, 0);
    assert.equal(f.calls.filter((url) => url.endsWith("/auth/unlock")).length, 2);
    assert(!f.calls.some((url) => /auth\/(options|assert)/.test(url)));
  } finally {
    f.close();
  }
});

test("automatic opening is single-flight and abandoned responses cannot reopen private data", async () => {
  const f = fixture();
  const original = globalThis.fetch;
  let finish!: (response: Response) => void;
  let opens = 0;
  mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
    if (url.endsWith("/auth/unlock")) {
      opens++;
      return new Promise((resolve) => (finish = resolve));
    }
    return original(url, options);
  });
  try {
    const first = f.auth.initialize();
    await flush();
    const second = f.auth.unlock();
    assert.equal(opens, 1);
    f.auth.clear();
    finish(new Response(JSON.stringify({ unlocked: true })));
    await first;
    await second;
    assert(!f.auth.unlocked);
    assert(!f.auth.verifying);
  } finally {
    f.close();
  }
});

test("unpaired opening never asks for biometrics or activates a device", async () => {
  const f = fixture(async () => {
    throw new Error("No biometric calls");
  });
  mock.method(globalThis, "fetch", async (url: string) => {
    f.calls.push(url);
    return new Response(JSON.stringify({ paired: false }));
  });
  try {
    await f.auth.initialize();
    assert(!f.auth.unlocked);
    assert(!f.auth.paired);
    assert.deepEqual(f.calls, ["/api/v1/me"]);
  } finally {
    f.close();
  }
});

test("foreground queues a fresh paired-device opening after an invalidated request", async () => {
  const f = fixture();
  const original = globalThis.fetch;
  let finish!: (response: Response) => void;
  let opens = 0;
  mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
    if (url.endsWith("/auth/unlock") && ++opens === 1)
      return new Promise((resolve) => (finish = resolve));
    return original(url, options);
  });
  try {
    const first = f.auth.initialize();
    await flush();
    f.windowEvents.pagehide!();
    f.documentEvents.visibilitychange!();
    f.documentEvents.visibilitychange!();
    await first;
    await flush();
    finish(new Response(JSON.stringify({ unlocked: true })));
    await flush();
    assert.equal(opens, 2);
    assert(f.auth.unlocked);
  } finally {
    f.close();
  }
});

test("a stalled startup becomes a retryable connection error instead of hanging", async () => {
  const f = fixture();
  mock.method(
    globalThis,
    "fetch",
    async (_url: string, options: RequestInit) =>
      new Promise((_resolve, reject) => {
        options.signal!.addEventListener(
          "abort",
          () => reject(options.signal!.reason),
          { once: true },
        );
      }),
  );
  const initialization = f.auth.initialize();
  try {
    mock.timers.tick(10001);
    await flush();
    assert.equal(f.auth.initializing, false);
    assert.equal(f.auth.online, false);
    assert.match(f.auth.error, /connect|unreachable|offline/i);
    assert.equal(f.auth.unlocked, false);
  } finally {
    f.auth.clear();
    await initialization;
    f.close();
  }
});

for (const body of ["", "<html>Bad Gateway</html>"])
  test(`a gateway failure becomes a recoverable connection error (${body || "empty response"})`, async () => {
    const f = fixture();
    const original = globalThis.fetch;
    let reachable = false;
    mock.method(globalThis, "fetch", (url: string, options: RequestInit) =>
      reachable
        ? original(url, options)
        : Promise.resolve(new Response(body, { status: 502 })),
    );
    try {
      await f.auth.initialize();
      assert.equal(f.auth.connectionFailed, true);
      assert.equal(f.auth.online, false);
      assert.match(f.auth.error, /Pi Remote server.*Mac.*unavailable/);
      assert(!f.auth.error.includes("request_failed"));
      reachable = true;
      mock.timers.tick(15000);
      await flush();
      await flush();
      assert(f.auth.unlocked);
      assert.equal(f.auth.connectionFailed, false);
      assert(!f.calls.some((url) => /actions|auth\/(options|assert)/.test(url)));
    } finally {
      f.close();
    }
  });

for (const body of ["", '{"error":"launch_timeout_check_mac"}'])
  test(`gateway launch failures preserve uncertain outcomes and never replay writes (${body || "empty response"})`, async () => {
    const f = fixture();
    const original = globalThis.fetch;
    let starts = 0;
    try {
      await f.auth.initialize();
      mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
        if (url.endsWith("/sessions") && options.method === "POST") {
          starts++;
          return Promise.resolve(new Response(body, { status: 504 }));
        }
        return original(url, options);
      });
      await assert.rejects(
        f.auth.request("/sessions", { method: "POST", body: "{}" }),
        body ? /launch_timeout_check_mac/ : /connect/i,
      );
      assert.equal(f.auth.connectionFailed, false);
      mock.timers.tick(15000);
      await flush();
      await flush();
      assert.equal(f.auth.connectionFailed, false);
      assert.equal(starts, 1);
    } finally {
      f.close();
    }
  });

test("offline startup fails immediately without making requests or prompting for a passkey", async () => {
  const f = fixture();
  Object.assign(navigator, { onLine: false });
  try {
    await f.auth.initialize();
    assert.equal(f.auth.online, false);
    assert.equal(f.auth.initializing, false);
    assert.equal(f.auth.unlocked, false);
    assert.deepEqual(f.calls, []);
  } finally {
    f.close();
  }
});

for (const browserOffline of [true, false]) {
  test(`a lost connection recovers after the presence lease expires (${browserOffline ? "offline event" : "Mac unreachable"})`, async () => {
    const f = fixture();
    const original = globalThis.fetch;
    let reachable = true;
    let now = Date.now();
    mock.method(Date, "now", () => now);
    mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
      if (!reachable) return Promise.reject(new TypeError("Network unavailable"));
      return original(url, options);
    });
    try {
      await f.auth.initialize();
      assert(f.auth.unlocked);
      reachable = false;
      if (browserOffline) {
        Object.assign(navigator, { onLine: false });
        f.windowEvents.offline!();
      }
      now += 60000;
      mock.timers.tick(15000);
      await flush();
      assert(f.auth.connectionFailed);
      assert(!f.auth.unlocked);
      reachable = true;
      if (browserOffline) {
        Object.assign(navigator, { onLine: true });
        f.windowEvents.online!();
        await flush();
      }
      mock.timers.tick(15000);
      await flush();
      await flush();
      assert.equal(
        f.auth.connectionFailed,
        false,
        "must stop reconnecting after access returns",
      );
      assert.equal(
        f.auth.unlocked,
        true,
        "must reopen sessions without restarting the app",
      );
      assert.equal(f.auth.pending, 0);
      assert(!f.calls.some((url) => /actions|auth\/(options|assert)/.test(url)));
    } finally {
      f.close();
    }
  });
}

test("recovery waits for foreground and coalesces online, focus and timer retries", async () => {
  const f = fixture();
  const original = globalThis.fetch;
  let finish!: (response: Response) => void;
  let probes = 0;
  try {
    await f.auth.initialize();
    f.windowEvents.offline!();
    f.doc.visibilityState = "hidden";
    f.documentEvents.visibilitychange!();
    await flush();
    const previous = f.calls.length;
    f.windowEvents.online!();
    mock.timers.tick(15000);
    await flush();
    assert.equal(f.calls.length, previous, "hidden app must not poll for recovery");
    mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
      if (url.endsWith("/me")) {
        probes++;
        return new Promise((resolve) => (finish = resolve));
      }
      return original(url, options);
    });
    f.doc.visibilityState = "visible";
    f.documentEvents.visibilitychange!();
    f.windowEvents.online!();
    f.windowEvents.focus!();
    assert.equal(probes, 1, "recovery events must share one request");
    assert(f.auth.reconnecting);
    finish(new Response(JSON.stringify({ paired: true, csrf: "fixture" })));
    await flush();
    assert.equal(f.auth.connectionFailed, false);
    assert.equal(f.auth.visible, true);
    assert.equal(f.auth.unlocked, true);
    assert.equal(f.auth.reconnecting, false);
    assert.equal(f.auth.pending, 0);
  } finally {
    f.close();
  }
});

test("backgrounding during recovery preserves the background lease and drafts", async () => {
  const f = fixture();
  const original = globalThis.fetch;
  let finish!: (response: Response) => void;
  let now = Date.now();
  let leaseAt = now;
  let foregroundLease = true;
  mock.method(Date, "now", () => now);
  try {
    await f.auth.initialize();
    const store = useSessions();
    store.drafts.fixture = "Keep this draft";
    mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
      if (url.endsWith("/me")) return new Promise((resolve) => (finish = resolve));
      if (url.endsWith("/auth/presence")) {
        if (now - leaseAt > (foregroundLease ? 45000 : 120000))
          return Promise.resolve(new Response('{"error":"locked"}', { status: 423 }));
        foregroundLease = JSON.parse(options.body as string).foreground;
        leaseAt = now;
      }
      return original(url, options);
    });
    f.windowEvents.offline!();
    f.windowEvents.online!();
    f.doc.visibilityState = "hidden";
    f.documentEvents.visibilitychange!();
    await flush();
    assert.equal(foregroundLease, false);
    finish(new Response(JSON.stringify({ paired: true, csrf: "fixture" })));
    await flush();
    assert.equal(f.auth.visible, false);
    now += 60000;
    f.doc.visibilityState = "visible";
    f.documentEvents.visibilitychange!();
    await flush();
    assert.equal(store.drafts.fixture, "Keep this draft");
    assert(f.auth.unlocked);
    assert(f.auth.visible);
  } finally {
    f.close();
  }
});

test("failed automatic recovery keeps retrying without replaying writes", async () => {
  const f = fixture();
  const original = globalThis.fetch;
  let reachable = false;
  let probes = 0;
  mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
    probes++;
    if (!reachable) return Promise.reject(new TypeError("Mac unreachable"));
    return original(url, options);
  });
  try {
    await f.auth.initialize();
    assert(f.auth.connectionFailed);
    for (let attempt = 0; attempt < 2; attempt++) {
      const previous = probes;
      mock.timers.tick(15000);
      await flush();
      assert.equal(probes, previous + 1);
      assert(f.auth.connectionFailed);
      assert.equal(f.auth.reconnecting, false);
      assert.equal(f.auth.pending, 0);
    }
    reachable = true;
    mock.timers.tick(15000);
    await flush();
    assert(f.auth.unlocked);
    assert.equal(f.auth.connectionFailed, false);
    assert(f.calls.every((url) => /\/(me|auth\/unlock)$/.test(url)));
  } finally {
    f.close();
  }
});

test("timed out writes release their spinner without automatically submitting again", async () => {
  const f = fixture();
  let posts = 0;
  mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    posts++;
    return new Promise((_resolve, reject) =>
      options.signal!.addEventListener("abort", () => reject(options.signal!.reason), {
        once: true,
      }),
    );
  });
  try {
    const result = f.auth.request("/sessions/fixture/actions", {
      method: "POST",
      body: "{}",
    });
    const rejected = assert.rejects(result, /connect/i);
    assert.equal(f.auth.pending, 1);
    mock.timers.tick(30001);
    await rejected;
    assert.equal(posts, 1);
    assert.equal(f.auth.pending, 0);
    assert.equal(f.auth.online, false);
  } finally {
    f.close();
  }
});

test("an already cancelled request never starts a fetch or leaves a spinner", async () => {
  const f = fixture();
  const controller = new AbortController();
  controller.abort();
  try {
    await assert.rejects(
      f.auth.request("/sessions", { method: "POST", signal: controller.signal }),
    );
    assert.equal(f.auth.pending, 0);
    assert.deepEqual(f.calls, []);
  } finally {
    f.close();
  }
});

test("a completed foreground return clears its old background deadline and preserves drafts", async () => {
  const f = fixture();
  let now = Date.now();
  mock.method(Date, "now", () => now);
  try {
    await f.auth.initialize();
    const store = useSessions();
    store.drafts.fixture = "Keep this draft";
    f.doc.visibilityState = "hidden";
    f.documentEvents.visibilitychange!();
    await flush();
    now += 1000;
    f.doc.visibilityState = "visible";
    f.documentEvents.visibilitychange!();
    await flush();
    now += 180000;
    mock.timers.tick(15000);
    await flush();
    await flush();
    assert.equal(store.drafts.fixture, "Keep this draft");
    assert.equal(f.calls.filter((url) => url.endsWith("/auth/unlock")).length, 1);
    assert(f.auth.unlocked);
  } finally {
    f.close();
  }
});
