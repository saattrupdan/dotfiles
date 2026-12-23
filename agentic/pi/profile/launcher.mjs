/* Select a top-level agent profile before Pi loads its prompt or extensions. */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolvePiPackage } from "./pi-runtime.mjs";
export { resolvePiPackage } from "./pi-runtime.mjs";
import { parseAgentProfile } from "./definition.mjs";
import { resolveSkillDirectories } from "./skills.mjs";
import { prepareProfileContinuation, prepareProfileReload, profileReloadEnabled, profileReloadEnvironment } from "./reload.mjs";
import { repositorySandbox, sandboxArguments } from "../sandbox/policy.mjs";

const NAME = /^[a-z][a-z0-9-]*$/;
const PROFILE_DIR = "profile-sessions";
const RESOURCE_FLAGS = new Set([
	"--system-prompt",
	"--append-system-prompt",
	"--tools",
	"-t",
	"--exclude-tools",
	"-xt",
	"--no-tools",
	"-nt",
	"--no-builtin-tools",
	"-nbt",
	"--extension",
	"-e",
	"--no-extensions",
	"-ne",
	"--no-mcp",
	"--skill",
	"--no-skills",
	"-ns",
	"--model",
	"--provider",
	"--session-dir",
]);

export function selectProfile(argv) {
	let agent = "main";
	let chosen = false;
	const rest = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") return { agent, args: [...rest, ...argv.slice(i)] };
		if (arg === "--agent" || arg.startsWith("--agent=")) {
			if (chosen) throw new Error("--agent may only be specified once");
			agent = arg === "--agent" ? argv[++i] : arg.slice("--agent=".length);
			if (!agent || !NAME.test(agent)) throw new Error("--agent needs a simple profile name");
			chosen = true;
		} else {
			rest.push(arg);
		}
	}
	return { agent, args: rest };
}

export function piCli(pkg) {
	const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"));
	const entry = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
	if (!entry) throw new Error(`Pi CLI not found in ${pkg}`);
	return path.resolve(pkg, entry);
}

export async function loadProfile(agent, agentDir, piPackage) {
	const filePath = path.join(agentDir, "agents", `${agent}.md`);
	const content = fs.readFileSync(filePath, "utf8");
	const parser = await import(
		pathToFileURL(path.join(piPackage, "dist", "utils", "frontmatter.js")).href
	);
	const { frontmatter, body } = parser.parseFrontmatter(content);
	const profile = parseAgentProfile(frontmatter, body, filePath);
	if (profile.name !== agent || profile.subagent) {
		throw new Error(
			`${filePath}: top-level profile must match its filename and set subagent: false`,
		);
	}
	if (
		profile.extensions === undefined ||
		profile.tools === undefined ||
		profile.skills === undefined
	) {
		throw new Error(
			`${filePath}: top-level profile needs tools, skills and extensions allow-lists`,
		);
	}
	return profile;
}

function within(target, root) {
	const relative = path.relative(root, target);
	return (
		relative === "" ||
		(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
	);
}

function canonical(target) {
	const absolute = path.resolve(target);
	return fs.existsSync(absolute) ? fs.realpathSync(absolute) : absolute;
}

/** Reject explicit paths that would resume another profile under the wrong tools. */
export function checkSessionPaths(args, agent, agentDir, cwd = process.cwd(), sessionEnv) {
	const root = canonical(path.join(agentDir, PROFILE_DIR));
	const own = canonical(path.join(root, agent));
	const privateRoots = [root];
	if (agent === "main" && fs.existsSync(root)) {
		for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
			if (entry.name !== "main" && (entry.isDirectory() || entry.isSymbolicLink())) privateRoots.push(canonical(path.join(root, entry.name)));
		}
	}
	if (agent === "main" && sessionEnv && privateRoots.some((dir) => within(canonical(path.resolve(cwd, sessionEnv)), dir))) {
		throw new Error("Main cannot resume a private profile through PI_CODING_AGENT_SESSION_DIR");
	}
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") break;
		const [flag, inline] = arg.includes("=")
			? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
			: [arg, undefined];
		if (flag !== "--session" && flag !== "--fork" && flag !== "--session-dir") continue;
		const value = inline ?? args[++i];
		if (!value) throw new Error(`${flag} needs a value`);
		if (flag === "--session-dir") {
			if (agent !== "main" || privateRoots.some((dir) => within(canonical(path.resolve(cwd, value)), dir))) {
				throw new Error("Profile session storage cannot be overridden");
			}
			continue;
		}
		if (!value.includes("/") && !value.includes("\\") && !value.endsWith(".jsonl")) continue;
		const target = canonical(path.resolve(cwd, value));
		if (agent === "main" ? privateRoots.some((dir) => within(target, dir)) : !within(target, own)) {
			throw new Error(`${flag} cannot open a session from another agent profile`);
		}
	}
}

