import type { BeforeAgentStartEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import { DEFAULT_PATHS, readCache, refreshCache, restoreSnapshotFromCache } from "./native-refresh.mjs";

const SNAPSHOT_FILE = DEFAULT_PATHS.snapshotFile;
const CACHE_FILE = DEFAULT_PATHS.cacheFile;

function readSnapshot(): string | null {
	try {
		if (!fs.existsSync(SNAPSHOT_FILE)) return null;
		return fs.readFileSync(SNAPSHOT_FILE, "utf-8");
	} catch {
		// A concurrently removed or unreadable snapshot is not safe to inject.
		return null;
	}
}

function ensureSnapshotSync(): void {
	if (fs.existsSync(SNAPSHOT_FILE)) return;
	const cache = readCache(CACHE_FILE);
	if (cache) {
		try {
			restoreSnapshotFromCache({ cacheFile: CACHE_FILE, snapshotFile: SNAPSHOT_FILE }, cache);
		} catch {
			// Leave the cache untouched when atomic restoration cannot complete.
		}
	}
}

/** Keep the overview composable with later prompt-section changes. */
export function applyMemorySnapshot(
	options: Pick<BeforeAgentStartEvent["systemPromptOptions"], "sections">,
	snapshot: string | null,
): void {
	if (snapshot) options.sections.memory_snapshot = snapshot;
	else delete options.sections.memory_snapshot;
}

export default function api(pi: ExtensionAPI) {
	pi.on("session_start", async () => {
		ensureSnapshotSync();
		await refreshCache();
	});

	pi.on("before_agent_start", (event: BeforeAgentStartEvent) => {
		applyMemorySnapshot(event.systemPromptOptions, readSnapshot());
	});
}
