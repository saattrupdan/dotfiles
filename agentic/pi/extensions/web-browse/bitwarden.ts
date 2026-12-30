/** Request Bitwarden autofill without accessing credentials or extension storage. */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { firefoxExecutable, nativeLockHolder, type FirefoxIdentity } from "./profile.ts";

const run = promisify(execFile);
const BITWARDEN_ID = "{446900e4-71c2-419f-a6a7-df9c091e268b}";
const AUTOFILL_SCRIPT = `
on run argv
  set browserPid to (item 1 of argv) as integer
  tell application "System Events"
    set browserProcess to a reference to (first application process whose unix id is browserPid)
    if item 2 of argv is "activate" then
      if (count of windows of browserProcess) > 1 then error "Multiple Firefox windows"
      set frontmost of browserProcess to true
      repeat 20 times
        if frontmost of browserProcess and (count of windows of browserProcess) > 0 then exit repeat
        delay 0.05
      end repeat
    end if
    if not frontmost of browserProcess then error "Firefox did not become frontmost"
    set windowCount to count of windows of browserProcess
    if windowCount is 0 then error "No visible Firefox window"
    if windowCount is not 1 then error "Multiple Firefox windows"
    if (unix id of first application process whose frontmost is true) is not browserPid then error "Firefox focus changed"
    if item 2 of argv is "dispatch" then keystroke "l" using {command down, shift down}
  end tell
end run
`;

export async function requestBitwardenAutofill(
  profilePath: string,
  owner: FirefoxIdentity,
  verifyTarget: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Bitwarden autofill currently requires macOS; use handoff elsewhere.");
  let installed = false;
  try {
    const manifest = JSON.parse(await readFile(join(profilePath, "extensions.json"), "utf8")) as {
      addons?: { id?: string; active?: boolean }[];
    };
    installed = manifest.addons?.some((addon) => addon.id === BITWARDEN_ID && addon.active === true) ?? false;
  } catch { /* Missing or unreadable addon metadata is not evidence of installation. */ }
  if (!installed) throw new Error("Bitwarden must be installed and enabled in this Firefox profile; use handoff to set it up.");
  await firefoxExecutable(owner);
  if (await nativeLockHolder(profilePath) !== owner.pid) throw new Error("Firefox profile ownership changed before Bitwarden autofill.");
  if (signal?.aborted) throw new Error("Bitwarden autofill canceled.");
  await verifyTarget();
  await runAutofillStep(owner.pid, "activate", signal);
  if (await nativeLockHolder(profilePath) !== owner.pid) throw new Error("Firefox profile ownership changed before Bitwarden autofill.");
  await verifyTarget();
  await runAutofillStep(owner.pid, "dispatch", signal);
}

async function runAutofillStep(pid: number, step: "activate" | "dispatch", signal?: AbortSignal): Promise<void> {
  try {
    await run("/usr/bin/osascript", ["-e", AUTOFILL_SCRIPT, String(pid), step], { timeout: 5_000, signal });
  } catch (error) {
    if (signal?.aborted) throw new Error("Bitwarden autofill canceled.", { cause: error });
    const { stderr, killed } = error as { stderr?: string; killed?: boolean };
    const reason = stderr?.match(/No visible Firefox window|Multiple Firefox windows|Firefox did not become frontmost|Firefox focus changed/)?.[0];
    const code = stderr?.match(/\((-?\d+)\)\s*$/)?.[1];
    const detail = reason ?? (killed ? "AppleScript timed out" : "Check macOS Automation and Accessibility permissions");
    throw new Error(`Could not send Bitwarden autofill: ${detail}${code ? " (AppleScript " + code + ")" : ""}.`, { cause: error });
  }
}
