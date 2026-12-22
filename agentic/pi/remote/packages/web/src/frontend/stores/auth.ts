import { defineStore } from "pinia";
import { ref } from "vue";
class ConnectionError extends Error {}
const pendingRequests = new Set<AbortController>();
const resets = new Set<(preserveDrafts?: boolean) => void>();
const unpairs = new Set<() => void>();
export const onUnpair = (fn: () => void) => {
  unpairs.add(fn);
  return () => unpairs.delete(fn);
};
export const onLock = (fn: (preserveDrafts?: boolean) => void) => {
  resets.add(fn);
  return () => resets.delete(fn);
};
export const useAuth = defineStore("auth", () => {
  const paired = ref(false),
    unlocked = ref(false),
    visible = ref(true),
    online = ref(true),
    csrf = ref(""),
    error = ref("");
  const networkAvailable = ref(
    typeof navigator === "undefined" || navigator.onLine !== false,
  );
  const connectionFailed = ref(false);
  const pending = ref(0);
  const reconnecting = ref(false);
  const pairingBusy = ref(false);
  const verifying = ref(false);
  const initializing = ref(true);
  let authGeneration = 0;
  let unlockInFlight: Promise<void> | undefined;
  let unlockGeneration = -1;
  let queuedGeneration: number | undefined;
  const name = ref("");
  let background = 0;
  let lastPresence = 0;
  let consecutiveFailures = 0;
  function clear(preserveDrafts = false) {
    authGeneration++;
    queuedGeneration = undefined;
    unlocked.value = false;
    visible.value = document.visibilityState === "visible";
    for (const request of pendingRequests) request.abort();
    pendingRequests.clear();
    for (const reset of resets) reset(preserveDrafts);
  }
  async function request<T = unknown>(
    url: string,
    { offlineSync = false, ...options }: RequestInit & { offlineSync?: boolean } = {},
  ): Promise<T> {
    if (options.signal?.aborted) throw options.signal.reason;
    const controller = new AbortController();
    pendingRequests.add(controller);
    const foreground =
      !offlineSync &&
      !options.keepalive &&
      !["/auth/presence", "/auth/lock"].includes(url);
    if (foreground) pending.value++;
    const abort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    let rejectAbort: () => void = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    const timeout = setTimeout(
      () =>
        controller.abort(
          new ConnectionError(
            "Can't connect to your Mac. Check your internet and Tailscale connection.",
          ),
        ),
      (url === "/sessions" && options.method === "POST") || url.endsWith("/recover")
        ? 65000
        : url.startsWith("/auth/") || url === "/me"
          ? 8000
          : options.method && options.method !== "GET"
            ? 30000
            : 20000,
    );
    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false)
        networkAvailable.value = false;
      if (controller.signal.aborted) throw controller.signal.reason;
      if (!networkAvailable.value)
        throw new ConnectionError(
          "You're offline. Connect to the internet and try again.",
        );
      const perform = async () => {
        const headers = new Headers(options.headers);
        if (csrf.value) headers.set("X-Pi-CSRF", csrf.value);
        if (options.body && !(options.body instanceof FormData))
          headers.set("Content-Type", "application/json");
        const result = await fetch(`/api/v1${url}`, {
          ...options,
          headers,
          signal: controller.signal,
          credentials: "same-origin",
          cache: "no-store",
        });
        const failure = `Request failed (HTTP ${result.status}). Try again.`;
        const data = await result.json().catch((error) => {
          if (controller.signal.aborted) throw controller.signal.reason;
          if (result.ok) throw error;
          return { error: failure };
        });
        if (controller.signal.aborted) throw controller.signal.reason;
        if (
          [502, 503, 504].includes(result.status) &&
          !(typeof data?.error === "string" && data.error !== failure)
        )
          throw new ConnectionError(
            "Can't connect to the Pi Remote server on your Mac; it is unavailable. Retrying the connection automatically.",
          );
        const locked = result.status === 423 || result.status === 401;
        if (!offlineSync || locked) {
          consecutiveFailures = 0;
          connectionFailed.value = false;
          if (locked) {
            if (result.status === 401) {
              for (const purge of unpairs) purge();
              paired.value = false;
              csrf.value = "";
              name.value = "";
            }
            pendingRequests.delete(controller);
            clear();
          }
          online.value = true;
        }
        if (!result.ok) throw new Error(data.error ?? failure);
        return data as T;
      };
      return await Promise.race([perform(), cancelled]);
    } catch (e) {
      if (e instanceof TypeError || e instanceof ConnectionError) {
        if (
          !offlineSync &&
          (!unlocked.value ||
            !networkAvailable.value ||
            (url === "/auth/presence" && Date.now() - lastPresence > 45000) ||
            ++consecutiveFailures >= 2)
        ) {
          connectionFailed.value = true;
          online.value = false;
        }
        if (e instanceof ConnectionError) throw e;
        throw new ConnectionError(
          !networkAvailable.value
            ? "You're offline. Connect to the internet and try again."
            : "Can't connect to your Mac. Check your internet and Tailscale connection.",
        );
      }
      throw e;
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", rejectAbort);
      pendingRequests.delete(controller);
      if (foreground) pending.value--;
    }
  }
  async function me() {
    const data = await request<{ paired: boolean; csrf?: string; device?: string }>(
      "/me",
    );
    paired.value = data.paired;
    if (!data.paired) for (const purge of unpairs) purge();
    csrf.value = data.csrf ?? "";
    name.value = data.device ?? "";
  }
  async function initialize() {
    initializing.value = true;
    let connected = false;
    error.value = "";
    try {
      await me();
      connected = true;
    } catch (e) {
      error.value = e instanceof Error ? e.message : "Can't connect to your Mac.";
    }
    clear(true);
    initializing.value = false;
    if (connected) await autoUnlock();
  }
  async function verify() {
    const expected = authGeneration;
    verifying.value = true;
    let submitted = false;
    error.value = "";
    try {
      submitted = true;
      await request("/auth/unlock", { method: "POST", body: "{}" });
      if (expected !== authGeneration || document.visibilityState !== "visible") return;
      unlocked.value = true;
      visible.value = true;
      background = 0;
      lastPresence = Date.now();
    } catch (e) {
      if (expected === authGeneration && !unlocked.value)
        error.value = e instanceof Error ? e.message : "Couldn't open sessions";
    } finally {
      if (
        submitted &&
        (expected !== authGeneration || document.visibilityState !== "visible")
      ) {
        await request("/auth/lock", { method: "POST", keepalive: true }).catch(
          () => {},
        );
      }
      verifying.value = false;
    }
  }
  function unlock(): Promise<void> {
    if (unlockInFlight) {
      if (unlockGeneration !== authGeneration) queuedGeneration = authGeneration;
      return unlockInFlight;
    }
    unlockGeneration = authGeneration;
    unlockInFlight = verify().finally(async () => {
      unlockInFlight = undefined;
      const queued = queuedGeneration;
      queuedGeneration = undefined;
      if (queued === authGeneration) await autoUnlock();
    });
    return unlockInFlight;
  }
  async function autoUnlock() {
    if (
      !initializing.value &&
      !connectionFailed.value &&
      networkAvailable.value &&
      paired.value &&
      !unlocked.value &&
      document.visibilityState === "visible" &&
      !location.hash
    )
      await unlock();
  }
  async function pair(secret: string, deviceName: string) {
    if (pairingBusy.value) return;
    pairingBusy.value = true;
    error.value = "";
    try {
      await request("/pairing/claim", {
        method: "POST",
        body: JSON.stringify({ token: secret, name: deviceName }),
      });
      history.replaceState(null, "", "/");
      await me();
      await unlock();
    } catch (e) {
      error.value = e instanceof Error ? e.message : "Pairing failed";
    } finally {
      pairingBusy.value = false;
    }
  }
  async function reconnect() {
    if (reconnecting.value || initializing.value) return;
    reconnecting.value = true;
    networkAvailable.value =
      typeof navigator === "undefined" || navigator.onLine !== false;
    try {
      if (unlocked.value) {
        const expected = authGeneration;
        await me();
        if (expected === authGeneration && document.visibilityState === "visible")
          await resumeForeground();
      } else await initialize();
    } catch (e) {
      error.value = e instanceof Error ? e.message : "Can't connect to your Mac.";
    } finally {
      reconnecting.value = false;
    }
  }
  async function presence(foreground: boolean) {
    if (!unlocked.value) return false;
    try {
      await request("/auth/presence", {
        method: "POST",
        body: JSON.stringify({ foreground }),
        keepalive: !foreground,
      });
      lastPresence = Date.now();
      return true;
    } catch {
      if (Date.now() - lastPresence > 45000) clear();
      return false;
    }
  }
  async function resumeForeground() {
    if (background && Date.now() - background >= 120000) {
      clear();
      await autoUnlock();
      return;
    }
    const authorized = await presence(true);
    if (authorized && unlocked.value && document.visibilityState === "visible") {
      visible.value = true;
      background = 0;
    } else if (!unlocked.value && !connectionFailed.value) await autoUnlock();
  }
  function recoverConnection() {
    if (
      connectionFailed.value &&
      document.visibilityState === "visible" &&
      navigator.onLine !== false
    ) {
      void reconnect();
      return true;
    }
    return false;
  }
  function backgroundChanged() {
    if (document.visibilityState !== "visible") {
      visible.value = false;
      background = Date.now();
      void presence(false);
      return;
    }
    if (recoverConnection()) return;
    if (!unlocked.value) {
      visible.value = true;
      void autoUnlock();
    } else void resumeForeground();
  }
  window.addEventListener("offline", () => {
    networkAvailable.value = false;
    online.value = false;
    connectionFailed.value = true;
    for (const controller of pendingRequests)
      controller.abort(
        new ConnectionError("You're offline. Connect to the internet and try again."),
      );
  });
  window.addEventListener("online", () => {
    networkAvailable.value = true;
    recoverConnection();
  });
  window.addEventListener("focus", recoverConnection);
  document.addEventListener("visibilitychange", backgroundChanged);
  window.addEventListener("pagehide", () => {
    clear(true);
    void request("/auth/lock", { method: "POST", keepalive: true }).catch(() => {});
  });
  setInterval(() => {
    if (recoverConnection()) return;
    if (!unlocked.value) return;
    if (!visible.value) {
      if (Date.now() - background >= 120000) clear();
      else if (document.visibilityState === "visible") void resumeForeground();
    } else void resumeForeground();
  }, 15000);
  return {
    paired,
    networkAvailable,
    connectionFailed,
    pending,
    reconnecting,
    pairingBusy,
    reconnect,
    verifying,
    initializing,
    unlocked,
    visible,
    online,
    csrf,
    error,
    name,
    request,
    initialize,
    unlock,
    pair,
    clear,
  };
});
