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
    set browserProcess to first application process whose unix id is browserPid
    if (count of windows of browserProcess) is not 1 then error "Ambiguous Firefox windows"
    set frontmost of browserProcess to true
    repeat 20 times
      if frontmost of browserProcess then exit repeat
      delay 0.05
    end repeat
    if not frontmost of browserProcess then error "Firefox did not become frontmost"
    if (unix id of first application process whose frontmost is true) is not browserPid then error "Firefox focus changed"
    keystroke "l" using {command down, shift down}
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
  try {
    await run("/usr/bin/osascript", ["-e", AUTOFILL_SCRIPT, String(owner.pid)], { timeout: 5_000, signal });
  } catch {
    throw new Error("Could not send Bitwarden autofill to the owned Firefox window. Check macOS Automation/Accessibility permissions and keep a single Firefox window open.");
  }
}
