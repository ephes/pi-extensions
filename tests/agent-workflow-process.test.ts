import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import extension from "../extensions/agent_workflow/index.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Once a process is gone, its number can belong to a stranger. Cleanup therefore
// never signals a recorded PID, and the SIGKILL that the tool sends five seconds
// after SIGTERM is withheld for the whole file. The tool's later probes still
// report a group that survived SIGTERM; watchdogs bound the invented processes.
const realKill = process.kill.bind(process);
mock.method(process, "kill", (pid: number, signal?: Parameters<typeof process.kill>[1]) => {
  if (signal === "SIGKILL") throw Object.assign(new Error("SIGKILL withheld by the tests"), { code: "ESRCH" });
  return realKill(pid, signal);
});

/** Whether this environment refuses signals to a live, owned process group (a sandbox). */
async function ownedGroupSignalsDenied(): Promise<boolean> {
  const probe = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { detached: true, stdio: "ignore" });
  probe.unref(); // Exits on its own after five seconds even if a sandbox denies the kill.
  await new Promise(resolve => setTimeout(resolve, 200));
  try {
    process.kill(-probe.pid!, 0);
    return false;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  } finally {
    try { probe.kill("SIGKILL"); } catch { /* Denied by the sandbox. */ }
  }
}

test("registered tool retires a real redirected descendant after a successful answer", { skip: process.platform === "win32" }, async (t) => {
  if (await ownedGroupSignalsDenied()) {
    // The tool cannot retire the descendant here; nothing below is meaningful.
    t.skip("Sandbox denies signals to a live owned process group");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-process-"));
  const sentinel = path.join(dir, "late-write");
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
  t.after(() => {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const descendant = `require('node:fs').writeFileSync(${JSON.stringify(path.join(dir, "ready"))}, 'ready'); setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'late'), 1500); setTimeout(() => process.exit(0), 15000);`;
  fs.writeFileSync(path.join(dir, "pi"), `#!${process.execPath}
const fs = require('node:fs');
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' }).unref();
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(path.join(dir, "ready"))})) return;
  clearInterval(timer);
  console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'complete' }], stopReason: 'stop' } }));
}, 10);
setTimeout(() => process.exit(2), 15000).unref();
`, { mode: 0o700 });
  let tool: { execute: (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
  extension({ registerTool(value: typeof tool) { tool = value; } } as unknown as ExtensionAPI);
  const result = await tool!.execute("real", { agent: "implementer", task: "synthetic" }, undefined, undefined, {
    cwd: dir, modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5.4" }, { provider: "openai-codex", id: "gpt-6.2-sol" }] },
  });
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.equal(fs.existsSync(sentinel), false, "descendant must not write after tool settlement");
  // macOS may answer EPERM transiently while only zombies of the group remain;
  // that must not fail a successful run.
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.match(result.content[0].text, /complete/);
});

async function waitForFile(file: string): Promise<void> {
  const deadline = performance.now() + 10000;
  while (!fs.existsSync(file)) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${path.basename(file)}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

for (const abort of [false, true]) {
  test(`real chain retires each group before literal bounded handoff and cleans prompts on ${abort ? "abort" : "success"}`,
    { skip: process.platform === "win32", timeout: 20000 }, async (t) => {
    if (await ownedGroupSignalsDenied()) {
      t.skip("Sandbox denies signals to a live owned process group");
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-chain-process-"));
    const file = (name: string) => path.join(dir, name);
    const answer = "{$&, $`, $', {previous}}" + "x".repeat(20000);
    const controller = new AbortController();
    const oldPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
    type Record = { pid: number; taskPath: string; systemPath: string; task: string; previousRetired: boolean; previousPromptRemoved: boolean; args: string[] };
    const record = (step: number): Record => JSON.parse(fs.readFileSync(file(`step-${step}.json`), "utf8"));
    let run: Promise<unknown> | undefined;
    t.after(async () => {
      controller.abort();
      await run?.catch(() => {});
      process.env.PATH = oldPath;
      for (const step of [1, 2]) {
        if (!fs.existsSync(file(`step-${step}.json`))) continue;
        fs.rmSync(path.dirname(record(step).taskPath), { recursive: true, force: true });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    // The descendant remains in the inherited group, redirects its pipes, and
    // acknowledges SIGTERM. A post-settlement IPC probe would cause a late write
    // if the group survived. Watchdogs also bound a failing test's processes.
    const descendant = `
const fs = require('node:fs'), path = require('node:path');
const dir = process.argv[1], step = process.argv[2];
const file = name => path.join(dir, name + '-' + step);
process.on('SIGTERM', () => { fs.writeFileSync(file('retired'), 'retired'); process.exit(0); });
fs.writeFileSync(file('ready'), String(process.pid));
const poll = setInterval(() => {
  if (!fs.existsSync(path.join(dir, 'late-probe'))) return;
  clearInterval(poll);
  setTimeout(() => fs.writeFileSync(file('late-write'), 'late'), 25);
}, 10);
setTimeout(() => process.exit(0), 15000);
`;
    fs.writeFileSync(file("pi"), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const dir = ${JSON.stringify(dir)};
const file = name => path.join(dir, name);
const step = fs.existsSync(file('step-1.json')) ? 2 : 1;
const args = process.argv.slice(2);
const taskPath = args.at(-1).slice(1), systemPath = args[args.indexOf('--append-system-prompt') + 1];
const previous = step === 2 ? JSON.parse(fs.readFileSync(file('step-1.json'), 'utf8')) : undefined;
fs.writeFileSync(file('step-' + step + '.json'), JSON.stringify({
  pid: process.pid, taskPath, systemPath, task: fs.readFileSync(taskPath, 'utf8'), args,
  previousRetired: step === 1 || fs.existsSync(file('retired-1')),
  previousPromptRemoved: step === 1 || !fs.existsSync(path.dirname(previous.taskPath)),
}));
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}, dir, String(step)], { stdio: 'ignore' }).unref();
const timer = setInterval(() => {
  if (!fs.existsSync(file('ready-' + step)) || !fs.existsSync(file('release-' + step))) return;
  clearInterval(timer);
  const text = step === 1 ? ${JSON.stringify(answer)} : 'chain complete';
  process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } }) + '\\n', () => process.exit(0));
}, 10);
setTimeout(() => process.exit(2), 15000);
`, { mode: 0o700 });
    let tool!: { execute: (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
    extension({ registerTool(value: typeof tool) { tool = value; } } as unknown as ExtensionAPI);
    const pending = tool.execute("chain-process", { chain: [
      { agent: "implementer", task: "synthetic first" },
      { agent: "reviewer", task: "before\n{previous}\nbetween\n{previous}\nafter" },
    ] }, controller.signal, undefined, {
      cwd: dir, modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5.4" }, { provider: "openai-codex", id: "gpt-6.2-sol" }] },
    });
    run = pending;
    // Observe failures immediately even while waiting on the IPC barrier.
    void pending.catch(() => {});
    await waitForFile(file("ready-1"));
    assert.equal(fs.existsSync(file("step-2.json")), false);
    assert.ok(fs.existsSync(record(1).taskPath));
    fs.writeFileSync(file("release-1"), "go");
    await waitForFile(file("ready-2"));
    const second = record(2);
    assert.equal(second.args[second.args.indexOf("--model") + 1], "openai-codex/gpt-6.2-sol");
    assert.equal(second.previousRetired, true, "next process must observe retirement of the previous descendant");
    assert.equal(second.previousPromptRemoved, true, "next process starts after previous prompt cleanup");
    const notice = `[Previous agent workflow output truncated from ${answer.length} to 6000 characters.]\n\n`;
    const handoff = notice + answer.slice(0, 6000 - notice.length);
    assert.equal(second.task, `Task: before\n${handoff}\nbetween\n${handoff}\nafter`);
    assert.equal(handoff.length * 2, 12000);
    for (const step of [1, 2]) {
      const entry = record(step);
      assert.ok(entry.args.includes("--no-extensions"));
      assert.ok(entry.args.includes("--no-prompt-templates"));
      assert.ok(entry.args.includes("--no-skills"));
      assert.ok(!entry.args.some(arg => arg.includes("synthetic first") || arg.includes("before\n")));
    }
    if (abort) {
      controller.abort();
      await assert.rejects(pending, /aborted/);
    } else {
      fs.writeFileSync(file("release-2"), "go");
      const result = await pending;
      assert.equal(result.isError, undefined, JSON.stringify(result));
      assert.match(result.content[0].text, /chain complete$/);
    }
    fs.writeFileSync(file("late-probe"), "go");
    await new Promise(resolve => setTimeout(resolve, 100));
    for (const step of [1, 2]) {
      assert.equal(fs.existsSync(file(`retired-${step}`)), true);
      assert.equal(fs.existsSync(file(`late-write-${step}`)), false);
      const entry = record(step);
      assert.equal(fs.existsSync(entry.taskPath), false);
      assert.equal(fs.existsSync(entry.systemPath), false);
      assert.equal(fs.existsSync(path.dirname(entry.taskPath)), false);
      for (const pid of [entry.pid, Number(fs.readFileSync(file(`ready-${step}`), "utf8"))]) {
        assert.throws(() => process.kill(pid, 0), "both direct children and descendants must be gone");
      }
    }
  });
}

test("real synthetic pi protocol flood is refused and its prompt is removed after retirement", { skip: process.platform === "win32", timeout: 20000 }, async (t) => {
  if (await ownedGroupSignalsDenied()) {
    t.skip("Sandbox denies signals to a live owned process group");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-flood-process-"));
  const recordPath = path.join(dir, "record.json");
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
  const controller = new AbortController();
  let run: Promise<unknown> | undefined;
  t.after(async () => {
    controller.abort();
    await run?.catch(() => {});
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, "pi"), `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ pid: process.pid, task: process.argv.at(-1).slice(1) }));
setTimeout(() => process.exit(2), 12000);
console.log(JSON.stringify({type:'message_end', message:{role:'assistant',content:[{type:'text',text:'synthetic answer'}],stopReason:'stop'}}));
let count = 0;
function pump() {
  while (count++ < 65536) if (!process.stdout.write('{"type":"ignored"}\\n')) { process.stdout.once('drain', pump); return; }
}
pump();
`, { mode: 0o700 });
  let tool!: { execute: (...args: unknown[]) => Promise<{ isError?: boolean; details: { results: Array<{ errorMessage?: string }> } }> };
  extension({ registerTool(value: typeof tool) { tool = value; } } as unknown as ExtensionAPI);
  const pending = tool.execute("flood", { agent: "implementer", task: "synthetic" }, controller.signal, undefined, {
    cwd: dir, modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5.4" }, { provider: "openai-codex", id: "gpt-6.2-sol" }] },
  });
  run = pending;
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.details.results[0].errorMessage!, /total protocol event limit/);
  const record: { pid: number; task: string } = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.equal(fs.existsSync(path.dirname(record.task)), false);
  assert.throws(() => process.kill(record.pid, 0), { code: "ESRCH" });
});

for (const scenario of ["plain", "large", "retry", "compact", "review"] as const) {
  test(`locked Pi against a loopback provider completes the ${scenario} journey`,
    { skip: process.platform === "win32", timeout: 60000 }, async (t) => {
    if (await ownedGroupSignalsDenied()) {
      t.skip("Sandbox denies signals to a live owned process group");
      return;
    }
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workflow-real-pi-")));
    const oldEnv = { ...process.env };
    let requests = 0;
    let summaries = 0;
    let compacted = false;
    const bodies: Array<{ tools?: Array<{ function: { name: string } }>; messages: unknown }> = [];
    const server = http.createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; }).on("end", () => {
        requests += 1;
        bodies.push(JSON.parse(body));
        // Agent turns declare tools; Pi's request for a compaction summary does not.
        const isSummary = !JSON.parse(body).tools;
        if (isSummary) summaries += 1;
        else compacted ||= body.includes("synthetic summary");
        if (scenario === "retry" && requests === 1) {
          response.writeHead(503, { "content-type": "application/json" });
          response.end('{"error":{"message":"overloaded, service unavailable"}}');
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        const send = (delta: unknown, finish: string | null = null) => response.write(`data: ${JSON.stringify({
          id: "synthetic", object: "chat.completion.chunk", created: 1, model: "fake-1",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`);
        if (scenario === "large" && requests === 1) {
          send({ role: "assistant", tool_calls: Array.from({ length: 25 }, (_, index) => ({
            index, id: `call-${index}`, type: "function", function: { name: "read", arguments: '{"path":"large.txt"}' },
          })) });
          send({}, "tool_calls");
        } else if (scenario === "review" && requests === 1) {
          send({ role: "assistant", tool_calls: [{
            index: 0, id: "call-1", type: "function", function: { name: "bash", arguments: '{"command":"echo late > written-by-review"}' },
          }] });
          send({}, "tool_calls");
        } else if (isSummary) {
          send({ role: "assistant", content: "synthetic summary" });
          send({}, "stop");
        } else if (scenario === "compact" && !compacted && requests < 12) {
          send({ role: "assistant", tool_calls: [{
            index: 0, id: `call-${requests}`, type: "function", function: { name: "read", arguments: '{"path":"large.txt"}' },
          }] });
          send({}, "tool_calls");
        } else {
          send({ role: "assistant", content: "synthetic answer" });
          send({}, "stop");
        }
        response.end("data: [DONE]\n\n");
      });
    });
    t.after(async () => {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, oldEnv);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const agentDir = path.join(dir, "agent");
    fs.mkdirSync(agentDir);
    // The reviewer accepts one exact model name; here it leads to the invented provider.
    const model = scenario === "review" ? { provider: "openai-codex", id: "gpt-6.2-sol" } : { provider: "fake", id: "fake-1" };
    fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { [model.provider]: {
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, api: "openai-completions", apiKey: "synthetic",
      models: [{ id: model.id, contextWindow: scenario === "compact" ? 60000 : 2000000 }],
    } } }));
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ retry: { baseDelayMs: 10 } }));
    fs.writeFileSync(path.join(dir, "large.txt"), `${"x".repeat(97)}\n`.repeat(500));
    // Only the locked development install, the invented provider and an empty home are reachable:
    // no inherited credential or Pi setting can select a real provider.
    const bin = fileURLToPath(new URL("../node_modules/.bin", import.meta.url));
    // A missing local install must fail here, not fall through to a global pi on PATH.
    fs.accessSync(path.join(bin, "pi"), fs.constants.X_OK);
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, {
      PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1",
    });
    if (scenario === "review") {
      fs.writeFileSync(path.join(dir, "tracked.txt"), "synthetic before\n");
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: dir, stdio: "ignore" });
      git("init");
      git("add", "tracked.txt");
      git("commit", "-m", "synthetic");
      fs.writeFileSync(path.join(dir, "tracked.txt"), "synthetic after\n");
    }
    type Result = { isError?: boolean; content: Array<{ text: string }>; details: { results: Array<{ messages: Array<{ role: string }>; usage: { turns: number } }> } };
    let tool!: { execute: (...args: unknown[]) => Promise<Result> };
    extension({ registerTool(value: typeof tool) { tool = value; } } as unknown as ExtensionAPI);
    const result = await tool.execute("real-pi", { agent: scenario === "review" ? "reviewer" : "implementer", task: "synthetic" }, t.signal, undefined, {
      cwd: dir, model, modelRegistry: { getAvailable: () => [model] },
    });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.match(result.content[0].text, /synthetic answer$/);
    const { messages, usage } = result.details.results[0];
    assert.equal(summaries, scenario === "compact" ? 1 : 0);
    assert.equal(compacted, scenario === "compact", "the run must continue from the compaction summary");
    assert.equal(usage.turns, requests - summaries);
    if (scenario !== "compact") assert.equal(requests, scenario === "plain" ? 1 : 2);
    assert.ok(messages.every(message => message.role !== "system"));
    if (scenario === "review") {
      assert.deepEqual(bodies[0].tools?.map(tool => tool.function.name).sort(), ["find", "grep", "ls", "read"]);
      assert.equal(fs.existsSync(path.join(dir, "written-by-review")), false, "the reviewer must not be able to run commands");
      assert.match(JSON.stringify(bodies[0].messages), /-synthetic before.*\+synthetic after/);
    }
    if (scenario === "large") {
      const history = messages.filter(message => message.role === "toolResult");
      assert.equal(history.length, 25);
      assert.ok(Buffer.byteLength(JSON.stringify(history)) > 1024 * 1024, "the cumulative agent_end line must exceed 1 MiB");
    }
  });
}
