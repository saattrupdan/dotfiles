import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import path from "node:path";
import { runGoogleLogin } from "./google-login.mjs";

function fixture(t, login) {
	const root = fs.mkdtempSync("/tmp/pi-google-login-");
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const browser = process.platform === "darwin" ? "open" : "xdg-open";
	for (const [name, code] of [["gws", login], [browser, "require('node:fs').writeFileSync(process.env.LOGIN_OPENED, JSON.stringify(process.argv.slice(2)));"]]) {
		fs.writeFileSync(path.join(root, name), "#!" + process.execPath + "\n" + code, { mode: 0o700 });
	}
	const opened = path.join(root, "opened.json");
	return { root, opened, env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, LOGIN_OPENED: opened, LOGIN_ARGS: path.join(root, "args.json") } };
}

test("Google recovery opens the OAuth browser URL and completes a shared Workspace login", async t => {
	const f = fixture(t, [
		"const fs=require('node:fs'); fs.writeFileSync(process.env.LOGIN_ARGS,JSON.stringify(process.argv.slice(2)));",
		"process.stdout.write('Open this URL in your browser:\\nhttps://accounts.google.com/o/oauth2/auth?client_id=fixture');",
		"setTimeout(()=>process.stdout.write('&redirect_uri=http://localhost:12345\\n'),20);",
		"const poll=setInterval(()=>{if(fs.existsSync(process.env.LOGIN_OPENED)){clearInterval(poll);process.exit(0);}},10);",
	].join("\n"));
	await runGoogleLogin({ env: f.env, timeoutMs: 10_000 });
	assert.deepEqual(JSON.parse(fs.readFileSync(f.opened, "utf8")), ["https://accounts.google.com/o/oauth2/auth?client_id=fixture&redirect_uri=http://localhost:12345"]);
	const args = JSON.parse(fs.readFileSync(f.env.LOGIN_ARGS, "utf8"));
	assert.deepEqual(args.slice(0, 3), ["auth", "login", "--scopes"]);
	assert.ok(args[3].includes("/gmail.modify") && args[3].includes("/calendar"));
	assert.doesNotMatch(args[3], /cloud-platform|pubsub/);
});

test("Google recovery rejects failed login and will not open an unrelated URL", async t => {
	const f = fixture(t, "console.log('https://untrusted.example/sign-in'); process.exitCode=1;");
	await assert.rejects(runGoogleLogin({ env: f.env, timeoutMs: 10_000 }), /failed/);
	assert.equal(fs.existsSync(f.opened), false);
});

test("Google recovery stops an abandoned login and its nested OAuth listener", async t => {
	const nested = "const fs=require('node:fs');const server=require('node:http').createServer((_req,res)=>res.end('OAuth listener'));server.listen(0,'127.0.0.1',()=>fs.writeFileSync(process.env.LOGIN_CHILD,JSON.stringify({pid:process.pid,port:server.address().port})));";
	const f = fixture(t, "require('node:child_process').spawn(process.execPath,['-e'," + JSON.stringify(nested) + "],{stdio:['ignore','inherit','ignore']});console.log('https://accounts.google.com/o/oauth2/auth?client_id=fixture');setInterval(()=>{},1000);");
	f.env.LOGIN_CHILD = path.join(f.root, "child.json");
	let child;
	t.after(() => { if (child) { try { process.kill(child.pid, "SIGKILL"); } catch { /* Already terminated. */ } } });
	await assert.rejects(runGoogleLogin({ env: f.env, timeoutMs: 10_000 }), /timed out/);
	assert.equal(fs.existsSync(f.opened), true);
	child = JSON.parse(fs.readFileSync(f.env.LOGIN_CHILD, "utf8"));
	await assert.rejects(fetch("http://127.0.0.1:" + child.port));
});
