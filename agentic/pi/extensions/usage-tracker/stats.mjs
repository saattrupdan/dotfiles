/** Shared, browser-safe metrics. Counts describe observed loads/executions, not usefulness or compliance. */
const DAY = 86400000;
const WEEK = 7 * DAY;

function week(time) {
	const date = new Date(time);
	date.setUTCHours(0, 0, 0, 0);
	return date.getTime() - ((date.getUTCDay() + 6) % 7) * DAY;
}

function month(time) {
	const date = new Date(time);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function distinct(records, field) {
	return new Set(records.map((record) => record[field])).size;
}

function breakdown(records, label) {
	return [...new Set(records.map(label))].map((name) => ({ name,
		loads: records.filter((record) => label(record) === name).length,
		sessions: distinct(records.filter((record) => label(record) === name), "session"),
	})).sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name));
}

export function summarize(input, filters = {}, now = Date.now()) {
	const records = [...new Map(input.map((record) => [record.id, record])).values()];
	const earliest = records.reduce((earliest, record) => Math.min(earliest, record.time), now);
	const since = filters.days ? now - Number(filters.days) * DAY : earliest;
	const scope = (record) => (!filters.project || record.project.id === filters.project) && (!filters.agent || record.agent === filters.agent);
	const inRange = (record) => record.time >= since && record.time <= now;
	const scoped = records.filter(scope);
	const selected = scoped.filter(inRange);
	const sessions = distinct(selected, "session");
	const loads = selected.filter((record) => record.kind === "skill");
	const inventories = selected.filter((record) => record.kind === "inventory");
	const available = new Set(inventories.flatMap((record) => record.skills));
	const names = [...new Set([...available, ...loads.map((record) => record.name)])];
	const weeks = [];
	for (let time = week(since); time <= now; time += WEEK) weeks.push(time);
	const skills = names.map((name) => {
		const own = loads.filter((record) => record.name === name);
		return { name, loads: own.length, sessions: distinct(own, "session"), projects: distinct(own.map((r) => ({ project: r.project.id })), "project"),
			last: own.length ? Math.max(...own.map((record) => record.time)) : null,
			available: available.has(name), explicit: own.filter((r) => r.source === "explicit").length,
			automatic: own.filter((r) => r.source === "automatic").length,
			weekly: weeks.map((time) => distinct(own.filter((record) => week(record.time) === time), "session")),
			byProject: breakdown(own, (r) => r.project.label), byAgent: breakdown(own, (r) => r.agent),
		};
	}).sort((a, b) => b.sessions - a.sessions || b.loads - a.loads || a.name.localeCompare(b.name));

	// A completion enriches its start; it never creates a second execution.
	const calls = new Map();
	for (const record of scoped) {
		if (record.kind !== "tool-start" && record.kind !== "tool-end") continue;
		const key = `${record.session}\0${record.call}`;
		const call = calls.get(key) ?? {};
		if (record.kind === "tool-start" && (!call.start || call.start.time > record.time)) call.start = record;
		if (record.kind === "tool-end" && (!call.end || call.end.time < record.time)) call.end = record;
		calls.set(key, call);
	}
	const executions = [...calls.values()].filter((call) => call.start && inRange(call.start));
	const tools = [...new Set(executions.map((call) => call.start.name))].map((name) => {
		const own = executions.filter((call) => call.start.name === name);
		const completed = own.filter((call) => call.end);
		const durations = completed.map((call) => call.end.duration).filter((value) => Number.isFinite(value));
		const errors = completed.filter((call) => call.end.error).length;
		return { name, calls: own.length, sessions: distinct(own.map((call) => call.start), "session"), completed: completed.length,
			unknown: own.length - completed.length, errors, errorRate: completed.length ? errors / completed.length : null,
			nested: own.filter((call) => call.start.parent).length, durations,
			histogram: [0, 100, 1000, 10000, 60000].map((low, index, bins) => durations.filter((d) => d >= low && d < (bins[index + 1] ?? Infinity)).length),
		};
	}).sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
	const months = [];
	for (let time = month(since); time <= now;) {
		const offered = new Set(inventories.filter((r) => month(r.time) === time).flatMap((r) => r.skills));
		const used = new Set(loads.filter((r) => month(r.time) === time && offered.has(r.name)).map((r) => r.name));
		months.push({ time, available: offered.size, loaded: used.size, coverage: offered.size ? used.size / offered.size : null });
		const date = new Date(time);
		time = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
	}
	return { since, earliest, sessions, loads: loads.length, skills, tools, weeks, months, available: available.size,
		loaded: skills.filter((s) => s.loads).length, never: skills.filter((s) => s.available && !s.loads).length,
		projects: [...new Map(records.map((r) => [r.project.id, r.project])).values()].sort((a, b) => a.label.localeCompare(b.label)),
		agents: [...new Set(records.map((r) => r.agent))].sort(),
	};
}
