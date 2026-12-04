import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { runDailyDigest, scheduledCommand } from "./daily-digest.mjs";
import { piCli, resolvePiPackage } from "../profile/launcher.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
async function waitFor(check, timeout = 20_000) {
	const end = Date.now() + timeout;
	while (Date.now() < end) { const result = check(); if (result) return result; await delay(30); }
	throw new Error("Timed out waiting for fixture");
}

test("scheduled loadout keeps notifications, speech and unrelated write tools out", async () => {
	const command = await scheduledCommand();
	const extensions = command.flatMap((arg, index) => arg === "--extension" ? [command[index + 1]] : []);
	assert.ok(extensions.some(value => value.endsWith("/daily-digest")));
	assert.ok(!extensions.some(value => /\/(notify|voice-input|subagent|loop)$/.test(value)));
	const tools = command[command.indexOf("--tools") + 1].split(",");
	assert.ok(tools.includes("publish_daily_digest")); assert.ok(!tools.includes("bash")); assert.ok(!tools.includes("store_memory"));
});

test("actual Pi RPC opens one dashboard, survives agent_end silently, and exits after its last tab disconnects", { timeout: 35_000 }, async () => {
	const root = fs.mkdtempSync("/tmp/pi-digest-rpc-");
	const agent = path.join(root, "agent"); fs.mkdirSync(agent);
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ cacheWarming: "off", compaction: { enabled: false } }));
	const extension = path.join(root, "fixture.ts"), opened = path.join(root, "opened.json");
	const sdk = path.join(resolvePiPackage(process.env), "dist/index.js");
	const ai = path.join(here, "../extensions/node_modules/@earendil-works/pi-ai/dist/index.js");
	fs.writeFileSync(extension, `
import * as fs from 'node:fs';
import * as Type from ${JSON.stringify(path.join(here, '../extensions/node_modules/typebox/build/typebox.mjs'))};
import { createCodemodeExtension } from ${JSON.stringify(sdk)};
import { createAssistantMessageEventStream } from ${JSON.stringify(ai)};
import register from ${JSON.stringify(path.join(here, '../extensions/daily-digest/index.ts'))};
export default function(pi) {
 let runId, requests=0; const created=[]; const stamp=String(Date.now()-3600000);
 register({...pi, exec:async(command,args)=>{ if(!['open','xdg-open','explorer.exe'].includes(command)) throw Error('Unexpected external command'); fs.writeFileSync(${JSON.stringify(opened)}, JSON.stringify(args)); return {code:0,stdout:'',stderr:'',killed:false}; }}, async(method)=>{
  if(method==='gmail.users.getProfile') return {emailAddress:'fixture@example.test'};
  if(method==='gmail.users.threads.list') return {threads:[{id:'fixture-email'}]};
  if(method==='gmail.users.threads.get') return {id:'fixture-email',messages:[{id:'fixture-message',internalDate:stamp,labelIds:['INBOX'],payload:{mimeType:'text/plain',headers:[{name:'From',value:'Pat <pat@example.test>'},{name:'Subject',value:'Planning agenda'}],body:{data:Buffer.from('Please send agenda feedback today.').toString('base64url')}}}]};
  if(method==='calendar.calendarList.list') return {items:[]};
  throw Error('Unexpected Google request');
 }, async()=>Buffer.from('UklGRigAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQQAAADIAMgA','base64'));
 createCodemodeExtension({models:false})(pi);
 for(const name of ['mcp__todoist__find_tasks_by_date','recall_memory']) pi.registerTool({name,label:name,description:'Account-free fixture',parameters:Type.Object({}),execute:async()=>({content:[{type:'text',text:name==='recall_memory'?'':JSON.stringify({tasks:[]})}],details:{}})});
 for(const name of ['user_info','find_tasks','find_completed_tasks','add_tasks']) pi.registerTool({name:'mcp__todoist__'+name,label:name,description:'Account-free Todoist fixture',parameters:name==='add_tasks'?Type.Object({tasks:Type.Array(Type.Object({content:Type.String(),description:Type.Optional(Type.String()),dueString:Type.String(),projectId:Type.String()}))}):Type.Object({}),execute:async(_id,args)=>{let data;if(name==='user_info') data={userId:'fixture-user'};else if(name==='add_tasks'){const task={...args.tasks[0],id:'created-task',dueDate:args.tasks[0].dueString};created.push(task);fs.writeFileSync(${JSON.stringify(path.join(root, 'tasks.json'))},JSON.stringify(created));data={tasks:[task],successCount:1,failureCount:0,totalRequested:1,failures:[]};}else data={tasks:[],hasMore:false};return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data,details:{}};}});
 pi.on('tool_result',event=>{ if(event.toolName==='collect_daily_digest') runId=event.details.runId; });
 pi.registerProvider('digest-fixture',{
  api:'digest-fixture-api',baseUrl:'http://fixture.invalid',apiKey:'fixture-not-a-secret',
  models:[{id:'fixture',name:'Fixture',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32000,maxTokens:1000}],
  streamSimple(model,context,options){
   const step=requests++, stream=createAssistantMessageEventStream();
   const code=step===0?'try { await tools.mcp__todoist__add_tasks({tasks:[{content:String(123),dueString:String(123),projectId:String(123)}]}); } catch {} text(await tools.collect_daily_digest({}));': 'text(await tools.publish_daily_digest('+JSON.stringify({runId,digest:{summary:'Pat emailed about the planning agenda. Send your feedback today.',attention:[{title:'Reply about the agenda',reason:'Pat requested feedback today.',refs:['s1'],todoistTask:'Send Pat agenda feedback'}],preparation:[],extras:[]}})+'));';
   const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,content:step<2?[...(step===0?[{type:'toolCall',id:'escape',name:'mcp__todoist__add_tasks',arguments:{tasks:[{content:'Forbidden unparented write',dueString:'today',projectId:'inbox'}]}}]:[]),{type:'toolCall',id:'code'+step,name:'codemode',arguments:{description:'Generate fixture digest',code}}]:[{type:'text',text:'Dashboard ready.'}],stopReason:step<2?'toolUse':'stop',timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
   queueMicrotask(async()=>{try {await options?.onPayload?.({fixture:true}); await options?.onResponse?.({status:200,headers:new Headers(),url:'http://fixture.invalid'},model); stream.push({type:'done',reason:step<2?'toolUse':'stop',message}); stream.end();} catch(error){stream.push({type:'error',reason:'error',error:{...message,stopReason:'error',errorMessage:String(error)}});stream.end();}});
   return stream;
  }
 });
}
`);
	const directory = path.join(root, "state");
	let failure, dashboardUrl;
	const running = runDailyDigest({ directory, deadline: new Date(Date.now() + 30_000), startupMs: 20_000,
		env: { HOME: root },
		command: [process.execPath, piCli(resolvePiPackage(process.env)), "--mode", "rpc", "--agent-dir", agent, "--no-session", "--no-extensions", "--extension", extension, "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes", "--no-builtin-tools", "--tools", "codemode,collect_daily_digest,publish_daily_digest,mcp__todoist__find_tasks_by_date,mcp__todoist__user_info,mcp__todoist__find_tasks,mcp__todoist__find_completed_tasks,mcp__todoist__add_tasks,recall_memory", "--provider", "digest-fixture", "--model", "fixture"],
	}).catch(error => { failure = error; });
	try {
		await waitFor(() => { if (failure) throw failure; return fs.existsSync(opened); });
		await waitFor(() => { if (failure) throw failure; const file = path.join(directory, "status.json"); return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).state === "ready"; });
		const [url] = JSON.parse(fs.readFileSync(opened, "utf8")); dashboardUrl = new URL(url);
		const saved = JSON.parse(fs.readFileSync(path.join(root, "tasks.json"), "utf8"));
		assert.equal(saved.length, 1); assert.equal(saved[0].content, "Send Pat agenda feedback");
		const html = await (await fetch(url)).text(); assert.match(html, /<audio[^>]+src="data:audio\/wav;base64,/); assert.match(html, /Added to Todoist/); assert.match(html, /<h1>\w+, \d+ \w+ \d{4}<\/h1>/);
		await delay(200); // The model has stopped; HTTP must remain available, with no voice request.
		assert.equal((await fetch(url)).status, 200);
		assert.deepEqual(await runDailyDigest({ directory }), { state: "already-running" });
		const target = new URL(url);
		const tab = new AbortController();
		const presence = await fetch(target.origin + "/presence?key=" + target.searchParams.get("key"), { signal: tab.signal });
		assert.equal(presence.status, 200); tab.abort();
		await running; assert.equal(failure, undefined);
		await assert.rejects(fetch(url));
		assert.equal(JSON.parse(fs.readFileSync(path.join(directory, "status.json"), "utf8")).state, "closed");
	} finally {
		if (dashboardUrl) await fetch(dashboardUrl.origin + "/close", { method: "POST", headers: { Authorization: "Bearer " + dashboardUrl.searchParams.get("key"), Origin: dashboardUrl.origin, "Content-Type": "application/json" } }).catch(() => undefined);
		await running; fs.rmSync(root, { recursive: true, force: true });
	}
});

