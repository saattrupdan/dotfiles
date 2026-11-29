/* global document, summarize, usageData */
const $ = (id) => document.getElementById(id);
const colors = ["#6a54cf", "#df7b45", "#308472", "#c35790", "#4981b8", "#8e8232"];
const date = (time) => time == null ? "—" : new Date(time).toISOString().slice(0, 10);
const shortDate = (time) => new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" }).format(time);
const monthLabel = (time) => new Intl.DateTimeFormat("en", { month: "short", year: "2-digit", timeZone: "UTC" }).format(time);
const percent = (value) => value == null ? "—" : `${(value * 100).toFixed(1)}%`;
const duration = (value) => value == null ? "—" : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;
let view = "skills";
let focused = "";
let comparisons = null;
let summary;

function element(tag, text, className) {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (className) node.className = className;
	return node;
}
function svgNode(tag, attributes = {}, text) {
	const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
	for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
	if (text !== undefined) node.textContent = text;
	return node;
}
function canvas(width, height, label) {
	return svgNode("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": label });
}
function empty(id, text = "No activity in this period and scope.") {
	$(id).replaceChildren(element("div", text, "empty"));
}
function option(value, label) {
	const node = element("option", label);
	node.value = value;
	return node;
}
function focusSkill(name) {
	focused = name;
	comparisons = [name];
	render();
}
function bars(id, rows, { max, format = String, action, color = colors[0], label = "Usage ranking" } = {}) {
	if (!rows.length) { empty(id); return; }
	const width = 620;
	const plot = canvas(width, rows.length * 31 + 12, label);
	const ceiling = max ?? Math.max(1, ...rows.map((row) => row.value));
	rows.forEach((row, index) => {
		const group = svgNode("g", { transform: `translate(0,${index * 31})` });
		group.append(svgNode("title", {}, `${row.name}: ${format(row.value)}`));
		group.append(svgNode("text", { x: 0, y: 19, class: "name" }, row.name.length > 26 ? `${row.name.slice(0, 24)}…` : row.name));
		group.append(svgNode("rect", { x: 184, y: 6, width: 355, height: 17, rx: 4, fill: "#f2f0f7" }));
		group.append(svgNode("rect", { x: 184, y: 6, width: Math.max(0, row.value / ceiling * 355), height: 17, rx: 4, fill: color }));
		group.append(svgNode("text", { x: 610, y: 19, "text-anchor": "end", class: "value" }, format(row.value)));
		if (action) {
			group.setAttribute("role", "button");
			group.setAttribute("tabindex", "0");
			group.setAttribute("aria-label", `Explore ${row.name}`);
			group.style.cursor = "pointer";
			group.addEventListener("click", () => action(row.name));
			group.addEventListener("keydown", (event) => { if (["Enter", " "].includes(event.key)) { event.preventDefault(); action(row.name); } });
		}
		plot.append(group);
	});
	$(id).replaceChildren(plot);
}
function lineChart() {
	const chosen = summary.skills.filter((skill) => comparisons.includes(skill.name));
	$("legend").replaceChildren();
	if (!chosen.length || !summary.loads) { empty("lines", "Select skills with recorded loads to compare their weekly reach."); return; }
	const width = 620, height = 245, left = 36, right = 596, top = 14, bottom = 206;
	const plot = canvas(width, height, "Weekly distinct-session reach for selected skills");
	const max = Math.max(1, ...chosen.flatMap((s) => s.weekly));
	const x = (index) => summary.weeks.length === 1 ? (left + right) / 2 : left + index / (summary.weeks.length - 1) * (right - left);
	const y = (value) => bottom - value / max * (bottom - top);
	for (let step = 0; step <= 4; step++) {
		const value = max * step / 4;
		plot.append(svgNode("line", { x1: left, x2: right, y1: y(value), y2: y(value), stroke: "#ecebf1" }));
		plot.append(svgNode("text", { x: left - 9, y: y(value) + 4, "text-anchor": "end" }, Number(value.toFixed(1))));
	}
	summary.weeks.forEach((time, index) => {
		if (index % Math.max(1, Math.ceil(summary.weeks.length / 6)) === 0 || index === summary.weeks.length - 1)
			plot.append(svgNode("text", { x: x(index), y: bottom + 25, "text-anchor": "middle" }, shortDate(time)));
	});
	chosen.forEach((skill, index) => {
		const color = colors[index % colors.length];
		plot.append(svgNode("polyline", { points: skill.weekly.map((value, i) => `${x(i)},${y(value)}`).join(" "), fill: "none", stroke: color, "stroke-width": 2.5 }));
		skill.weekly.forEach((value, i) => {
			const dot = svgNode("circle", { cx: x(i), cy: y(value), r: 3.8, fill: color });
			dot.append(svgNode("title", {}, `${skill.name} · week of ${date(summary.weeks[i])}: ${value} sessions`));
			plot.append(dot);
		});
		const item = element("span");
		const dot = element("span", undefined, "dot"); dot.style.background = color;
		item.append(dot, document.createTextNode(skill.name)); $("legend").append(item);
	});
	$("lines").replaceChildren(plot);
}
function heatmap() {
	let rows = summary.skills.slice(0, 15);
	const selected = summary.skills.find((s) => s.name === focused);
	if (selected && !rows.includes(selected)) rows = [...rows.slice(0, 14), selected];
	if (!rows.length) { empty("heatmap"); return; }
	const width = Math.max(700, 190 + summary.weeks.length * 32), height = 36 + rows.length * 28;
	const plot = canvas(width, height, "Skill by week heatmap of distinct sessions");
	plot.style.minWidth = `${width}px`;
	const max = Math.max(1, ...rows.flatMap((s) => s.weekly));
	const cell = (width - 180) / summary.weeks.length;
	summary.weeks.forEach((time, i) => {
		if (i % Math.max(1, Math.ceil(summary.weeks.length / 18)) === 0)
			plot.append(svgNode("text", { x: 180 + i * cell, y: 15 }, shortDate(time)));
	});
	rows.forEach((skill, row) => {
		plot.append(svgNode("text", { x: 0, y: 44 + row * 28, class: "name" }, skill.name.length > 25 ? `${skill.name.slice(0, 23)}…` : skill.name));
		skill.weekly.forEach((value, column) => {
			const rect = svgNode("rect", { x: 180 + column * cell, y: 28 + row * 28, width: cell - 4, height: 22, rx: 4,
				fill: value ? colors[0] : "#f0eef5", "fill-opacity": value ? 0.2 + 0.8 * value / max : 1 });
			rect.append(svgNode("title", {}, `${skill.name} · week of ${date(summary.weeks[column])}: ${value} sessions`));
			plot.append(rect);
		});
	});
	$("heatmap").replaceChildren(plot);
}
function spark(values) {
	const plot = canvas(90, 24, `Weekly reach: ${values.join(", ")}`); plot.setAttribute("class", "spark");
	const max = Math.max(1, ...values);
	values.forEach((value, index) => plot.append(svgNode("rect", { x: index / values.length * 90, y: 23 - value / max * 22,
		width: Math.max(1, 90 / values.length - 2), height: Math.max(1, value / max * 22), rx: 1, fill: value ? colors[0] : "#eeecf3" })));
	return plot;
}
function skillTable() {
	const search = $("search").value.toLowerCase();
	const body = $("skill-table"); body.replaceChildren();
	for (const skill of summary.skills.filter((s) => s.name.toLowerCase().includes(search))) {
		const row = element("tr"); const cell = element("td");
		const link = element("button", skill.name, "skill-link"); link.addEventListener("click", () => focusSkill(skill.name)); cell.append(link); row.append(cell);
		for (const value of [skill.sessions, percent(summary.sessions ? skill.sessions / summary.sessions : null), skill.loads, skill.projects, date(skill.last)]) row.append(element("td", value));
		const trend = element("td"); trend.append(spark(skill.weekly)); row.append(trend);
		const status = element("td"); status.append(element("span", skill.loads ? "Loaded" : "Never loaded", "pill")); row.append(status); body.append(row);
	}
	if (!body.children.length) { const row = element("tr"); const cell = element("td", "No matching skills.", "muted"); cell.colSpan = 8; row.append(cell); body.append(row); }
}
function renderBreakdown(container, title, rows) {
	container.append(element("h3", title));
	for (const row of rows) {
		const line = element("div", undefined, "progress");
		const track = element("span", undefined, "track"), fill = element("span", undefined, "fill");
		fill.style.width = `${row.sessions / Math.max(1, ...rows.map((r) => r.sessions)) * 100}%`; track.append(fill);
		line.append(element("span", row.name, "label"), track, element("span", row.sessions, "count")); container.append(line);
	}
}
function detail() {
	const skill = summary.skills.find((s) => s.name === focused);
	$("detail-name").textContent = skill?.name ?? "Pick a skill";
	const container = $("detail-content"); container.replaceChildren();
	if (!skill) { container.append(document.createTextNode("Select a bar or a skill in the table.")); return; }
	container.append(element("p", `${skill.sessions} sessions · ${skill.loads} loads · ${skill.explicit} explicit / ${skill.automatic} automatic`));
	if (!skill.loads) { container.append(element("p", "Observed available, with no loads in this period and scope.")); return; }
	const grid = element("div", undefined, "detail-grid"), projects = element("div"), agents = element("div");
	renderBreakdown(projects, "Project reach", skill.byProject); renderBreakdown(agents, "Agent reach", skill.byAgent); grid.append(projects, agents); container.append(grid);
}
function durations() {
	const tools = summary.tools.filter((tool) => !$("duration-tool").value || tool.name === $("duration-tool").value);
	if (!tools.some((tool) => tool.durations.length)) { empty("durations", "No completed calls with measured execution durations."); return; }
	const labels = ["Under 100 ms", "100 ms – 1 s", "1 – 10 s", "10 – 60 s", "60 s or more"];
	bars("durations", labels.map((name, index) => ({ name, value: tools.reduce((sum, tool) => sum + tool.histogram[index], 0) })), { color: colors[2], label: "Execution-duration distribution" });
}
function toolTable() {
	$("tool-table").replaceChildren();
	for (const tool of summary.tools) {
		const row = element("tr"), sorted = [...tool.durations].sort((a, b) => a - b);
		const middle = Math.floor(sorted.length / 2);
		const median = sorted.length ? sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2 : null;
		for (const value of [tool.name, tool.calls, tool.sessions, tool.nested, `${tool.errors} / ${tool.completed} (${percent(tool.errorRate)})`, tool.unknown, duration(median), tool.durations.length]) row.append(element("td", value));
		$("tool-table").append(row);
	}
}
function tiles() {
	const items = view === "skills" ? [[summary.loaded, "Skills loaded"], [summary.sessions, "Observed agent sessions"], [summary.loads, "Successful skill loads"], [summary.never, "Available, never loaded"]] :
		[[summary.tools.reduce((sum, t) => sum + t.calls, 0), "Tool executions"], [summary.tools.length, "Distinct tools"], [summary.tools.reduce((sum, t) => sum + t.errors, 0), "Reported errors"], [summary.tools.reduce((sum, t) => sum + t.unknown, 0), "Unfinished / no completion"]];
	$("tiles").replaceChildren(...items.map(([value, label]) => { const tile = element("div", undefined, "tile"); tile.append(element("strong", value), element("span", label)); return tile; }));
}
function render() {
	summary = summarize(usageData.records, { days: Number($("range").value), project: $("project").value, agent: $("agent").value }, usageData.generatedAt);
	$("skills-view").hidden = view !== "skills"; $("tools-view").hidden = view !== "tools";
	$("skills-tab").setAttribute("aria-selected", String(view === "skills")); $("tools-tab").setAttribute("aria-selected", String(view === "tools"));
	$("heading").textContent = view === "skills" ? "Which skills get used?" : "What do your tools do?";
	tiles();
	const status = $("status"); status.hidden = summary.sessions > 0;
	status.textContent = usageData.records.length ? "No observed sessions match these filters." : "Tracking starts with your next active session. No history is imported. Try a skill, then run /usage again.";
	if (comparisons === null) comparisons = summary.skills.filter((s) => s.loads).slice(0, 3).map((s) => s.name);
	if (!focused || !summary.skills.some((s) => s.name === focused)) focused = summary.skills[0]?.name ?? "";
	$("compare").replaceChildren(...summary.skills.map((skill) => { const node = option(skill.name, skill.name); node.selected = comparisons.includes(skill.name); return node; }));
	bars("ranking", summary.skills.filter((s) => s.sessions).slice(0, 15).map((s) => ({ name: s.name, value: s.sessions })), { action: focusSkill });
	lineChart(); heatmap();
	bars("coverage", summary.months.filter((m) => m.coverage !== null).map((m) => ({ name: `${monthLabel(m.time)} · ${m.loaded}/${m.available}`, value: m.coverage })), { max: 1, format: percent, color: colors[2], label: "Monthly observed skill coverage" });
	detail(); skillTable();
	bars("tool-ranking", summary.tools.slice(0, 15).map((t) => ({ name: t.name, value: t.calls })), { color: colors[1] });
	bars("tool-errors", summary.tools.slice(0, 15).filter((t) => t.completed).map((t) => ({ name: t.name, value: t.errorRate })), { max: 1, format: percent, color: "#c35770", label: "Reported tool-error rates" });
	const selectedTool = $("duration-tool").value;
	$("duration-tool").replaceChildren(option("", "All tools"), ...summary.tools.map((t) => option(t.name, t.name)));
	if (summary.tools.some((t) => t.name === selectedTool)) $("duration-tool").value = selectedTool;
	durations(); toolTable();
}
const initial = summarize(usageData.records, {}, usageData.generatedAt);
for (const project of initial.projects) $("project").append(option(project.id, `${project.label} · ${project.id.slice(0, 5)}`));
for (const agent of initial.agents) $("agent").append(option(agent, agent));
for (const id of ["range", "project", "agent"]) $(id).addEventListener("change", () => { comparisons = null; render(); });
for (const name of ["skills", "tools"]) $(`${name}-tab`).addEventListener("click", () => { view = name; render(); });
$("compare").addEventListener("change", () => { comparisons = [...$("compare").selectedOptions].map((o) => o.value); render(); });
$("search").addEventListener("input", skillTable);
$("duration-tool").addEventListener("change", durations);
$("provenance").textContent = `Generated ${new Date(usageData.generatedAt).toISOString().replace("T", " ").slice(0, 19)} UTC · Collection observed since ${usageData.records.length ? date(initial.earliest) : "no observations yet"} · ${usageData.skipped} incomplete or invalid journal lines skipped · Run /usage for a fresh snapshot.`;
render();
