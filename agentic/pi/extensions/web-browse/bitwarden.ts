import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Key } from "selenium-webdriver";
import { Context, type Driver } from "selenium-webdriver/firefox";

import { firefoxExecutable, nativeLockHolder, type FirefoxIdentity } from "./profile.ts";

const BITWARDEN_ID = "{446900e4-71c2-419f-a6a7-df9c091e268b}";

export async function bitwardenEnabled(profilePath: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    const manifest = JSON.parse(await readFile(join(profilePath, "extensions.json"), "utf8")) as {
      addons?: { id?: string; active?: boolean }[];
    };
    return manifest.addons?.some((addon) => addon.id === BITWARDEN_ID && addon.active === true) ?? false;
  } catch {
    return false;
  }
}

export async function requestBitwardenAutofill(
  driver: Driver,
  profilePath: string,
  owner: FirefoxIdentity,
  verifyTarget: () => Promise<void>,
  close: () => Promise<string>,
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Bitwarden autofill currently requires macOS; use handoff elsewhere.");
  if (!await bitwardenEnabled(profilePath)) throw new Error("Bitwarden must be installed and enabled in this Firefox profile; use handoff to set it up.");
  await firefoxExecutable(owner);
  if (await nativeLockHolder(profilePath) !== owner.pid || (await driver.getCapabilities()).get("moz:processID") !== owner.pid) {
    throw new Error("Firefox profile ownership changed before Bitwarden autofill.");
  }
  await verifyTarget();
  signal?.throwIfAborted();
  try {
    await driver.setContext(Context.CHROME);
    signal?.throwIfAborted();
    await driver.actions().keyDown(Key.META).keyDown(Key.SHIFT).sendKeys("l").keyUp(Key.SHIFT).keyUp(Key.META).perform();
    await driver.setContext(Context.CONTENT);
  } catch (error) {
    await close();
    throw new Error("Firefox closed after a Bitwarden shortcut or context switch failed. Check geckodriver support before retrying.", { cause: error });
  }
}