// Only repo-local resources may supplement main's global skill allow-list.
function projectSkillPaths(cwd) {
	const directories = [];
	let directory = path.resolve(cwd);
	while (true) {
		directories.push(directory);
		if (fs.existsSync(path.join(directory, ".git"))) break;
		const parent = path.dirname(directory);
		if (parent === directory) {
			// Outside a repository, do not inherit user or unrelated ancestor skills.
			directories.splice(1);
			break;
		}
		directory = parent;
	}
	// Actual project-local skills bypass main's global allow-list. The global
	// ~/.agents/skills root stays global even when cwd is home or a local alias.
	const globalSkills = canonical(path.join(os.homedir(), ".agents", "skills"));
	return directories.flatMap((dir) =>
		[".pi", ".agents", ".claude"].map((name) => path.join(dir, name, "skills")),
	).filter((dir) => fs.existsSync(dir) && fs.statSync(dir).isDirectory() && canonical(dir) !== globalSkills);
}

export function buildProfileArgs(profile, agentDir, args, cwd = process.cwd(), sessionEnv) {
	if (
		profile.subagent ||
		profile.tools === undefined ||
		profile.skills === undefined ||
		profile.extensions === undefined
	) {
		throw new Error(
			`${profile.name}: top-level profile requires subagent: false and explicit resource allow-lists`,
		);
	}
	checkSessionPaths(args, profile.name, agentDir, cwd, sessionEnv);
	if (profile.name !== "main") {
		for (const arg of args) {
			if (arg === "--") break;
			const flag = arg.split("=", 1)[0];
			if (RESOURCE_FLAGS.has(flag))
				throw new Error(`${flag} cannot override the ${profile.name} profile`);
		}
	}
	const flags = ["--system-prompt", profile.systemPrompt, "--no-extensions"];
	// The bootstrap is infrastructure, not an extra agent capability.
	if (profile.name !== "main" || profileReloadEnabled(args)) {
		flags.push("--extension", fileURLToPath(new URL("./reload-extension.mjs", import.meta.url)));
		for (const name of profile.extensions) {
			if (name === "mcp" || name === "codemode") {
				flags.push("--extension", `builtin:${name}`);
				continue;
			}
			const extension = path.join(agentDir, "extensions", name);
			if (!fs.existsSync(path.join(extension, "index.ts")))
				throw new Error(`Missing profile extension: ${name}`);
			flags.push("--extension", extension);
		}
	}
	if (profile.name !== "main") {
		if (profile.extensions.includes("mcp-collapse"))
			throw new Error("Private profiles cannot load the general MCP gateway");
		flags.push("--no-mcp", "--session-dir", path.join(agentDir, PROFILE_DIR, profile.name));
	}
	if (profile.skills !== undefined) {
		flags.push("--no-skills");
		for (const skillDir of resolveSkillDirectories(profile.skills, agentDir)) {
			flags.push("--skill", skillDir);
		}
	}
	if (profile.name === "main") {
		for (const skillPath of projectSkillPaths(cwd)) flags.push("--skill", skillPath);
	}
	if (profile.tools !== undefined)
		flags.push(
			profile.tools.length ? "--tools" : "--no-tools",
			...(profile.tools.length ? [profile.tools.join(",")] : []),
		);
	if (profile.model?.length) flags.push("--model", profile.model[0]);
	if (profile.thinkingLevel !== undefined) flags.push("--thinking", profile.thinkingLevel);
	return [...flags, ...args];
}

export async function main(argv = process.argv.slice(2), env = process.env) {
	const pkg = resolvePiPackage(env);
	const cli = piCli(pkg);
	const { agent, args } = selectProfile(argv);
	// Administrative commands do not create agent sessions.
	if (
		agent === "main" &&
		((args[0]?.startsWith("-") && ["--help", "-h", "--version", "-v"].includes(args[0])) ||
			["install", "remove", "uninstall", "update", "list", "config", "auth", "mcp"].includes(
				args[0],
			))
	) {
		return runCli(cli, args, env);
	}
	const agentDir = env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
	if (agent === "sandbox" || (agent === "main" && repositorySandbox(process.cwd()))) {
		const { runSandbox } = await import("../sandbox/runtime.mjs");
		return runSandbox({ agentDir, pkg, args: sandboxArguments(args), cwd: process.cwd() });
	}
	const profile = await loadProfile(agent, agentDir, pkg);
	return runCli(
		cli,
		buildProfileArgs(
			profile,
			agentDir,
			args,
			process.cwd(),
			env.PI_CODING_AGENT_SESSION_DIR,
		),
		env,
		{
			profile,
			agentDir,
			pkg,
			userArgs: args,
			cwd: process.cwd(),
		},
	);
}

