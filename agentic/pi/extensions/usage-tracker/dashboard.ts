/** Package all chart code and metadata into a network-free, self-contained snapshot. */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type { UsageRecord } from "./store.ts";

export function renderDashboard(records: UsageRecord[], generatedAt = Date.now(), skipped = 0): string {
	const asset = (name: string) => fs.readFileSync(new URL(name, import.meta.url), "utf8");
	const data = JSON.stringify({ records, generatedAt, skipped }).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
	const code = `const usageData = ${data};\n${asset("stats.mjs")}\n${asset("dashboard.js")}`;
	const nonce = randomBytes(18).toString("base64");
	return asset("dashboard.html").replaceAll("@@NONCE@@", nonce).replace("@@CODE@@", () => code);
}
