/** Local metadata journal. Each collector writes its own file, so processes never share a writer. */
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface Project {
	id: string;
	label: string;
}

interface Base {
	id: string;
	time: number;
	session: string;
	agent: string;
	project: Project;
}

export type UsageRecord = Base & (
	{ kind: "inventory"; skills: string[] } |
	{ kind: "skill"; name: string; source: "explicit" | "automatic" } |
	{ kind: "tool-start"; call: string; name: string; parent?: string } |
	{ kind: "tool-end"; call: string; name: string; parent?: string; error: boolean; duration?: number }
);

/** Worktrees share an identity; only its hash and repository basename leave this function. */
export function identifyProject(cwd: string): Project {
	let root = fs.realpathSync(cwd);
	try {
		const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000,
		}).trim();
		root = path.dirname(fs.realpathSync(common));
	} catch { /* Outside Git, identify the working directory itself. */ }
	return { id: createHash("sha256").update(root).digest("hex").slice(0, 16), label: path.basename(root) };
}

export function createJournal(directory: string) {
	const file = path.join(directory, "events", `${randomUUID()}.jsonl`);
	return {
		append(record: UsageRecord): void {
			fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
			fs.chmodSync(directory, 0o700);
			fs.chmodSync(path.dirname(file), 0o700);
			fs.appendFileSync(file, JSON.stringify(record) + "\n", { mode: 0o600 });
		},
		read(): { records: UsageRecord[]; skipped: number } {
			const records: UsageRecord[] = [];
			let skipped = 0;
			if (!fs.existsSync(path.join(directory, "events"))) return { records, skipped };
			for (const name of fs.readdirSync(path.join(directory, "events"))) {
				if (!name.endsWith(".jsonl")) continue;
				const text = fs.readFileSync(path.join(directory, "events", name), "utf8");
				// A concurrent append can expose a partial final line. Read it on the next snapshot.
				const lines = text.split("\n");
				if (lines.pop()) skipped++;
				for (const line of lines) {
					try {
						const record = JSON.parse(line) as UsageRecord;
						if (!record || !["inventory", "skill", "tool-start", "tool-end"].includes(record.kind) ||
							!Number.isFinite(record.time) || typeof record.session !== "string" ||
							typeof record.id !== "string" || !record.project) throw new Error("Invalid usage record");
						records.push(record);
					} catch { skipped++; }
				}
			}
			return { records, skipped };
		},
	};
}