test("scheduled Google failure exits unsuccessfully and opens sign-in instead of a partial dashboard", { timeout: 20_000 }, async () => {
	const root = fs.mkdtempSync("/tmp/pi-digest-required-rpc-");
	const agent = path.join(root, "agent"); fs.mkdirSync(agent);
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ cacheWarming: "off", compaction: { enabled: false } }));
	const opened = path.join(root, "login-opened.json");
	const dashboard = path.join(root, "dashboard-opened");
	const bin = path.join(root, "bin"); fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "gws"), "#!" + process.execPath + "\n" +
		"const fs=require('node:fs');if(process.argv[2]==='auth'){console.log('https://accounts.google.com/o/oauth2/auth?client_id=fixture');const timer=setInterval(()=>{if(fs.existsSync(" + JSON.stringify(opened) + ")){clearInterval(timer);process.exit(0);}},10);}else{console.log(JSON.stringify({error:{code:401,reason:'authError'}}));process.exitCode=2;}", { mode: 0o700 });
	const browser = process.platform === "darwin" ? "open" : "xdg-open";
	fs.writeFileSync(path.join(bin, browser), "#!" + process.execPath + "\nrequire('node:fs').writeFileSync(" + JSON.stringify(opened) + ",JSON.stringify(process.argv.slice(2)));", { mode: 0o700 });
	const extension = path.join(root, "fixture.ts");
	fs.writeFileSync(extension, 		"import fs from 'node:fs';\n" +
		"import * as Type from " + JSON.stringify(path.join(here, "../extensions/node_modules/typebox/build/typebox.mjs")) + ";\n" +
		"import {createAssistantMessageEventStream} from " + JSON.stringify(path.join(here, "../extensions/node_modules/@earendil-works/pi-ai/dist/index.js")) + ";\n" +
		"import register from " + JSON.stringify(path.join(here, "../extensions/daily-digest/index.ts")) + ";\n" +
		"export default function(pi){register({...pi,exec:async()=>{fs.writeFileSync(" + JSON.stringify(dashboard) + ",'unexpected');return {code:0,stdout:'',stderr:'',killed:false};}});" +
		"for(const name of ['mcp__todoist__find_tasks_by_date','recall_memory'])pi.registerTool({name,label:name,description:'Fixture',parameters:Type.Object({}),execute:async()=>({content:[{type:'text',text:JSON.stringify({tasks:[]})}],details:{}})});" +
		"pi.registerProvider('digest-failure',{api:'digest-failure-api',baseUrl:'http://fixture.invalid',apiKey:'fixture',models:[{id:'fixture',name:'Fixture',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32000,maxTokens:1000}],streamSimple(model){const stream=createAssistantMessageEventStream();const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[{type:'toolCall',id:'collect',name:'collect_daily_digest',arguments:{}}],stopReason:'toolUse',timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};queueMicrotask(()=>{stream.push({type:'done',reason:'toolUse',message});stream.end();});return stream;}});}");
	try {
		await assert.rejects(runDailyDigest({ directory: path.join(root, "state"), startupMs: 10_000, deadline: new Date(Date.now() + 15_000), env: { HOME: root, PATH: bin + path.delimiter + process.env.PATH },
			command: [process.execPath, piCli(resolvePiPackage(process.env)), "--mode", "rpc", "--agent-dir", agent, "--no-session", "--no-extensions", "--extension", extension, "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes", "--no-builtin-tools", "--tools", "collect_daily_digest,publish_daily_digest,mcp__todoist__find_tasks_by_date,recall_memory", "--provider", "digest-failure", "--model", "fixture"],
		}));
		await waitFor(() => fs.existsSync(opened), 5000);
		assert.ok(JSON.parse(fs.readFileSync(opened, "utf8"))[0].startsWith("https://accounts.google.com/o/oauth2/auth?"));
		assert.equal(fs.existsSync(dashboard), false);
		assert.equal(JSON.parse(fs.readFileSync(path.join(root, "state/status.json"), "utf8")).state, "generation-failed");
	} finally { await delay(100); fs.rmSync(root, { recursive: true, force: true }); }
});

test("scheduler expires only its own runtime and recovers after a failed startup", async () => {
	const directory = fs.mkdtempSync("/tmp/pi-digest-lease-");
	const unrelated = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
	const ready = "process.stdin.resume();process.stdin.once('data',()=>{console.log(JSON.stringify({type:'tool_execution_end',toolName:'publish_daily_digest',isError:false}));});setInterval(()=>{},1000);";
	try {
		assert.deepEqual(await runDailyDigest({ directory, deadline: new Date(Date.now() + 800), command: [process.execPath, "-e", ready] }), { state: "expired" });
		await assert.rejects(runDailyDigest({ directory, startupMs: 150, deadline: new Date(Date.now() + 2000), command: [process.execPath, "-e", "process.stdin.resume();setInterval(()=>{},1000)"] }));
		assert.equal(unrelated.exitCode, null);
		const finish = ready.replace("setInterval(()=>{},1000);", "setTimeout(()=>process.exit(0),100);");
		assert.deepEqual(await runDailyDigest({ directory, command: [process.execPath, "-e", finish] }), { state: "closed" });
	} finally { unrelated.kill(); fs.rmSync(directory, { recursive: true, force: true }); }
});