export function runCli(cli, args, env, identity) {
	return new Promise((resolve, reject) => {
		const supervised = identity && profileReloadEnabled(identity.userArgs);
		const token = supervised ? randomUUID() : undefined;
		const childEnv = { ...env };
		if (identity?.profile.name === "main" && process.platform === "darwin") {
			const github = fileURLToPath(new URL("../github", import.meta.url));
			childEnv.PATH = [github, ...(env.PATH ?? "").split(path.delimiter).filter(dir => dir && dir !== github)].join(path.delimiter);
		}
		if (identity) childEnv.PI_USAGE_AGENT = identity.profile.name;
		else delete childEnv.PI_USAGE_AGENT;
		delete childEnv.PI_PROFILE_SKILL_WARNINGS;
		if (identity?.profile.skills) {
			const warnings = [];
			resolveSkillDirectories(identity.profile.skills, identity.agentDir, (warning) => warnings.push(warning));
			if (warnings.length) childEnv.PI_PROFILE_SKILL_WARNINGS = JSON.stringify(warnings);
		}
		if (token) childEnv.PI_PROFILE_RELOAD_TOKEN = token;
		else delete childEnv.PI_PROFILE_RELOAD_TOKEN;
		let childArgs = args;
		if (env.PI_SANDBOX === "1" && identity?.profile.name === "sandbox" && identity.fixedModel) {
			const separator = args.indexOf("--");
			const at = separator < 0 ? args.length : separator;
			childArgs = [...args.slice(0, at), "--provider", identity.fixedModel.provider, "--model", identity.fixedModel.id, ...args.slice(at)];
		}
		const child = spawn(process.execPath, [cli, ...childArgs], {
			stdio: supervised ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
			env: childEnv,
		});
		let continuation,
			reloadPlan,
			sandboxPlan,
			preparing = false;
		const cancelled = new Set();
		const rollback = () => { reloadPlan = undefined; };
		const reply = (id, result) => {
			if (!child.connected) return false;
			try {
				child.send({ type: "pi-profile-reload-result", id, token, ...result }, (error) => {
					if (error) rollback();
				});
				return true;
			} catch {
				rollback();
				return false;
			}
		};
		child.on("message", async (message) => {
			if (message === "pi-worktree-session-ready") {
				if (child.connected) child.send("pi-worktree-parent-yielded");
				return;
			}
			if (
				(identity?.profile.name === "main" || (identity?.profile.name === "sandbox" && env.PI_SANDBOX === "1")) &&
				message?.type === "pi-profile-continuation" &&
				Array.isArray(message.args) &&
				message.args.every((a) => typeof a === "string") &&
				typeof message.cwd === "string"
			) {
				if (!continuation && !reloadPlan && !sandboxPlan && !preparing) continuation = message;
				return;
			}
			if (!identity || message?.token !== token || typeof message.id !== "string") return;
			if (message.type === "pi-sandbox-cancel") {
				cancelled.add(message.id);
				if (sandboxPlan?.id === message.id) sandboxPlan = undefined;
				return;
			}
			if (message.type === "pi-sandbox-request") {
				const send = (result) => {
					if (child.connected) child.send({ type: "pi-sandbox-result", token, id: message.id, ...result }, (error) => { if (error) sandboxPlan = undefined; });
				};
				if (preparing || continuation || reloadPlan || sandboxPlan) {
					send({ status: "rejected", error: "Another session handoff is pending" });
					return;
				}
				preparing = true;
				try {
					const state = message.state;
					if (!state || typeof state.cwd !== "string" || !path.isAbsolute(state.cwd)) throw new Error("Invalid sandbox working directory");
					if (state.model && (typeof state.model.provider !== "string" || typeof state.model.id !== "string")) throw new Error("Invalid sandbox model");
					const { preflightSandbox } = await import("../sandbox/runtime.mjs");
					preflightSandbox(identity.pkg);
					await loadProfile("sandbox", identity.agentDir, identity.pkg);
					const tuiIndex = identity.userArgs.findIndex((arg) => arg === "--tui-mode" || arg.startsWith("--tui-mode="));
					const tuiMode = tuiIndex < 0 ? undefined : identity.userArgs[tuiIndex].split("=")[1] ?? identity.userArgs[tuiIndex + 1];
					const args = sandboxArguments([
						...(tuiMode ? ["--tui-mode", tuiMode] : []),
						...(state.thinking ? ["--thinking", state.thinking] : []),
						...(["rpc", "json"].includes(state.mode) ? ["--mode", state.mode] : []),
					]);
					if (cancelled.has(message.id) || !child.connected || child.exitCode !== null) return;
					sandboxPlan = { id: message.id, cwd: fs.realpathSync(state.cwd), model: state.model, args };
					send({ status: "restart" });
				} catch (error) {
					sandboxPlan = undefined;
					send({ status: "rejected", error: error.message });
				} finally { preparing = false; cancelled.delete(message.id); }
				return;
			}
			if (message.type === "pi-profile-reload-cancel") {
				cancelled.add(message.id);
				if (reloadPlan?.id === message.id) rollback();
				return;
			}
			if (message.type !== "pi-profile-reload-request") return;
			if (preparing || continuation || reloadPlan || sandboxPlan) {
				reply(message.id, {
					status: "rejected",
					error: "Another session handoff is already pending",
				});
				return;
			}
			preparing = true;
			try {
				const profile = await loadProfile(identity.profile.name, identity.agentDir, identity.pkg);
				const plan = prepareProfileReload(
					{ ...identity, env },
					profile,
					message.state,
					buildProfileArgs,
				);
				if (cancelled.has(message.id) || !child.connected || child.exitCode !== null) return;
				if (!plan) {
					reply(message.id, { status: "unchanged" });
					return;
				}
				const nextEnv = profileReloadEnvironment(env);
				delete nextEnv.PI_REMOTE_RELOAD;
				const { remoteReloadId, sessionId } = message.state;
				if (typeof remoteReloadId === "string" && typeof sessionId === "string")
					nextEnv.PI_REMOTE_RELOAD = JSON.stringify({ id: remoteReloadId, sessionId });
				reloadPlan = { ...plan, id: message.id, env: nextEnv };
				if (!reply(message.id, { status: "restart" })) rollback();
			} catch (error) {
				rollback();
				reply(message.id, { status: "rejected", error: error.message });
			} finally {
				preparing = false;
				cancelled.delete(message.id);
			}
		});
		let interrupted;
		const forward = (signal) => {
			interrupted = signal;
			child.kill(signal);
		};
		process.on("SIGINT", forward);
		process.on("SIGTERM", forward);
		child.on("error", reject);
		child.on("close", async (code, signal) => {
			process.off("SIGINT", forward);
			process.off("SIGTERM", forward);
			try {
				if (sandboxPlan && !signal && !interrupted && code === 0) {
					const { runSandbox } = await import("../sandbox/runtime.mjs");
					resolve(await runSandbox({ agentDir: identity.agentDir, pkg: identity.pkg, ...sandboxPlan }));
				} else if (reloadPlan && !signal && !interrupted && code === 0) {
					process.chdir(reloadPlan.cwd);
					resolve(
						await runCli(
							cli,
							reloadPlan.built,
							reloadPlan.env,
							{ ...identity, profile: reloadPlan.profile },
						),
					);
				} else if (continuation && !signal && !interrupted) {
					const nextEnv = { ...env };
					// Cleanup may have removed our previous cwd. Enter the verified successor first.
					process.chdir(fs.realpathSync(continuation.cwd));
					const profile = await loadProfile(identity.profile.name, identity.agentDir, identity.pkg);
					const plan = prepareProfileContinuation(
						{ ...identity, env }, profile, continuation, buildProfileArgs,
					);
					for (const key of Object.keys(nextEnv))
						if (key.startsWith("PI_WORKTREE_") || key === "PI_LOOP_HANDOFF") delete nextEnv[key];
					for (const [key, value] of Object.entries(continuation.changes ?? {}))
						if (
							(key.startsWith("PI_WORKTREE_") || key === "PI_LOOP_HANDOFF") &&
							typeof value === "string"
						)
							nextEnv[key] = value;
					resolve(await runCli(cli, plan.built, nextEnv, { ...identity, profile: plan.profile }));
				} else
					resolve(
						signal || interrupted
							? 128 + (os.constants.signals[signal || interrupted] ?? 0)
							: (code ?? 1),
					);
			} catch (error) {
				reject(error);
			}
		});
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			console.error(`pi profile: ${error.message}`);
			process.exitCode = 1;
		},
	);
}
