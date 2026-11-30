import assert from "node:assert/strict";
import { test } from "node:test";

import { applyMemorySnapshot } from "./index.ts";

test("native overview composes with other prompt sections and disappears when unavailable", () => {
	const options = { sections: { skills: "Compact skill index" } };
	applyMemorySnapshot(options, "Concepts: 3. Use recall_memory.");
	assert.deepEqual(options.sections, {
		skills: "Compact skill index", memory_snapshot: "Concepts: 3. Use recall_memory.",
	});
	applyMemorySnapshot(options, null);
	assert.deepEqual(options.sections, { skills: "Compact skill index" });
});
