import test, { mock, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import extension from "../extensions/agent_workflow/index.js";
import { discoverBundledAgents } from "../extensions/agent_workflow/agents.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The invented PIDs below can belong to strangers, and a failed test can leave a
// run with live timers behind. These file-wide mocks are never restored, so the
// per-test mocks in setup() fall back to a refusal instead of the real functions.
const refusedKill = mock.method(process, "kill", () => { throw new Error("lifecycle tests must not signal real processes"); });
mock.method(childProcess, "spawn", () => { throw new Error("lifecycle tests must not launch real processes"); });
// The reviewer's changes come from Git; report a clean invented repository.
mock.method(childProcess, "spawnSync", (_command: string, args: string[]) =>
  ({ status: 0, stdout: Buffer.from(args.includes("rev-parse") ? "/synthetic\n" : "") }));
syncBuiltinESMExports();

function setup(t: TestContext) {
  // Model POSIX groups on every host; no test sends real OS signals.
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  const spawnOptions: childProcess.SpawnOptions[] = [];
  const spawnArgs: string[][] = [];
  const tasks: string[] = [];
  const children: Array<EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; pid: number; groupAlive: boolean; retainGroup: boolean; killed: boolean; signals: string[]; kill: (signal: string) => boolean }> = [];
  t.mock.method(childProcess, "spawn", (_command: string, args: string[], options: childProcess.SpawnOptions) => {
    spawnOptions.push(options);
    spawnArgs.push(args);
    tasks.push(fs.readFileSync(args.at(-1)!.slice(1), "utf8"));
    const child = Object.assign(new EventEmitter(), {
      pid: 10000 + children.length, groupAlive: true, retainGroup: false,
      stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, signals: [] as string[],
      kill(signal: string) { this.killed = true; this.signals.push(signal); return true; },
    });
    child.prependListener("close", () => { if (!child.retainGroup) child.groupAlive = false; });
    children.push(child);
    return child;
  });
  t.mock.method(process, "kill", (pid: number, signal: Parameters<typeof process.kill>[1] = "SIGTERM") => {
    const child = children.find((item) => item.pid === -pid);
    assert.ok(child, `must signal only an owned group: ${pid}`);
    if (!child.groupAlive) throw Object.assign(new Error("group gone"), { code: "ESRCH" });
    if (signal !== 0) child.signals.push(String(signal));
    if (signal === "SIGKILL") child.groupAlive = false;
    return true;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  type StubResult = { isError?: boolean; content: Array<{ type: string; text?: string }>; details: { results: Array<{ messages: unknown[]; stderr: string; warnings: string[]; stopReason?: string; errorMessage?: string; exitCode: number; agent: string; task: string; usage: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; contextTokens: number } }> } };
  type StubComponent = { render: (width: number) => string[] };
  type StubTool = {
    execute: (id: string, params: unknown, signal: AbortSignal | undefined, update: ((result: StubResult) => void) | undefined, ctx: unknown) => Promise<StubResult>;
    renderResult: (result: StubResult, options: { expanded: boolean; isPartial: boolean }, theme: unknown) => StubComponent;
  };
  let tool: StubTool;
  extension({ registerTool(definition: StubTool) { tool = definition; } } as unknown as ExtensionAPI);
  const execute = (signal?: AbortSignal, chain = false, task = "{previous}", parallel = false, update?: (result: StubResult) => void) => tool.execute("test", chain
    ? { chain: [{ agent: "implementer", task: "first" }, { agent: "reviewer", task }] }
    : parallel ? { tasks: Array.from({ length: 8 }, (_, i) => ({ agent: "implementer", task: `task-${i}` })) }
    : { agent: "implementer", task: "test" }, signal, update, {
      cwd: process.cwd(), modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5.4" }, { provider: "openai-codex", id: "gpt-6.2-sol" }] },
    } as never);
  const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const render = (result: StubResult, expanded: boolean) =>
    tool.renderResult(result, { expanded, isPartial: false }, plainTheme).render(200).map((line) => line.trimEnd()).join("\n");
  const executeChain = (chain: Array<{ agent: string; task: string }>, update?: (result: StubResult) => void) => tool.execute("test", { chain }, undefined, update, {
    cwd: process.cwd(), modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5.4" }, { provider: "openai-codex", id: "gpt-6.2-sol" }] },
  });
  const executeParams = (params: unknown, context: Record<string, unknown> = {}, update?: (result: StubResult) => void) => tool.execute("test", params, undefined, update, {
    cwd: process.cwd(), modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5.4" }, { provider: "openai-codex", id: "gpt-6.2-sol" }] }, ...context,
  });
  return { children, execute, executeChain, executeParams, render, tasks, spawnOptions, spawnArgs };
}

test("a run left behind by an ended test cannot signal or launch real processes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let left!: Pick<ReturnType<typeof setup>, "children"> & { run: Promise<unknown> };
  await t.test("ends mid-run", (inner) => {
    const { children, execute } = setup(inner);
    left = { children, run: execute() };
    children[0].stdout.emit("data", Buffer.from([0xff]));
    assert.deepEqual(children[0].signals, ["SIGTERM"]);
  });
  // Harmless even without the refusal; must hold before the escalation timer fires.
  assert.throws(() => process.kill(process.pid, 0), /must not signal real processes/);
  assert.throws(() => childProcess.spawn(process.execPath, ["--version"]), /must not launch real processes/);
  const before = refusedKill.mock.callCount();
  t.mock.timers.tick(5000);
  assert.deepEqual(refusedKill.mock.calls[before].arguments, [-left.children[0].pid, "SIGKILL"]);
  assert.deepEqual(left.children[0].signals, ["SIGTERM"]);
  left.children[0].emit("close", null, "SIGTERM");
  for (let check = 0; check < 11; check++) t.mock.timers.tick(100);
  await left.run;
});

test("abort escalates an unclosed child despite killed=true and waits for close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  const controller = new AbortController();
  const run = execute(controller.signal);
  const rejected = assert.rejects(run, /aborted/);
  let settled = false;
  void run.then(() => { settled = true; }, () => { settled = true; });
  controller.abort();
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  t.mock.timers.tick(4999);
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  t.mock.timers.tick(1);
  assert.deepEqual(children[0].signals, ["SIGTERM", "SIGKILL"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  children[0].emit("close", null, "SIGKILL");
  await rejected;
});

test("close clears escalation and detaches abort listener", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  const controller = new AbortController();
  const run = execute(controller.signal);
  children[0].emit("close", 0, null);
  await run;
  controller.abort();
  t.mock.timers.tick(5000);
  assert.deepEqual(children[0].signals, []);

  const second = new AbortController();
  const aborted = assert.rejects(execute(second.signal), /aborted/);
  second.abort();
  children[1].emit("close", null, "SIGTERM");
  await aborted;
  t.mock.timers.tick(5000);
  assert.deepEqual(children[1].signals, ["SIGTERM"]);
});

for (const [code, signal, failed] of [[null, "SIGKILL", true], [0, null, false], [2, null, true], [null, null, true]] as const) {
  test(`child close(${code}, ${signal}) fails closed and controls chain handoff`, async (t) => {
    const { children, execute } = setup(t);
    const run = execute(undefined, true);
    children[0].stdout.emit("data", JSON.stringify({ type: "message_end", message: {
      role: "assistant", content: [{ type: "text", text: "partial output" }], stopReason: "stop",
    } }) + "\n");
    children[0].emit("close", code, signal);
    await Promise.resolve();
    if (!failed) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      children[1].stdout.emit("data", messageLine("final answer"));
      children[1].emit("close", 0, null);
    }
    const result = await run;
    assert.equal(Boolean(result.isError), failed);
    assert.equal(children.length, failed ? 1 : 2);
    if (signal) assert.match(JSON.stringify(result), /SIGKILL/);
  });
}

test("spawn error settles failure and removes abort listener", async (t) => {
  const { children, execute } = setup(t);
  const controller = new AbortController();
  const run = execute(controller.signal);
  Object.assign(children[0], { pid: undefined });
  children[0].emit("error", new Error("spawn unavailable"));
  const result = await run;
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /spawn unavailable/);
  controller.abort();
  assert.deepEqual(children[0].signals, []);
});

test("running child error waits for close before settlement", async (t) => {
  const { children, execute } = setup(t);
  const run = execute();
  let settled = false;
  void run.then(() => { settled = true; });
  children[0].emit("error", new Error("kill unavailable"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  children[0].emit("close", 1, null);
  const result = await run;
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /kill unavailable/);
});

function messageLine(text: string) {
  return Buffer.from(JSON.stringify({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text }], stopReason: "stop",
  } }) + "\n");
}

test("chain cardinality is refused before prompt creation or launch", async (t) => {
  const { children, executeChain } = setup(t);
  const temporary = t.mock.method(fs, "mkdtempSync", fs.mkdtempSync);
  syncBuiltinESMExports();
  const run = executeChain(Array.from({ length: 33 }, () => ({ agent: "implementer", task: "tiny" })));
  // Settle the old implementation too, so a red run cleans its prompt files.
  children[0]?.emit("close", 1, null);
  const result = await run;
  assert.equal(children.length, 0);
  assert.equal(temporary.mock.callCount(), 0);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /32.*steps|steps.*32/);
});

for (const count of [9, 10000]) {
  test(`parallel cardinality ${count} is refused before discovery or input preparation`, async (t) => {
    const { children, executeParams } = setup(t);
    const directory = t.mock.method(fs, "opendirSync", fs.opendirSync);
    const temporary = t.mock.method(fs, "mkdtempSync", fs.mkdtempSync);
    syncBuiltinESMExports();
    const result = await executeParams({ tasks: Array.from({ length: count }, () => ({ agent: "unknown", task: "" })) });
    assert.equal(result.isError, true);
    assert.equal(directory.mock.callCount(), 0);
    assert.equal(temporary.mock.callCount(), 0);
    assert.equal(children.length, 0);
    assert.deepEqual(result.details.results, []);
    assert.equal(result.content[0].text, "Agent workflow exceeds the limit of 8 parallel tasks.");
  });
}

test("boundary-sized parallel batch executes all eight tasks in input order", async (t) => {
  const { children, execute } = setup(t);
  const run = execute(undefined, false, "", true);
  for (let i = 0; i < 8; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    children[i].stdout.emit("data", messageLine(`answer-${i}`));
    children[i].emit("close", 0, null);
  }
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details.results.map(item => item.task), Array.from({ length: 8 }, (_, i) => `task-${i}`));
});

test("boundary-sized chain executes all 32 steps in input order", async (t) => {
  const { children, tasks, executeChain } = setup(t);
  const run = executeChain(Array.from({ length: 32 }, (_, i) => ({ agent: "implementer", task: `step-${i}: {previous}` })));
  for (let i = 0; i < 32; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(tasks[i], `Task: step-${i}: ${i ? `answer-${i - 1}` : ""}`);
    children[i].stdout.emit("data", messageLine(`answer-${i}`));
    children[i].emit("close", 0, null);
  }
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.equal(result.details.results.length, 32);
  assert.equal(result.content[0].text, "answer-31");
});

for (const corruption of ["private-secret NOT JSON\n", '{"type":"private-secret"']) {
  test(`malformed JSON after a completed answer fails closed (newline=${corruption.endsWith("\n")})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, execute } = setup(t);
    const run = execute();
    children[0].retainGroup = true;
    children[0].stdout.emit("data", messageLine("clean answer"));
    children[0].stdout.emit("data", corruption);
    children[0].emit("close", 0, null);
    assert.deepEqual(children[0].signals, ["SIGTERM"]);
    t.mock.timers.tick(5000);
    const result = await run;
    assert.equal(result.isError, true);
    assert.deepEqual(children[0].signals, ["SIGTERM", "SIGKILL"]);
    assert.match(JSON.stringify(result), /invalid JSON/);
    assert.doesNotMatch(JSON.stringify(result), /private-secret/);
  });
}

test("blank lines and legitimate unconsumed JSON events still allow a clean answer", async (t) => {
  const { children, execute } = setup(t);
  const run = execute();
  children[0].stdout.emit("data", '\n  \r\n{"type":"message_update","partial":{}}\n{"type":"agent_end"}\n');
  children[0].stdout.emit("data", messageLine("clean answer"));
  children[0].emit("close", 0, null);
  assert.equal((await run).isError, undefined);
  assert.deepEqual(children[0].signals, []);
});

test("UTF-8 protocol survives every byte split and EOF without newline", async (t) => {
  const { children, execute } = setup(t);
  const text = "Grüße aus Köln 🦊";
  const bytes = messageLine(text);
  for (let split = 1; split < bytes.length; split++) {
    const run = execute();
    const child = children.at(-1)!;
    child.stdout.emit("data", bytes.subarray(0, split));
    child.stdout.emit("data", bytes.subarray(split));
    child.emit("close", 0, null);
    const result = await run;
    assert.equal(result.isError, undefined);
    assert.match(JSON.stringify(result.details.results[0].messages), /Grüße aus Köln 🦊/);
  }
  const run = execute();
  children.at(-1)!.stdout.emit("data", bytes.subarray(0, -1));
  children.at(-1)!.emit("close", 0, null);
  assert.match(JSON.stringify(await run), /Grüße aus Köln 🦊/);
});

for (const bytes of [Buffer.from([0xff]), Buffer.from([0xf0, 0x9f])]) {
  test(`invalid or incomplete UTF-8 fails closed: ${bytes.toString("hex")}`, async (t) => {
    const { children, execute } = setup(t);
    const run = execute();
    children[0].stdout.emit("data", bytes);
    children[0].emit("close", 0, null);
    assert.equal((await run).isError, true);
  });
}

for (const [fileNumber, partial] of [[1, false], [1, true], [2, false], [2, true]] as const) {
  test(`agent input file write failure cleans owned directory (file=${fileNumber}, partial=${partial})`, async (t) => {
    const { children, execute } = setup(t);
    const originalWrite = fs.writeFileSync;
    const originalMkdir = fs.mkdtempSync;
    let directory = "";
    let fault = false;
    let writes = 0;
    t.mock.method(fs, "mkdtempSync", (...args: Parameters<typeof fs.mkdtempSync>) => {
      directory = originalMkdir(...args) as string;
      return directory;
    });
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
      if (++writes !== fileNumber) return originalWrite(...args);
      fault = true;
      if (partial) originalWrite(args[0], "partial private prompt", args[2]);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(execute(), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "Unable to create agent input files.");
        assert.ok(error.cause instanceof Error);
        assert.equal((error.cause as Error & { code?: string }).code, "ENOSPC");
        return true;
      });
      assert.equal(fault, true);
      assert.equal(fs.existsSync(directory), false);
      assert.equal(children.length, 0);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("protocol overflow escalates, waits for reaping and cleans prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  const originalMkdir = fs.mkdtempSync;
  let directory = "";
  t.mock.method(fs, "mkdtempSync", (...args: Parameters<typeof fs.mkdtempSync>) => {
    directory = originalMkdir(...args) as string;
    return directory;
  });
  syncBuiltinESMExports();
  const run = execute();
  let settled = false;
  void run.then(() => { settled = true; });
  children[0].stdout.emit("data", Buffer.alloc(16 * 1024 * 1024 + 1, 65));
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  t.mock.timers.tick(5000);
  assert.deepEqual(children[0].signals, ["SIGTERM", "SIGKILL"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(fs.existsSync(directory), true);
  children[0].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /exceeds 16 MiB/);
  assert.equal(fs.existsSync(directory), false);
});

test("stderr tail and message detail retention have separate byte and count budgets", async (t) => {
  const { children, execute } = setup(t);
  const run = execute();
  const child = children[0];
  for (let i = 0; i < 300; i++) {
    child.stderr.emit("data", Buffer.alloc(10000, 65));
    child.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant",
      content: [{ type: "text", text: `message-${i}` }], stopReason: "stop",
      usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, totalTokens: 14,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } } } }) + "\n");
  }
  child.stderr.emit("data", Buffer.from("diagnostic tail"));
  child.emit("close", 0, null);
  const result = (await run).details.results[0];
  assert.equal(result.messages.length, 256);
  assert.deepEqual(result.usage, { turns: 300, input: 600, output: 900, cacheRead: 1200, cacheWrite: 1500, cost: 300, contextTokens: 14 });
  assert.ok(Buffer.byteLength(result.stderr) <= 64 * 1024);
  assert.ok(result.stderr.endsWith("diagnostic tail"));
  assert.equal(result.warnings.length, 2);

  const largeRun = execute();
  for (let i = 0; i < 10; i++) children[1].stdout.emit("data", messageLine(`${i}` + "a".repeat(600000)));
  children[1].emit("close", 0, null);
  const large = (await largeRun).details.results[0];
  assert.ok(Buffer.byteLength(JSON.stringify(large.messages)) <= 4 * 1024 * 1024);
  assert.ok(large.messages.length < 10);
  assert.match(JSON.stringify(large.messages.at(-1)), /9aaa/);
});


test("invalid UTF-8 terminates a running child and waits for close", async (t) => {
  const { children, execute } = setup(t);
  const run = execute();
  let settled = false;
  void run.then(() => { settled = true; });
  children[0].stdout.emit("data", Buffer.from([0xff]));
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  children[0].emit("close", null, "SIGTERM");
  assert.match(JSON.stringify(await run), /invalid UTF-8.*SIGTERM/);
});

test("oversized cumulative Pi agent_end event fails even after complete messages", async (t) => {
  const { children, execute } = setup(t);
  const run = execute();
  const child = children[0];
  child.stdout.emit("data", Buffer.concat([messageLine("completed"), Buffer.from('{"type":"agent_end","messages":[')]));
  child.stdout.emit("data", Buffer.alloc(15 * 1024 * 1024, 65));
  const admitted = [...child.signals];
  child.stdout.emit("data", Buffer.alloc(1024 * 1024, 65));
  const refused = [...child.signals];
  child.emit("close", 0, null);
  const result = await run;
  assert.deepEqual(admitted, []);
  assert.deepEqual(refused, ["SIGTERM"]);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /exceeds 16 MiB/);
  assert.match(JSON.stringify(result.details.results[0].messages), /completed/);
});

test("a multi-megabyte cumulative agent_end event keeps the completed answer and the chain handoff", async (t) => {
  const { children, tasks, execute } = setup(t);
  const run = execute(undefined, true);
  children[0].stdout.emit("data", messageLine("completed"));
  children[0].stdout.emit("data", JSON.stringify({ type: "agent_end", messages: ["x".repeat(3 * 1024 * 1024)] }) + "\n");
  children[0].emit("close", 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(children[0].signals, []);
  assert.equal(tasks[1], "Task: completed");
  children[1].stdout.emit("data", messageLine("reviewed"));
  children[1].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.equal(result.content[0].text, "reviewed");
});

test("an answer too large to retain fails explicitly instead of handing off empty text", async (t) => {
  const { children, execute } = setup(t);
  const run = execute(undefined, true);
  children[0].stdout.emit("data", messageLine("earlier"));
  children[0].stdout.emit("data", JSON.stringify({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text: "short answer" }], stopReason: "stop",
    providerExtra: "x".repeat(5 * 1024 * 1024),
  } }) + "\n");
  children[0].emit("close", 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const launched = children.length;
  children[1]?.emit("close", 1, null);
  const result = await run;
  assert.equal(launched, 1);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text!, /answer exceeds the 4 MiB message limit/);
});

test("a chain answer just below the message limit survives detail eviction", async (t) => {
  const { children, execute } = setup(t);
  const run = execute(undefined, true);
  children[0].stdout.emit("data", messageLine("first"));
  children[0].emit("close", 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const message = { role: "assistant", content: [{ type: "text", text: "short answer" }], stopReason: "stop", providerExtra: "" };
  message.providerExtra = "x".repeat(4 * 1024 * 1024 - 128 - Buffer.byteLength(JSON.stringify(message)));
  children[1].stdout.emit("data", JSON.stringify({ type: "message_end", message }) + "\n");
  children[1].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text!, /short answer$/);
});

test("system messages are skipped without retention while other events stay validated", async (t) => {
  const { children, execute } = setup(t);
  const system = (content: unknown) => JSON.stringify({ type: "message_end", message: {
    role: "system", content, sections: { base: "private system prompt" }, toolsAdded: [{ name: "read" }],
  } }) + "\n";
  const run = execute();
  children[0].stdout.emit("data", system("private system prompt"));
  children[0].stdout.emit("data", messageLine("answer"));
  children[0].stdout.emit("data", system([{ type: "text", text: "private system prompt" }]));
  children[0].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.equal(result.content[0].text, "answer");
  assert.equal(result.details.results[0].messages.length, 1);
  assert.equal(result.details.results[0].usage.turns, 1);
  assert.doesNotMatch(JSON.stringify(result), /private system prompt/);

  const only = execute();
  children[1].stdout.emit("data", system("private system prompt"));
  children[1].emit("close", 0, null);
  assert.match((await only).details.results[0].errorMessage!, /without a completed assistant answer/);

  const contradictory = execute();
  children[2].stdout.emit("data", system("private system prompt").replace("message_end", "tool_result_end"));
  children[2].emit("close", 0, null);
  assert.match((await contradictory).details.results[0].errorMessage!, /malformed message/);
});

for (const recovered of [true, false]) {
  test(`provider error ${recovered ? "followed by a completed answer succeeds" : "after an answer still fails"}`, async (t) => {
    const { children, execute } = setup(t);
    const run = execute();
    const failure = JSON.stringify({ type: "message_end", message: {
      role: "assistant", content: [], stopReason: "error", errorMessage: "503 overloaded",
    } }) + "\n";
    const lines = [failure, messageLine("answer")];
    for (const line of recovered ? lines : lines.reverse()) children[0].stdout.emit("data", line);
    children[0].emit("close", 0, null);
    const result = await run;
    assert.equal(Boolean(result.isError), !recovered);
    assert.equal(result.details.results[0].errorMessage, recovered ? undefined : "503 overloaded");
    assert.match(result.content[0].text!, recovered ? /^answer$/ : /503 overloaded/);
  });
}

for (const [label, cwd] of [["missing", "/nonexistent/synthetic"], ["home shorthand", "~/projects"], ["regular file", process.execPath]] as const) {
  test(`${label} working directory is named before prompts or children exist`, async (t) => {
    const { children, executeParams } = setup(t);
    const temporary = t.mock.method(fs, "mkdtempSync", fs.mkdtempSync);
    syncBuiltinESMExports();
    const run = executeParams({ agent: "implementer", task: "synthetic", cwd });
    // Settle an unexpected launch so a regression fails without hanging.
    children[0]?.emit("close", 1, null);
    const result = await run;
    assert.equal(children.length, 0);
    assert.equal(temporary.mock.callCount(), 0);
    assert.equal(result.isError, true);
    assert.ok(result.content[0].text!.includes(`Working directory is not an accessible directory: ${path.resolve(cwd)}`));
    assert.equal(result.content[0].text!.includes('"~" is not expanded'), cwd.startsWith("~"));
  });
}

function sessionDirectories(t: TestContext) {
  // The session directory differs from the directory in which Pi was started.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workflow-session-cwd-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = path.join(root, "session");
  const other = path.join(root, "other");
  for (const dir of [session, other]) fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  return { session, other };
}

test("relative working directories resolve against the session directory", async (t) => {
  const { children, executeParams, spawnOptions } = setup(t);
  const { session, other } = sessionDirectories(t);
  for (const [cwd, expected] of [
    [undefined, session], ["", session], [".", session], ["sub", path.join(session, "sub")], ["../other", other], [other, other],
  ]) {
    const run = executeParams({ agent: "implementer", task: "synthetic", cwd }, { cwd: session });
    const child = children.at(-1);
    child?.stdout.emit("data", messageLine("answer"));
    child?.emit("close", 0, null);
    assert.equal((await run).isError, undefined);
    assert.equal(spawnOptions.at(-1)!.cwd, expected, `cwd ${cwd}`);
  }
  const missing = executeParams({ agent: "implementer", task: "synthetic", cwd: "absent" }, { cwd: session });
  assert.ok((await missing).content[0].text!.includes(path.join(session, "absent")));
});

test("a top-level working directory must be valid Unicode in every mode", async (t) => {
  const { children, executeParams } = setup(t);
  const item = { agent: "implementer", task: "synthetic" };
  for (const params of [item, { chain: [item] }, { tasks: [item] }]) {
    const result = await executeParams({ ...params, cwd: "synthetic \uD800" });
    assert.equal(result.content[0].text, "Agent workflow input must be valid Unicode text.");
  }
  assert.equal(children.length, 0);
});

for (const mode of ["chain", "tasks"] as const) {
  test(`a top-level working directory applies to every ${mode} item that does not leave it`, async (t) => {
    const { children, executeParams, spawnOptions } = setup(t);
    const { session, other } = sessionDirectories(t);
    const run = executeParams({ cwd: "../other", [mode]: [undefined, "sub", session].map((cwd) => ({ agent: "implementer", task: "synthetic", cwd })) }, { cwd: session });
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      children[i].stdout.emit("data", messageLine("answer"));
      children[i].emit("close", 0, null);
    }
    assert.equal((await run).isError, undefined);
    assert.deepEqual(spawnOptions.map((options) => options.cwd), [other, path.join(other, "sub"), session]);
  });

  test(`an unusable top-level working directory fails every ${mode} item before launch`, async (t) => {
    const { children, executeParams } = setup(t);
    const run = executeParams({ cwd: "~/absent", [mode]: [{ agent: "implementer", task: "synthetic" }] });
    children[0]?.emit("close", 1, null);
    const result = await run;
    assert.equal(children.length, 0);
    assert.equal(result.isError, true);
    assert.match(result.details.results[0].errorMessage!, /not an accessible directory: .*\/~\/absent \("~" is not expanded/);
  });
}

for (const mode of ["single", "chain", "tasks"] as const) {
  test(`a model that only an extension registers fails with the reason in ${mode} mode`, async (t) => {
    const { children, executeParams, render } = setup(t);
    const model = { provider: "company", id: "model-1" };
    // The long task adds a truncation warning that must not displace the reason.
    const item = { agent: "implementer", task: "x".repeat(20000) };
    const run = executeParams(mode === "single" ? item : { [mode]: [item] }, { model, modelRegistry: { getAvailable: () => [model] } });
    children[0].stderr.emit("data", 'Error: Model "company/model-1" not found. Use --list-models to see available models.\n');
    children[0].emit("close", 1, null);
    const result = await run;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text!, /do not load Pi extensions, so they cannot use company\/model-1/);
    assert.doesNotMatch(result.content[0].text!, /falling back/);
    for (const expanded of [false, true]) {
      assert.equal(render(result, expanded).split("Agents do not load Pi extensions").length, 2, `expanded=${expanded}`);
    }
    assert.match(result.details.results[0].errorMessage!, /openai-codex\/gpt-6\.2-sol is unavailable, too.*models\.json/);
  });
}

test("a directory without search permission is named before prompts or children exist", { skip: process.getuid?.() === 0 }, async (t) => {
  const { children, executeParams } = setup(t);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-locked-cwd-"));
  t.after(() => fs.rmdirSync(cwd));
  fs.chmodSync(cwd, 0o600);
  const run = executeParams({ agent: "implementer", task: "synthetic", cwd });
  children[0]?.emit("close", 1, null);
  assert.ok((await run).content[0].text!.includes(`Working directory is not an accessible directory: ${cwd}`));
  assert.equal(children.length, 0);
});

test("a parallel task with a missing working directory fails alone and long paths stay bounded", async (t) => {
  const { children, executeParams } = setup(t);
  const run = executeParams({ tasks: [
    { agent: "implementer", task: "bad", cwd: "/nonexistent/" + "x".repeat(5000) },
    { agent: "implementer", task: "good" },
  ] });
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (const child of children) {
    child.stdout.emit("data", messageLine("answer"));
    child.emit("close", 0, null);
  }
  assert.equal(children.length, 1);
  const [bad, good] = (await run).details.results;
  assert.match(bad.errorMessage!, /Working directory is not an accessible directory/);
  assert.ok(bad.errorMessage!.length < 700);
  assert.equal(good.exitCode, 0);
  assert.equal(good.errorMessage, undefined);
});

test("stderr preserves split Unicode, trims leading fragments and bounds malformed bytes", async (t) => {
  const { children, execute } = setup(t);
  const bytes = Buffer.from("Grüße 🦊");
  for (let split = 1; split < bytes.length; split++) {
    const run = execute();
    const child = children.at(-1)!;
    child.stderr.emit("data", bytes.subarray(0, split));
    child.stderr.emit("data", bytes.subarray(split));
    child.emit("close", 0, null);
    assert.equal((await run).details.results[0].stderr, "Grüße 🦊");
  }
  for (const input of [Buffer.from("🦊" + "a".repeat(65535)), Buffer.alloc(65536, 255)]) {
    const run = execute();
    const child = children.at(-1)!;
    child.stderr.emit("data", input);
    child.emit("close", 0, null);
    const result = (await run).details.results[0];
    assert.ok(Buffer.byteLength(result.stderr) <= 65536);
    assert.equal(result.warnings.length, 1);
    if (input[0] === 255) {
      assert.equal(result.stderr, "�".repeat(Math.floor(65536 / 3)));
    } else {
      assert.equal(result.stderr, "a".repeat(65535));
    }
  }
});


test("prompt write and cleanup failures preserve both causes without spawning", async (t) => {
  const { children, execute } = setup(t);
  const originalMkdir = fs.mkdtempSync;
  const originalRemove = fs.rmSync;
  let directory = "";
  const writeError = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  const cleanupError = Object.assign(new Error("permission denied"), { code: "EACCES" });
  t.mock.method(fs, "mkdtempSync", (...args: Parameters<typeof fs.mkdtempSync>) => {
    directory = originalMkdir(...args) as string;
    return directory;
  });
  t.mock.method(fs, "writeFileSync", () => { throw writeError; });
  t.mock.method(fs, "rmSync", () => { throw cleanupError; });
  syncBuiltinESMExports();
  try {
    await assert.rejects(execute(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /or remove their temporary directory/);
      assert.ok(error.cause instanceof AggregateError);
      assert.deepEqual(error.cause.errors, [writeError, cleanupError]);
      return true;
    });
    assert.equal(children.length, 0);
  } finally {
    originalRemove(directory, { recursive: true, force: true });
  }
});

for (const oversized of [false, true]) {
  test(`chain inserts literal previous output with repeated placeholders (oversized=${oversized})`, async (t) => {
    const { children, execute, tasks } = setup(t);
    const literal = "$& $` $' $$ {previous}";
    const previous = literal + (oversized ? "x".repeat(13000) : "");
    const run = execute(undefined, true, "prefix {previous} middle {previous} suffix");
    children[0].stdout.emit("data", JSON.stringify({ type: "message_end", message: {
      role: "assistant", content: [{ type: "text", text: previous }], stopReason: "stop",
    } }) + "\n");
    children[0].emit("close", 0, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    children[1].stdout.emit("data", messageLine("final answer"));
    children[1].emit("close", 0, null);
    const result = await run;
    assert.equal(Boolean(result.isError), false);
    const notice = `[Previous agent workflow output truncated from ${previous.length} to 6000 characters.]\n\n`;
    const handedOff = oversized ? notice + previous.slice(0, 6000 - notice.length) : previous;
    assert.equal(tasks[1], `Task: prefix ${handedOff} middle ${handedOff} suffix`);
  });
}

for (const withNotice of [true, false]) {
  test(`chain handoff clips at a Unicode scalar boundary (notice=${withNotice})`, async (t) => {
    const { children, execute, tasks } = setup(t);
    const placeholders = withNotice ? 2 : 200;
    const limit = 12000 / placeholders;
    const notice = withNotice
      ? `[Previous agent workflow output truncated from 13000 to ${limit} characters.]\n\n`
      : "";
    const prefix = "x".repeat(limit - notice.length - 1);
    const previous = (prefix + "😀").padEnd(13000, "y");
    const run = execute(undefined, true, "{previous}".repeat(placeholders));
    children[0].stdout.emit("data", messageLine(previous));
    children[0].emit("close", 0, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    children[1].stdout.emit("data", messageLine("final answer"));
    children[1].emit("close", 0, null);
    const result = await run;
    assert.equal(result.isError, undefined);
    assert.ok(!/\uFFFD|[\uD800-\uDFFF]/u.test(tasks[1]), "staged prompt must retain valid Unicode");
    assert.equal(tasks[1], "Task: " + (notice + prefix).repeat(placeholders));
    const last = result.details.results[1] as typeof result.details.results[1] & { handoff: unknown };
    assert.deepEqual(last.handoff, {
      sourceChars: previous.length, insertedChars: (limit - 1) * placeholders, truncated: true,
    });
  });
}

test("aborting a chain stops before the next subprocess", async (t) => {
  const { children, execute } = setup(t);
  const controller = new AbortController();
  const rejected = assert.rejects(execute(controller.signal, true), /aborted/);
  controller.abort();
  children[0].emit("close", null, "SIGTERM");
  await rejected;
  assert.equal(children.length, 1);
});

for (const preAborted of [false, true]) {
  test(`parallel cancellation skips queued prompts and returns every result (preAborted=${preAborted})`, async (t) => {
    const { children, execute } = setup(t);
    const mkdir = t.mock.method(fs, "mkdtempSync");
    syncBuiltinESMExports();
    const controller = new AbortController();
    if (preAborted) controller.abort();
    const run = execute(controller.signal, false, "", true);
    // Attach a rejection handler before settling children on the unfixed implementation.
    void run.catch(() => {});
    assert.equal(children.length, preAborted ? 0 : 4);
    if (!preAborted) {
      controller.abort();
      for (const child of children.slice()) child.emit("close", null, "SIGTERM");
    }
    const result = await run;
    assert.equal(children.length, preAborted ? 0 : 4);
    assert.equal(mkdir.mock.callCount(), preAborted ? 0 : 4);
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /Parallel: 0\/8 succeeded/);
    assert.equal(result.details.results.length, 8);
    for (const [i, item] of result.details.results.entries()) {
      assert.equal(item.task, `task-${i}`);
      assert.equal(item.stopReason, "aborted");
      assert.notEqual(item.exitCode, 0);
    }
  });
}

test("pre-aborted single run creates no prompt or child", async (t) => {
  const { children, execute } = setup(t);
  const mkdir = t.mock.method(fs, "mkdtempSync");
  syncBuiltinESMExports();
  const controller = new AbortController();
  controller.abort();
  const run = execute(controller.signal);
  void run.catch(() => {});
  assert.equal(children.length, 0);
  await assert.rejects(run, /aborted/);
  assert.equal(mkdir.mock.callCount(), 0);
});

test("parallel cancellation preserves completed results in order", async (t) => {
  const { children, execute } = setup(t);
  const controller = new AbortController();
  const run = execute(controller.signal, false, "", true);
  children[0].stdout.emit("data", messageLine("completed"));
  children[0].emit("close", 0, null);
  controller.abort();
  for (const child of children.slice(1)) child.emit("close", null, "SIGTERM");
  const result = await run;
  assert.equal(children.length, 4);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /Parallel: 1\/8 succeeded/);
  assert.match(JSON.stringify(result.content), /Agent workflow was aborted\. Agent subprocess terminated by SIGTERM/);
  assert.equal(result.details.results[0].exitCode, 0);
  assert.deepEqual(result.details.results.slice(1).map((item) => item.stopReason), Array(7).fill("aborted"));
  assert.deepEqual(result.details.results.map((item) => item.task), Array.from({ length: 8 }, (_, i) => `task-${i}`));
});

test("parallel protocol failure in one agent keeps order, per-agent errors and rendered mixed outcome", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute, render, tasks } = setup(t);
  const run = execute(undefined, false, "", true);
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(children.length, 4);
  // Agent 1 emits a malformed message: it is terminated while the others keep running.
  children[1].stdout.emit("data", Buffer.from(JSON.stringify({ type: "message_end", message: { role: "assistant", content: null } }) + "\n"));
  assert.deepEqual(children[1].signals, ["SIGTERM"]);
  for (const index of [0, 2, 3]) assert.deepEqual(children[index].signals, []);
  // Finish out of order; the failed child is reaped last among the first batch.
  for (const index of [3, 0, 2]) {
    children[index].stdout.emit("data", messageLine(`output-${index}`));
    children[index].emit("close", 0, null);
  }
  children[1].emit("close", null, "SIGTERM");
  await settle();
  assert.equal(children.length, 8);
  for (const index of [7, 5, 4, 6]) {
    children[index].stdout.emit("data", messageLine(`output-${index}`));
    children[index].emit("close", 0, null);
  }
  const result = await run;
  assert.deepEqual(tasks.map((task) => task.replace(/^Task: /, "")), Array.from({ length: 8 }, (_, i) => `task-${i}`));
  assert.deepEqual(result.details.results.map((item) => item.task), Array.from({ length: 8 }, (_, i) => `task-${i}`));
  assert.deepEqual(result.details.results.map((item) => item.exitCode), [0, 1, 0, 0, 0, 0, 0, 0]);
  const failed = result.details.results[1];
  assert.equal(failed.messages.length, 0);
  assert.equal(failed.errorMessage, "Agent protocol contains a malformed message. Agent subprocess terminated by SIGTERM. Output may be incomplete.");
  for (const [i, item] of result.details.results.entries()) {
    if (i !== 1) assert.equal(item.errorMessage, undefined);
  }
  const text = result.content[0].text ?? "";
  assert.match(text, /^Parallel: 7\/8 succeeded/);
  const summaries = text.split("\n\n").slice(1);
  assert.equal(summaries.length, 8);
  assert.equal(summaries[1], `[implementer] failed: ${failed.errorMessage?.slice(0, 100)}...`);
  for (const [i, summary] of summaries.entries()) {
    if (i !== 1) assert.equal(summary, `[implementer] completed: output-${i}`);
  }

  const collapsed = render(result, false);
  assert.match(collapsed, /^◐ parallel 7\/8 tasks/);
  const collapsedIcons = [...collapsed.matchAll(/─── implementer ([✓✗])/g)].map((match) => match[1]);
  assert.deepEqual(collapsedIcons, ["✓", "✗", "✓", "✓", "✓", "✓", "✓", "✓"]);
  const collapsedOutputs = [...collapsed.matchAll(/output-\d|\(no output\)/g)].map((match) => match[0]);
  assert.deepEqual(collapsedOutputs, ["output-0", "(no output)", ...Array.from({ length: 6 }, (_, i) => `output-${i + 2}`)]);

  const expanded = render(result, true);
  assert.match(expanded, /^◐ parallel 7\/8 tasks/);
  const expandedTasks = [...expanded.matchAll(/─── implementer ([✓✗])\nTask: (task-\d)/g)].map((match) => `${match[2]}:${match[1]}`);
  assert.deepEqual(expandedTasks, Array.from({ length: 8 }, (_, i) => `task-${i}:${i === 1 ? "✗" : "✓"}`));
  assert.doesNotMatch(expanded, /output-1\b/);
});

test("pre-aborted chain creates no prompt or child", async (t) => {
  const { children, execute } = setup(t);
  const mkdir = t.mock.method(fs, "mkdtempSync");
  syncBuiltinESMExports();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(execute(controller.signal, true), /aborted/);
  assert.equal(children.length, 0);
  assert.equal(mkdir.mock.callCount(), 0);
});

const validUsage = {
  input: 2, output: 3, cacheRead: 4, cacheWrite: 5, totalTokens: 14,
  cost: { input: 0, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.1 },
};

for (const field of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
  for (const value of [0.5, Number.MAX_SAFE_INTEGER + 1, Number.MAX_VALUE]) {
    test(`token count ${field}=${value} fails before retention with cleanup`, async (t) => {
      const { children, execute, spawnArgs } = setup(t);
      const run = execute(undefined, true);
      const child = children[0];
      const taskPath = spawnArgs[0].at(-1)!.slice(1);
      child.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant",
        content: [{ type: "text", text: "invalid count answer" }], stopReason: "stop",
        usage: { ...validUsage, [field]: value } } }) + "\n");
      const signals = [...child.signals];
      assert.equal(fs.existsSync(taskPath), true);
      child.emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (children[1]) { children[1].stdout.emit("data", messageLine("unexpected")); children[1].emit("close", 0, null); }
      const result = await run;
      assert.equal(result.isError, true);
      assert.equal(children.length, 1);
      assert.deepEqual(signals, ["SIGTERM"]);
      assert.equal(fs.existsSync(path.dirname(taskPath)), false);
      assert.deepEqual(result.details.results[0].messages, []);
      assert.equal(result.details.results[0].usage.turns, 0);
      assert.match(result.details.results[0].errorMessage!, /malformed message/);
    });
  }
}

test("safe integer token boundaries, fractional costs and provider metadata remain accepted", async (t) => {
  const { children, execute } = setup(t);
  const run = execute();
  const usage = { input: Number.MAX_SAFE_INTEGER, output: 0, cacheRead: Number.MAX_SAFE_INTEGER,
    cacheWrite: 0, totalTokens: Number.MAX_SAFE_INTEGER, cost: validUsage.cost, providerExtra: { value: 0.25 } };
  const message = { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", usage };
  children[0].stdout.emit("data", JSON.stringify({ type: "message_end", message }) + "\n");
  children[0].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details.results[0].messages, [message]);
  assert.deepEqual(result.details.results[0].usage, { input: usage.input, output: 0, cacheRead: usage.cacheRead,
    cacheWrite: 0, contextTokens: usage.totalTokens, cost: 0.1, turns: 1 });
});

for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
  for (const extra of [1, 2]) {
    test(`exact token accumulation ${field} rejects boundary plus ${extra}`, async (t) => {
      const { children, execute, spawnArgs } = setup(t);
      const run = execute(undefined, true);
      const child = children[0];
      const taskPath = spawnArgs[0].at(-1)!.slice(1);
      for (const count of [Number.MAX_SAFE_INTEGER - 1, 1, extra]) {
        const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: validUsage.cost, [field]: count };
        child.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant",
          content: [{ type: "text", text: "answer" }], stopReason: "stop", usage } }) + "\n");
      }
      const signals = [...child.signals];
      assert.equal(fs.existsSync(taskPath), true);
      child.emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (children[1]) { children[1].stdout.emit("data", messageLine("unexpected")); children[1].emit("close", 0, null); }
      const result = await run;
      assert.equal(result.isError, true);
      assert.equal(children.length, 1);
      assert.deepEqual(signals, ["SIGTERM"]);
      assert.equal(fs.existsSync(path.dirname(taskPath)), false);
      const item = result.details.results[0];
      assert.equal(item.usage[field], Number.MAX_SAFE_INTEGER);
      assert.equal(item.usage.turns, 2);
      assert.equal(item.messages.length, 2, "reject overflowing message before retention");
      assert.match(item.errorMessage!, /usage.*overflow/i);
    });
  }
}

const invalidMessages: unknown[] = [
  null, {}, { role: "alien", content: [] }, { role: "assistant", content: [], model: {} },
  ...[null, {}, "text", [null], [{ type: "text", text: null }],
    [{ type: "toolCall", id: "id", name: "bash", arguments: null }],
    [{ type: "toolCall", id: "id", name: 1, arguments: {} }],
    [{ type: "thinking", thinking: 1 }], [{ type: "unknown" }],
  ].map((content) => ({ role: "assistant", content })),
  ...[null, [], { ...validUsage, input: "2" }, { ...validUsage, output: -1 },
    { ...validUsage, totalTokens: Number.POSITIVE_INFINITY }, { ...validUsage, cost: null },
    { ...validUsage, cost: { ...validUsage.cost, total: "0.1" } },
  ].map((usage) => ({ role: "assistant", content: [], usage })),
  { role: "assistant", content: [], stopReason: {} },
  { role: "assistant", content: [], errorMessage: {} },
  { role: "user", content: null },
  ...["user", "toolResult"].flatMap((role) => [
    { role, content: [{ type: "thinking", thinking: "reason" }] },
    { role, content: [{ type: "toolCall", id: "id", name: "bash", arguments: {} }] },
  ]),
  { role: "assistant", content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
  { role: "toolResult", content: [{ type: "image", data: null, mimeType: "image/png" }] },
];
for (const type of ["message_end", "tool_result_end"]) {
  for (const [index, message] of invalidMessages.entries()) {
    test(`malformed ${type} message ${index} fails before retention and waits for close`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { children, execute } = setup(t);
      const run = execute(undefined, true);
      let settled = false;
      void run.then(() => { settled = true; });
      const child = children[0];
      try {
        assert.doesNotThrow(() => child.stdout.emit("data", JSON.stringify({ type, message }) + "\n" + messageLine("ignored").toString()));
        assert.deepEqual(child.signals, ["SIGTERM"]);
        // Later events in the same stream must not be retained after rejection.
        child.stdout.emit("data", messageLine("ignored"));
        t.mock.timers.tick(5000);
        assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(settled, false);
      } finally {
        child.emit("close", 0, null);
      }
      const result = await run;
      assert.equal(result.isError, true);
      assert.deepEqual(result.details.results[0].messages, []);
      assert.equal(result.details.results[0].usage.turns, 0);
      assert.match(JSON.stringify(result.content), /malformed message/);
      assert.equal(children.length, 1);
    });
  }
}

for (const role of ["assistant", "user"]) {
  for (const eof of [false, true]) {
    test(`tool_result_end rejects ${role} after a completed answer (EOF=${eof})`, async (t) => {
      const { children, execute, spawnArgs } = setup(t);
      const run = execute(undefined, true);
      const child = children[0];
      const taskPath = spawnArgs[0].at(-1)!.slice(1);
      child.stdout.emit("data", messageLine("clean answer"));
      const message = { role, content: [{ type: "text", text: "unaccounted answer" }],
        stopReason: "error", errorMessage: "unaccounted error", usage: validUsage };
      child.stdout.emit("data", JSON.stringify({ type: "tool_result_end", message }) + (eof ? "" : "\n"));
      assert.equal(fs.existsSync(taskPath), true, "input stays until child close");
      const signals = [...child.signals];
      child.emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Complete an unexpected next step so a regression fails without hanging.
      if (children[1]) { children[1].stdout.emit("data", messageLine("unexpected")); children[1].emit("close", 0, null); }
      const result = await run;
      assert.equal(result.isError, true);
      assert.equal(children.length, 1, "contradictory envelope must stop handoff");
      assert.deepEqual(signals, eof ? [] : ["SIGTERM"]);
      assert.equal(fs.existsSync(path.dirname(taskPath)), false);
      assert.equal(result.details.results[0].usage.turns, 1);
      assert.match(result.details.results[0].errorMessage!, /malformed message/);
      assert.doesNotMatch(JSON.stringify(result), /unaccounted/);
    });
  }
}

test("valid message variants and unknown events remain supported", async (t) => {
  const { children, execute } = setup(t);
  const messages = [
    { role: "user", content: "task" },
    { role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "reason" },
      { type: "toolCall", id: "id", name: "bash", arguments: { command: "pwd" } },
      { type: "text", text: "answer" }], usage: validUsage, stopReason: "stop" },
    { role: "toolResult", content: [{ type: "text", text: "done" }], toolCallId: "id", toolName: "bash", isError: false },
  ];
  const run = execute();
  for (const message of messages) {
    const type = message.role === "toolResult" ? "tool_result_end" : "message_end";
    children[0].stdout.emit("data", JSON.stringify({ type, message }) + "\n");
  }
  // The SDK also delivers tool results through message_end.
  children[0].stdout.emit("data", JSON.stringify({ type: "message_end", message: messages.at(-1) }) + "\n");
  children[0].stdout.emit("data", '{"type":"future_event","message":null}\n');
  children[0].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details.results[0].messages, [...messages, messages.at(-1)]);
  assert.deepEqual(result.details.results[0].usage, { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, cost: 0.1, contextTokens: 14, turns: 1 });
});

for (const oversized of [false, true]) {
  test(`all final text blocks reach output and capped chain handoff (oversized=${oversized})`, async (t) => {
    const { children, execute, tasks } = setup(t);
    const text = "first\nsecond" + (oversized ? "x".repeat(13000) : "");
    const content = [{ type: "text", text: "first" }, { type: "thinking", thinking: "hidden" },
      { type: "toolCall", id: "id", name: "read", arguments: {} },
      { type: "text", text: text.slice(6) }];
    const run = execute(undefined, true);
    children[0].stdout.emit("data", messageLine("older answer"));
    children[0].stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", content, stopReason: "stop" } }) + "\n");
    children[0].emit("close", 0, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    children[1].stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", content, stopReason: "stop" } }) + "\n");
    children[1].emit("close", 0, null);
    const result = await run;
    assert.deepEqual(result.content, [{ type: "text", text: text }]);
    const notice = `[Previous agent workflow output truncated from ${text.length} to 12000 characters.]\n\n`;
    const capped = oversized ? notice + text.slice(0, 12000 - notice.length) : text;
    assert.equal(tasks[1], `Task: ${capped}`);
  });
}

for (const type of ["message_end", "tool_result_end"]) {
  test(`malformed ${type} at EOF fails without retaining output`, async (t) => {
    const { children, execute } = setup(t);
    const run = execute();
    children[0].stdout.emit("data", JSON.stringify({ type, message: { role: "assistant", content: null } }));
    children[0].emit("close", 0, null);
    const result = await run;
    assert.equal(result.isError, true);
    assert.deepEqual(result.details.results[0].messages, []);
    assert.match(JSON.stringify(result.content), /malformed message/);
    // EOF arrives on close, so there is no running child left to terminate.
    assert.deepEqual(children[0].signals, []);
  });
}

for (const terminal of ["empty", "tools", "length", "toolUse", "missing", "blank", "later-incomplete", "thinking", "stop"]) {
  test(`terminal completion required before chain handoff: ${terminal}`, async (t) => {
    const { children, execute, render } = setup(t);
    const run = execute(undefined, true);
    if (terminal === "later-incomplete" || terminal === "thinking") children[0].stdout.emit("data", messageLine("earlier answer"));
    if (terminal === "tools") {
      children[0].stdout.emit("data", JSON.stringify({ type: "tool_result_end", message: { role: "toolResult", content: [{ type: "text", text: "tool output" }] } }) + "\n");
    } else if (terminal !== "empty") {
      children[0].stdout.emit("data", JSON.stringify({ type: "message_end", message: {
        role: "assistant", content: terminal === "thinking" ? [{ type: "thinking", thinking: "still reasoning" }] : [{ type: "text", text: terminal === "blank" ? "  " : "answer" }],
        stopReason: terminal === "missing" || terminal === "later-incomplete" ? undefined : terminal === "blank" || terminal === "thinking" ? "stop" : terminal,
      } }) + "\n");
    }
    children[0].emit("close", 0, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (children[1]) {
      children[1].stdout.emit("data", messageLine("final answer"));
      children[1].emit("close", 0, null);
    }
    const result = await run;
    assert.equal(Boolean(result.isError), terminal !== "stop");
    assert.equal(children.length, terminal === "stop" ? 2 : 1);
    if (terminal !== "stop") assert.match(result.content[0].text!, /completed assistant answer.*retry/i);
    if (terminal === "thinking") {
      for (const expanded of [false, true]) assert.match(render(result, expanded), /earlier answer/);
    }
  });
}

for (const closeBeforeEscalation of [false, true]) {
  test(`abort owns descendant group even after parent exit (close=${closeBeforeEscalation})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, execute, spawnOptions } = setup(t);
    const controller = new AbortController();
    const run = execute(controller.signal);
    const rejected = assert.rejects(run, /aborted/);
    let settled = false;
    void run.catch(() => { settled = true; });
    const unrelated = execute();
    assert.equal(spawnOptions[0].detached, true);
    children[0].retainGroup = true; // A grandchild outlives the direct child.
    controller.abort();
    children[0].emit("exit", null, "SIGTERM");
    if (closeBeforeEscalation) children[0].emit("close", null, "SIGTERM");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.deepEqual(children[0].signals, ["SIGTERM"]);
    t.mock.timers.tick(5000);
    assert.deepEqual(children[0].signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(children[0].groupAlive, false);
    assert.deepEqual(children[1].signals, []);
    if (!closeBeforeEscalation) children[0].emit("close", null, "SIGTERM");
    await rejected;
    children[1].stdout.emit("data", messageLine("unrelated answer"));
    children[1].emit("close", 0, null);
    assert.equal((await unrelated).isError, undefined);
  });
}

test("unsupported process-group platform fails before prompt creation", async (t) => {
  const { children, execute } = setup(t);
  Object.defineProperty(process, "platform", { value: "win32" });
  const mkdir = t.mock.method(fs, "mkdtempSync");
  syncBuiltinESMExports();
  const result = await execute();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text!, /POSIX process groups/);
  assert.equal(children.length, 0);
  assert.equal(mkdir.mock.callCount(), 0);
});

for (const operation of ["mkdir", "write"]) {
  test(`parallel ${operation} preparation failure waits for siblings and preserves queued tasks`, async (t) => {
    const { children, execute, tasks } = setup(t);
    let calls = 0;
    let injected = false;
    const method = operation === "mkdir" ? "mkdtempSync" : "writeFileSync";
    const original = fs[method] as (...args: unknown[]) => unknown;
    t.mock.method(fs, method, (...args: unknown[]) => {
      if (++calls === (operation === "write" ? 3 : 2)) {
        injected = true;
        throw new Error("synthetic private setup details");
      }
      return original(...args);
    });
    syncBuiltinESMExports();
    const run = execute(undefined, false, "", true);
    let settled = false;
    void run.then(() => { settled = true; }, () => { settled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(injected, true);
    assert.equal(settled, false);
    // Each completion may start another queued task; finish all successful children.
    for (let index = 0; index < 7; index++) {
      const child = children[index];
      assert.ok(child);
      child.stdout.emit("data", messageLine(`answer-${tasks[index]}`));
      child.emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const result = await run;
    assert.equal(children.length, 7);
    assert.deepEqual(result.details.results.map((item) => item.task), Array.from({ length: 8 }, (_, i) => `task-${i}`));
    const failed = result.details.results[1];
    assert.equal(failed.exitCode, 1);
    assert.match(failed.errorMessage!, /Unable to prepare or start agent task/);
    assert.doesNotMatch(JSON.stringify(result), /synthetic private/);
    for (const [index, item] of result.details.results.entries()) {
      if (index !== 1) assert.equal(item.exitCode, 0);
    }
  });
}

for (const batch of ["all-failed", "mixed", "provider-error", "aborted", "success"]) {
  test(`parallel verdict, summary and render agree: ${batch}`, async (t) => {
    const { children, execute, render } = setup(t);
    const run = execute(undefined, false, "", true);
    const failed = (index: number) => batch === "all-failed" || batch === "provider-error" || batch === "aborted" || (batch === "mixed" && index % 2 === 1);
    for (let index = 0; index < 8; index++) {
      const child = children[index];
      const stopReason = failed(index) && batch === "provider-error" ? "error" : failed(index) && batch === "aborted" ? "aborted" : "stop";
      child.stdout.emit("data", JSON.stringify({ type: "message_end", message: {
        role: "assistant", content: [{ type: "text", text: `answer-${index}` }], stopReason,
        ...(stopReason === "error" ? { errorMessage: "provider failed" } : {}),
      } }) + "\n");
      child.emit("close", failed(index) && (batch === "all-failed" || batch === "mixed") ? 2 : 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const result = await run;
    const successes = Array.from({ length: 8 }, (_, i) => !failed(i)).filter(Boolean).length;
    assert.equal(Boolean(result.isError), successes !== 8);
    assert.match(result.content[0].text!, new RegExp(`^Parallel: ${successes}/8 succeeded`));
    assert.equal((result.content[0].text!.match(/\] completed:/g) ?? []).length, successes);
    assert.equal((result.content[0].text!.match(/\] failed:/g) ?? []).length, 8 - successes);
    assert.deepEqual(result.details.results.map((item) => item.task), Array.from({ length: 8 }, (_, i) => `task-${i}`));
    for (const expanded of [false, true]) {
      const output = render(result, expanded);
      assert.match(output, new RegExp(`parallel ${successes}/8 tasks`));
      assert.deepEqual([...output.matchAll(/─── implementer ([✓✗])/g)].map((match) => match[1]), Array.from({ length: 8 }, (_, i) => failed(i) ? "✗" : "✓"));
    }
  });
}

for (const mode of ["single", "chain", "parallel"]) {
  test(`live ${mode} updates remain running until close`, async (t) => {
    const { children, execute, render } = setup(t);
    const outputs: string[] = [];
    const run = execute(undefined, mode === "chain", "{previous}", mode === "parallel", (partial) => {
      for (const expanded of [false, true]) outputs.push(render(partial, expanded));
    });
    children[0].stdout.emit("data", JSON.stringify({ type: "message_end", message: {
      role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "toolUse",
    } }) + "\n");
    assert.equal(outputs.length, 2);
    for (const output of outputs) {
      assert.match(output, /^⏳/);
      assert.doesNotMatch(output, /✗|\[toolUse\]/);
      if (mode === "parallel") assert.match(output, /0\/8 done, 4 running, 4 waiting/);
    }
    for (let index = 0; index < (mode === "parallel" ? 8 : mode === "chain" ? 2 : 1); index++) {
      children[index].stdout.emit("data", messageLine("completed"));
      children[index].emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const result = await run;
    assert.equal(result.isError, undefined);
    assert.match(render(result, true), /^✓/);
  });
}

test("live progress names a long failure reason once", async (t) => {
  const { children, executeParams, render } = setup(t);
  const model = { provider: "registered-by-an-extension", id: "long-model-name-".repeat(4) };
  const views: string[] = [];
  const run = executeParams({ tasks: [{ agent: "implementer", task: "a" }, { agent: "implementer", task: "b" }] },
    { model, modelRegistry: { getAvailable: () => [model] } }, (partial) => { views.push(render(partial, false)); });
  children[0].stderr.emit("data", `Model "${model.provider}/${model.id}" not found`);
  children[0].emit("close", 1, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(views.at(-1)!, /1\/2 done, 1 running/);
  assert.equal([...views.at(-1)!.matchAll(/Agents do not load Pi extensions/g)].length, 1);
  children[1].stdout.emit("data", messageLine("done"));
  children[1].emit("close", 0, null);
  await run;
});

test("parallel summary never hands half an emoji to the calling model", async (t) => {
  const { children, executeParams } = setup(t);
  const run = executeParams({ tasks: [{ agent: "implementer", task: "task" }] });
  children[0].stdout.emit("data", messageLine("x".repeat(99) + "🎉 rest"));
  children[0].emit("close", 0, null);
  assert.equal((await run).content[0].text, `Parallel: 1/1 succeeded\n\n[implementer] completed: ${"x".repeat(99)}...`);
});

test("parallel unsupported-platform failures retain an actionable diagnostic", async (t) => {
  const { children, execute } = setup(t);
  Object.defineProperty(process, "platform", { value: "win32" });
  const mkdir = t.mock.method(fs, "mkdtempSync");
  syncBuiltinESMExports();
  const result = await execute(undefined, false, "", true);
  assert.equal(result.isError, true);
  assert.equal(result.details.results.length, 8);
  for (const item of result.details.results) assert.match(item.errorMessage!, /POSIX process groups/);
  assert.equal(children.length, 0);
  assert.equal(mkdir.mock.callCount(), 0);
});

test("group signal errors retain the protocol diagnostic", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
  const run = execute();
  children[0].stdout.emit("data", Buffer.from([0xff]));
  children[0].emit("close", 1, null);
  t.mock.timers.tick(5000);
  for (let check = 0; check < 11; check++) t.mock.timers.tick(100);
  // Model the bounded escalation without relying on platform signal delivery.
  // The final warning must supplement, rather than replace, the root cause.
  const result = await run;
  assert.match(result.details.results[0].errorMessage!, /invalid UTF-8/);
  assert.ok(result.details.results[0].warnings.includes("Unable to signal the owned agent process group."));
});

function answer() {
  return JSON.stringify({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text: "complete" }], stopReason: "stop",
  } }) + "\n";
}

test("a transient EPERM after a successful exit (macOS zombies) is no failure and no escalation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  let denials = 1;
  const signals: string[] = [];
  t.mock.method(process, "kill", (_pid: number, signal: Parameters<typeof process.kill>[1] = "SIGTERM") => {
    signals.push(String(signal));
    if (denials-- > 0) throw Object.assign(new Error("zombies only"), { code: "EPERM" });
    throw Object.assign(new Error("group gone"), { code: "ESRCH" });
  });
  const run = execute();
  children[0].stdout.emit("data", answer());
  children[0].emit("exit", 0, null);
  children[0].emit("close", 0, null);
  t.mock.timers.tick(50);
  const result = await run;
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(result.details.results[0].errorMessage, undefined);
  assert.deepEqual(result.details.results[0].warnings, []);
  assert.deepEqual(signals, ["0", "0"]);
});

test("an EPERM that persists after a successful exit fails closed after the confirmation window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  const signals: string[] = [];
  t.mock.method(process, "kill", (_pid: number, signal: Parameters<typeof process.kill>[1] = "SIGTERM") => {
    signals.push(String(signal));
    throw Object.assign(new Error("denied"), { code: "EPERM" });
  });
  let settled = false;
  const run = execute().then((result) => { settled = true; return result; });
  children[0].stdout.emit("data", answer());
  children[0].emit("close", 0, null);
  for (let check = 0; check < 10; check++) t.mock.timers.tick(50);
  assert.ok(signals.includes("SIGTERM"), "a persistently denied group is escalated");
  t.mock.timers.tick(5000);
  assert.ok(signals.includes("SIGKILL"));
  await Promise.resolve();
  assert.equal(settled, false, "confirmation window still open");
  for (let check = 0; check < 11; check++) t.mock.timers.tick(100);
  const result = await run;
  assert.equal(result.isError, true);
  assert.match(result.details.results[0].errorMessage!, /cleanup could not be confirmed/);
  assert.match(result.content[0].text ?? "", /complete|cleanup/);
});

for (const mode of ["single", "chain", "parallel"] as const) {
  for (const eof of [false, true]) {
    test(`throwing progress observer cleans ${mode} groups and prompts (EOF=${eof})`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { children, execute } = setup(t);
      const directories: string[] = [];
      const mkdir = fs.mkdtempSync;
      t.mock.method(fs, "mkdtempSync", (...args: Parameters<typeof fs.mkdtempSync>) => {
        const directory = mkdir(...args) as string;
        directories.push(directory);
        return directory;
      });
      syncBuiltinESMExports();
      t.after(() => directories.forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })));
      let updates = 0;
      const run = execute(undefined, mode === "chain", "test", mode === "parallel", () => {
        updates++;
        throw new Error("private observer detail ".repeat(10000));
      });
      const child = children[0];
      // A descendant remains in the group even after direct-child close.
      child.retainGroup = true;
      const bytes = messageLine("completed answer");
      assert.doesNotThrow(() => child.stdout.emit("data", eof ? bytes.subarray(0, -1) : bytes));
      if (eof) assert.doesNotThrow(() => child.emit("close", 0, null));
      assert.deepEqual(child.signals, ["SIGTERM"]);
      assert.ok(children.every((entry) => entry.signals.includes("SIGTERM")));
      assert.doesNotThrow(() => child.stdout.emit("data", messageLine("later update")));
      let settled = false;
      void run.then(() => { settled = true; });
      for (const entry of children) if (entry !== child || !eof) entry.emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, false);
      assert.equal(fs.existsSync(directories[0]), true);
      t.mock.timers.tick(5000);
      const result = await run;
      assert.equal(result.isError, true);
      assert.equal(updates, 1);
      assert.match(JSON.stringify(result), /progress delivery failed/);
      assert.doesNotMatch(JSON.stringify(result), /private observer detail/);
      assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
      assert.equal(child.groupAlive, false);
      assert.ok(directories.every((directory) => !fs.existsSync(directory)));
      assert.equal(children.length, mode === "parallel" ? 4 : 1);
    });
  }
}

test("parallel completion progress failure is a failed result after reaping siblings", async (t) => {
  const { children, execute } = setup(t);
  let updates = 0;
  const run = execute(undefined, false, "test", true, (partial) => {
    if (partial.details.results.some((result) => result.exitCode !== -1)) {
      updates++;
      throw new Error("observer failed");
    }
  });
  children[0].stdout.emit("data", messageLine("answer"));
  // Fail the completion update, after child zero has closed.
  for (const child of children) child.emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, true);
  assert.equal(updates, 1);
  assert.match(result.details.results[0].errorMessage!, /progress delivery failed/);
});

for (const field of ["input", "output", "cacheRead", "cacheWrite", "cost"] as const) {
  test(`aggregate usage ${field} overflow fails and stops chain handoff`, async (t) => {
    const { children, execute } = setup(t);
    const run = execute(undefined, true);
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    if (field === "cost") usage.cost.total = Number.MAX_VALUE;
    else usage[field] = Number.MAX_SAFE_INTEGER;
    const line = JSON.stringify({ type: "message_end", message: { role: "assistant",
      content: [{ type: "text", text: "answer" }], stopReason: "stop", usage } }) + "\n";
    children[0].stdout.emit("data", line + line);
    const signals = [...children[0].signals];
    children[0].emit("close", 0, null);
    // Finish an unexpected handoff too, so a regression cannot hang the suite.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (children[1]) { children[1].stdout.emit("data", messageLine("unexpected")); children[1].emit("close", 0, null); }
    const result = await run;
    assert.equal(result.isError, true);
    assert.deepEqual(signals, ["SIGTERM"]);
    assert.equal(children.length, 1);
    assert.match(JSON.stringify(result), /usage.*overflow/i);
    assert.ok(Object.values(result.details.results[0].usage).every(Number.isFinite));
    assert.equal(JSON.stringify(result.details.results[0].usage).includes("null"), false);
  });
}

for (const [parallel, field] of [[false, "input"], [true, "input"], [false, "cost"], [true, "cost"]] as const) {
  test(`cross-agent usage ${field} overflow renders a controlled diagnostic (parallel=${parallel})`, async (t) => {
    const { children, execute, render } = setup(t);
    const run = execute(undefined, !parallel, "test", parallel);
    for (let index = 0; index < (parallel ? 8 : 2); index++) {
      const usage = { input: field === "input" ? Number.MAX_SAFE_INTEGER : 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: field === "cost" ? Number.MAX_VALUE : 0.1 } };
      children[index].stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", usage } }) + "\n");
      children[index].emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const result = await run;
    assert.equal(result.isError, undefined);
    for (const expanded of [false, true]) {
      const text = render(result, expanded);
      assert.doesNotMatch(text, /Infinity|NaN/);
      assert.match(text, /Usage total exceeds numeric range/);
    }
  });
}

for (const mode of ["single", "chain", "parallel"] as const) {
  test(`progress snapshots are detached and may be frozen (${mode})`, async (t) => {
    const { children, execute } = setup(t);
    const snapshots: unknown[] = [];
    const originals: string[] = [];
    const run = execute(undefined, mode === "chain", "test", mode === "parallel", (partial) => {
      snapshots.push(partial);
      originals.push(JSON.stringify(partial));
      const pending: unknown[] = [partial];
      while (pending.length) {
        const value = pending.pop();
        if (value && typeof value === "object") { pending.push(...Object.values(value)); Object.freeze(value); }
      }
    });
    try {
      for (let index = 0; index < (mode === "parallel" ? 8 : mode === "chain" ? 2 : 1); index++) {
        for (let turn = 0; turn < (index === 0 ? 270 : 1); turn++) {
          children[index].stdout.emit("data", messageLine(`answer-${turn}`));
        }
        children[index].emit("close", 0, null);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } catch (error) {
      for (const child of children) child.emit("close", 1, null);
      await run.catch(() => {});
      throw error;
    }
    const result = await run;
    assert.equal(result.isError, undefined);
    assert.equal(result.details.results[0].usage.turns, 270);
    assert.equal(result.details.results[0].messages.length, mode === "parallel" ? 249 : mode === "chain" ? 255 : 256);
    assert.deepEqual(snapshots.map(snapshot => JSON.stringify(snapshot)), originals);
    assert.ok(result.details.results.every(item => item.exitCode === 0));
  });
}

test("model provenance distinguishes requested, selected and observed across turns", async (t) => {
  const { children, execute } = setup(t);
  for (const models of [["gpt-6.2-sol"], ["openai-codex/gpt-6.2-sol"], ["other-model", undefined], [undefined], ["other-model", "gpt-6.2-sol"]]) {
    const run = execute();
    const child = children.at(-1)!;
    for (const model of models) child.stdout.emit("data", JSON.stringify({ type: "message_end", message: {
      role: "assistant", model, content: [{ type: "text", text: "answer" }], stopReason: "stop",
    } }) + "\n");
    child.emit("close", 0, null);
    const result = await run;
    assert.equal(result.isError, undefined);
    const provenance = result.details.results[0] as typeof result.details.results[0] & {
      model: string; requestedModel: string; selectedModel: string; observedModel?: string;
    };
    assert.equal(provenance.requestedModel, "openai-codex/gpt-6.2-sol");
    assert.equal(provenance.selectedModel, "openai-codex/gpt-6.2-sol");
    const observed = models.filter(model => model !== undefined).at(-1);
    assert.equal(provenance.observedModel, observed);
    assert.equal(provenance.model, observed ?? "openai-codex/gpt-6.2-sol");
    assert.equal(provenance.warnings.some(warning => /different from the selected model/.test(warning)), models.includes("other-model"));
  }
});

for (const cancelled of [false, true]) {
  test(`high-event progress has bounded cadence and bytes with an exact final snapshot (cancelled=${cancelled})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, execute } = setup(t);
    const controller = new AbortController();
    const sizes: number[] = [];
    let last: unknown;
    const run = execute(controller.signal, false, "test", cancelled, partial => {
      sizes.push(Buffer.byteLength(JSON.stringify(partial)));
      last = partial;
    });
    const answer = "exact final answer " + "x".repeat(700000);
    for (let burst = 0; burst < 3; burst++) {
      for (let event = 0; event < 30; event++) children[0].stdout.emit("data", messageLine(answer));
      t.mock.timers.tick(100);
    }
    const intermediate = sizes.slice();
    if (cancelled) controller.abort();
    for (const child of children) child.emit("close", cancelled ? null : 0, cancelled ? "SIGTERM" : null);
    const result = await run;
    t.diagnostic(`90 events: ${intermediate.length} intermediate updates, max ${Math.max(...intermediate)} bytes; final answer ${answer.length} characters`);
    assert.ok(intermediate.length <= 4, `coalesced 90 events into ${intermediate.length} updates`);
    assert.ok(intermediate.every(bytes => bytes <= 512 * 1024), `intermediate sizes: ${intermediate}`);
    assert.ok(sizes.length <= (cancelled ? 14 : 6));
    assert.deepEqual(last, result, "the final callback flushes the complete detached result");
    assert.match(JSON.stringify(result.details.results[0].messages), /exact final answer/);
    const messages = result.details.results[0].messages as Array<{ content: Array<{ text: string }> }>;
    assert.equal(messages.at(-1)!.content[0].text, answer);
    assert.equal(Boolean(result.isError), cancelled);
    if (!cancelled) assert.ok(result.content[0].text!.endsWith(answer));
    const count = sizes.length;
    t.mock.timers.tick(1000);
    assert.equal(sizes.length, count, "no delayed update after the final flush");
  });
}

test("a deferred progress callback failure cancels and reaps the active child", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  let updates = 0;
  const run = execute(undefined, false, "test", false, () => {
    if (++updates === 2) throw new Error("private observer token");
  });
  children[0].stdout.emit("data", messageLine("first"));
  children[0].stdout.emit("data", messageLine("second"));
  assert.equal(updates, 1);
  t.mock.timers.tick(100);
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  children[0].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /progress delivery failed/);
  assert.doesNotMatch(JSON.stringify(result), /private observer token/);
  t.mock.timers.tick(1000);
  assert.equal(updates, 2);
});

test("single cancellation clears a pending preview without changing abort semantics", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  const controller = new AbortController();
  let updates = 0;
  const run = execute(controller.signal, false, "test", false, () => { updates++; });
  const rejected = assert.rejects(run, /aborted/);
  children[0].stdout.emit("data", messageLine("first"));
  children[0].stdout.emit("data", messageLine("pending"));
  controller.abort();
  children[0].emit("close", null, "SIGTERM");
  await rejected;
  const count = updates;
  t.mock.timers.tick(1000);
  assert.equal(updates, count);
});

test("failure in the complete final snapshot stays a bounded workflow failure", async (t) => {
  const { children, execute } = setup(t);
  const run = execute(undefined, false, "test", false, partial => {
    if (partial.details.results[0].exitCode === 0) throw new Error("private final observer token");
  });
  children[0].stdout.emit("data", messageLine("answer"));
  children[0].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /progress delivery failed/);
  assert.doesNotMatch(JSON.stringify(result), /private final observer token/);
  assert.equal(children[0].groupAlive, false);
});

for (const eof of [false, true]) {
  test(`deep consumed tool arguments fail with cleanup (EOF=${eof})`, async (t) => {
    const { children, execute, render } = setup(t);
    const originalRemove = fs.rmSync;
    let removed = false;
    t.mock.method(fs, "rmSync", (...args: Parameters<typeof fs.rmSync>) => { removed = true; return originalRemove(...args); });
    syncBuiltinESMExports();
    const run = execute();
    const child = children[0];
    const line = '{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall","id":"id","name":"test","arguments":' + '{"x":'.repeat(10000) + '0' + '}'.repeat(10000) + '}]}}';
    assert.ok(Buffer.byteLength(line) < 1024 * 1024);
    try {
      assert.doesNotThrow(() => child.stdout.emit("data", line + (eof ? "" : "\n")));
    } finally { child.emit("close", 0, null); }
    const result = await run;
    assert.equal(result.isError, true);
    assert.deepEqual(result.details.results[0].messages, []);
    assert.match(JSON.stringify(result), /malformed message|invalid JSON/);
    assert.equal(removed, true);
    assert.deepEqual(child.signals, eof ? [] : ["SIGTERM"]);
    assert.doesNotThrow(() => { render(result, true); });
  });
}

test("ordinary nested tool arguments remain renderable", async (t) => {
  const { children, execute, render } = setup(t);
  const run = execute();
  const argumentsValue = { items: [{ filters: { nested: [1, { enabled: true }] } }] };
  children[0].stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", content: [
    { type: "toolCall", id: "id", name: "invented", arguments: argumentsValue },
    { type: "text", text: "answer" },
  ], stopReason: "stop" } }) + "\n");
  children[0].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.match(render(result, true), /invented/);
});

test("chain budgets span steps and repeated previous placeholders", async (t) => {
  const { children, executeChain, tasks } = setup(t);
  const steps = 10;
  type BulkResult = { messages: unknown[]; task: string; stderr: string };
  const measure = (results: BulkResult[]) => ({
    messages: results.reduce((sum, result) => sum + result.messages.length, 0),
    bytes: results.reduce((sum, result) => sum + Buffer.byteLength(JSON.stringify(result.messages)), 0),
    taskChars: results.reduce((sum, result) => sum + result.task.length, 0),
    stderrBytes: results.reduce((sum, result) => sum + Buffer.byteLength(result.stderr), 0),
  });
  const updates: ReturnType<typeof measure>[] = [];
  const run = executeChain(Array.from({ length: steps }, () => ({ agent: "implementer", task: "prefix {previous} middle {previous} suffix" })), partial => {
    updates.push(measure(partial.details.results));
  });
  for (let index = 0; index < steps; index++) {
    for (let turn = 0; turn < 6; turn++) children[index].stdout.emit("data", messageLine(`${index}-${turn}:` + "x".repeat(700000)));
    children[index].stderr.emit("data", Buffer.from("é".repeat(50000)));
    children[index].emit("close", 0, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.equal(result.details.results.length, steps);
  for (const measurement of [...updates, measure(result.details.results)]) {
    assert.ok(measurement.messages <= 256);
    assert.ok(measurement.bytes <= 4 * 1024 * 1024);
    assert.ok(measurement.taskChars <= 12000);
    assert.ok(measurement.stderrBytes <= 64 * 1024);
  }
  assert.ok(updates.length > steps);
  assert.ok(result.details.results.every(item => item.exitCode === 0 && item.usage.turns === 6));
  assert.match(result.content[0].text!, /9-5:/);
  for (const task of tasks.slice(1)) assert.ok(task.length <= 12000 + "Task: prefix  middle  suffix".length);
  const first = result.details.results[0] as typeof result.details.results[0] & { omitted: { messages: number; taskChars: number; stderrBytes: number } };
  assert.ok(first.omitted.messages > 0);
  assert.ok(first.omitted.taskChars > 0);
  assert.ok(first.omitted.stderrBytes > 0);
  assert.match(first.warnings.join(" "), /Chain result details truncated/);
});

test("handoff budget survives more placeholders than available characters", async (t) => {
  const { children, executeChain, tasks } = setup(t);
  const run = executeChain([{ agent: "implementer", task: "first" },
    { agent: "implementer", task: "Do this: " + "{previous}".repeat(12001) }]);
  children[0].stdout.emit("data", messageLine("hello"));
  children[0].emit("close", 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  children[1].stdout.emit("data", messageLine("final answer"));
  children[1].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.equal(tasks[1], "Task: Do this: ");
  const last = result.details.results[1] as typeof result.details.results[1] & { handoff: unknown };
  assert.deepEqual(last.handoff, { sourceChars: 5, insertedChars: 0, truncated: true });
});

for (const singleStep of [false, true]) {
  test(`current chain task-detail truncation is reported accurately (singleStep=${singleStep})`, async (t) => {
    const { children, executeChain, tasks } = setup(t);
    const task = singleStep ? "long caller task ".repeat(1000) : "Summarize: {previous}";
    const run = executeChain(singleStep ? [{ agent: "implementer", task }] : [
      { agent: "implementer", task: "first" }, { agent: "implementer", task },
    ]);
    if (!singleStep) {
      children[0].stdout.emit("data", messageLine("x".repeat(13000)));
      children[0].emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const child = children.at(-1)!;
    child.stdout.emit("data", messageLine("preserved final answer"));
    child.emit("close", 0, null);
    const result = await run;
    assert.equal(result.isError, undefined);
    const text = result.content[0].text!;
    assert.match(text, /Chain result details truncated/);
    assert.doesNotMatch(text, /Earlier chain details omitted/);
    assert.match(text, /preserved final answer/);
    assert.equal(tasks.at(-1)!.length, "Task: ".length + (singleStep ? task.length : "Summarize: ".length + 12000));
  });
}

test("small per-placeholder allowances retain source prefixes without fragmented notices", async (t) => {
  const { children, executeChain, tasks } = setup(t);
  const previous = "source-content-".repeat(100);
  const run = executeChain([{ agent: "implementer", task: "first" },
    { agent: "implementer", task: Array(200).fill("{previous}").join("|") }]);
  children[0].stdout.emit("data", messageLine(previous));
  children[0].emit("close", 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  children[1].stdout.emit("data", messageLine("final answer"));
  children[1].emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.equal(tasks[1], "Task: " + Array(200).fill(previous.slice(0, 60)).join("|"));
});


for (const failure of ["cancel", "spawn"]) {
  test(`task file is retained until child cleanup and removed after ${failure}`, async (t) => {
    const { children, execute, spawnArgs } = setup(t);
    const controller = new AbortController();
    const run = execute(controller.signal);
    const taskPath = spawnArgs[0].at(-1)!.slice(1);
    assert.equal(fs.readFileSync(taskPath, "utf8"), "Task: test");
    if (failure === "cancel") {
      const rejected = assert.rejects(run, /aborted/);
      controller.abort();
      assert.ok(fs.existsSync(taskPath), "keep task input until the child is reaped");
      children[0].emit("close", null, "SIGTERM");
      await rejected;
    } else {
      Object.assign(children[0], { pid: undefined });
      children[0].emit("error", new Error("synthetic spawn failure"));
      assert.equal((await run).isError, true);
    }
    assert.equal(fs.existsSync(taskPath), false);
    assert.equal(fs.existsSync(path.dirname(taskPath)), false);
  });
}

for (const mode of ["single", "parallel", "chain"] as const) {
  test(`task UTF-8 input admission precedes preparation (${mode})`, async (t) => {
    const { children, executeParams } = setup(t);
    const mkdir = t.mock.method(fs, "mkdtempSync");
    syncBuiltinESMExports();
    const task = mode === "single" ? "é".repeat(524289) : "é".repeat(300000);
    const params = mode === "single" ? { agent: "implementer", task } : {
      [mode === "parallel" ? "tasks" : "chain"]: Array.from({ length: 8 }, () => ({ agent: "implementer", task })),
    };
    const run = executeParams(params);
    // Let the old implementation finish so the red run cannot hang.
    for (let start = 0; start < children.length; start += 4) {
      for (const child of children.slice(start, start + 4)) child.emit("close", 1, null);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const result = await run;
    assert.equal(mkdir.mock.callCount(), 0);
    assert.equal(children.length, 0);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text!, /input.*byte limit/i);
    assert.ok(JSON.stringify(result).length < 2048);
  });
}

for (const [field, invalid] of [["task", "\uD800"], ["task", "\uDC00"], ["agent", "\uD800"], ["cwd", "\uDC00"]] as const) {
  test(`chain input rejects an unpaired surrogate in ${field} (U+${invalid.charCodeAt(0).toString(16)}) before staging`, async (t) => {
    const { children, executeParams } = setup(t);
    const mkdir = t.mock.method(fs, "mkdtempSync");
    const write = t.mock.method(fs, "writeFileSync");
    syncBuiltinESMExports();
    const run = executeParams({
      chain: [
        { agent: "implementer", task: "first" },
        { agent: "implementer", task: "{previous}", [field]: "synthetic " + invalid },
      ],
    });
    // Let any unexpected children finish so the regression fails without hanging.
    for (let index = 0; index < children.length; index++) {
      children[index].stdout.emit("data", messageLine("answer"));
      children[index].emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const result = await run;
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: "Agent workflow input must be valid Unicode text." }]);
    assert.deepEqual(result.details.results, []);
    assert.equal(mkdir.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(children.length, 0);
  });
}

for (const mode of ["single", "parallel"] as const) {
  test(`${mode} input rejects an unpaired surrogate before staging`, async (t) => {
    const { children, executeParams } = setup(t);
    const mkdir = t.mock.method(fs, "mkdtempSync");
    const write = t.mock.method(fs, "writeFileSync");
    syncBuiltinESMExports();
    const run = executeParams(mode === "single"
      ? { agent: "implementer", task: "synthetic \uD800" }
      : { tasks: [{ agent: "implementer", task: "first" }, { agent: "implementer", task: "synthetic \uDC00" }] });
    // Let any unexpected children finish so the regression fails without hanging.
    for (let index = 0; index < children.length; index++) {
      children[index].stdout.emit("data", messageLine("answer"));
      children[index].emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const result = await run;
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: "Agent workflow input must be valid Unicode text." }]);
    assert.equal((result.details as typeof result.details & { mode?: string }).mode, mode);
    assert.deepEqual(result.details.results, []);
    assert.equal(mkdir.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(children.length, 0);
  });
}

test("chain input preserves valid supplementary characters in staged tasks", async (t) => {
  const { children, execute, tasks } = setup(t);
  const run = execute(undefined, true, "review 😀 {previous}");
  children[0].stdout.emit("data", messageLine("invented result 🚀"));
  children[0].emit("close", 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  children[1].stdout.emit("data", messageLine("final answer"));
  children[1].emit("close", 0, null);
  assert.equal((await run).isError, undefined);
  assert.equal(tasks[1], "Task: review 😀 invented result 🚀");
});

test("task byte boundary preserves literal multibyte text", async (t) => {
  const { children, executeParams, tasks } = setup(t);
  const task = "é".repeat(524288);
  const run = executeParams({ agent: "implementer", task });
  assert.equal(tasks[0], `Task: ${task}`);
  children[0].stdout.emit("data", messageLine("answer"));
  children[0].emit("close", 0, null);
  assert.equal((await run).isError, undefined);
});

test("successful close retires a redirected descendant before resolving", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  const run = execute();
  children[0].retainGroup = true;
  children[0].stdout.emit("data", messageLine("completed answer"));
  children[0].emit("close", 0, null);
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  t.mock.timers.tick(5000);
  const result = await run;
  assert.equal(children[0].groupAlive, false);
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text!, /completed answer/);
});

test("parallel final details share history and answer budgets with all outcomes", async (t) => {
  const { children, execute, render } = setup(t);
  const snapshots: unknown[] = [];
  const run = execute(undefined, false, "", true, partial => { snapshots.push(partial); });
  for (let index = 0; index < 8; index++) {
    const child = children[index];
    for (let turn = 0; turn < 6; turn++) {
      const event = JSON.parse(messageLine(`${index}-${turn}:` + "x".repeat(700000)).toString());
      if (turn === 5) event.message.model = "observed-" + "m".repeat(30000);
      child.stdout.emit("data", JSON.stringify(event) + "\n");
    }
    child.stderr.emit("data", Buffer.from("é".repeat(50000)));
    child.emit("close", 0, null);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  const result = await run;
  const records = result.details.results;
  assert.equal(result.isError, undefined);
  assert.equal(records.length, 8);
  assert.ok(records.every(item => item.exitCode === 0 && item.stopReason === "stop" && item.usage.turns === 6));
  assert.ok(records.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item.messages)), 0) <= 4 * 1024 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(result.details)) < 6 * 1024 * 1024);
  assert.deepEqual(snapshots.at(-1), result);
  const retained = records as Array<typeof records[number] & { output: string; omitted: { outputChars: number; metadataChars: number } }>;
  assert.ok(retained.every(item => item.omitted.outputChars > 0 && item.omitted.metadataChars > 0));
  assert.ok(retained.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item.output)), 0) <= 1024 * 1024);
  assert.ok(records.reduce((sum, item) => sum + Buffer.byteLength(item.stderr), 0) <= 64 * 1024);
  assert.ok(records.some(item => item.warnings.some(warning => /Parallel result details truncated/.test(warning))));
  // Every answer remains available as a bounded prefix, including when its history was evicted.
  const rendered = render(result, true);
  for (let index = 0; index < 8; index++) assert.match(rendered, new RegExp(`${index}-5:`));
});

test("system prompts count toward the total input budget before any task starts", async (t) => {
  const { children, executeParams } = setup(t);
  const result = await executeParams({ tasks: Array.from({ length: 8 }, () => ({ agent: "implementer", task: "x".repeat(512 * 1024) })) });
  assert.equal(result.isError, true);
  assert.equal(children.length, 0);
  assert.match(result.content[0].text!, /input exceeds byte limit/);
});

test("successful direct-child exit starts retirement before inherited pipes close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, execute } = setup(t);
  const run = execute();
  children[0].stdout.emit("data", messageLine("completed answer"));
  children[0].emit("exit", 0, null);
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  children[0].emit("close", 0, null);
  assert.equal((await run).isError, undefined);
});

test("workflow total byte boundary including system prompts is admitted literally", async (t) => {
  const { children, executeParams, tasks } = setup(t);
  const agent = discoverBundledAgents().agents.find(item => item.name === "implementer")!;
  const availableBytes = 4 * 1024 * 1024 - 8 * (Buffer.byteLength(agent.systemPrompt) + Buffer.byteLength(agent.name));
  const submitted = Array.from({ length: 8 }, (_, index) => ({ agent: agent.name,
    task: "x".repeat(Math.floor(availableBytes / 8) + (index < availableBytes % 8 ? 1 : 0)) }));
  const run = executeParams({ tasks: submitted });
  for (let index = 0; index < 8; index++) {
    assert.equal(tasks[index], `Task: ${submitted[index].task}`);
    children[index].stdout.emit("data", messageLine("complete"));
    children[index].emit("close", 0, null);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.equal((await run).isError, undefined);
});

for (const overflow of [false, true]) {
  test(`total protocol event ceiling ${overflow ? "refuses ignored EOF event after an answer" : "admits exact boundary"}`, async (t) => {
    const { children, execute } = setup(t);
    const run = execute();
    const child = children[0];
    child.stdout.emit("data", messageLine("completed synthetic answer"));
    const batch = Buffer.from('{"type":"ignored"}\n'.repeat(1024));
    for (let i = 0; i < 63; i++) child.stdout.emit("data", batch);
    child.stdout.emit("data", Buffer.from('{"type":"ignored"}\n'.repeat(1023)));
    if (overflow) child.stdout.emit("data", '{"type":"ignored"}'); // counted at EOF too
    child.emit("close", 0, null);
    const result = await run;
    assert.equal(Boolean(result.isError), overflow);
    if (overflow) {
      assert.match(result.details.results[0].errorMessage!, /total protocol event limit/);
      assert.deepEqual(child.signals, []); // EOF already closed the direct child/group.
    }
  });
}
for (const overflow of [false, true]) {
  test(`total stdout byte ceiling ${overflow ? "retires process and stops chain" : "admits exact boundary including blank lines"}`, async (t) => {
    const { children, execute, spawnArgs } = setup(t);
    const run = execute(undefined, overflow);
    const child = children[0];
    const answer = messageLine("completed synthetic answer");
    child.stdout.emit("data", answer);
    const blank = Buffer.from(" ".repeat(512 * 1024 - 1) + "\n");
    for (let i = 0; i < 127; i++) child.stdout.emit("data", blank);
    child.stdout.emit("data", blank.subarray(answer.length));
    assert.deepEqual(child.signals, []);
    if (overflow) {
      child.stdout.emit("data", Buffer.from("\n"));
      assert.deepEqual(child.signals, ["SIGTERM"]);
      // Subsequent data must never replace the refusal or restore success.
      child.stdout.emit("data", messageLine("late answer"));
    }
    child.emit("close", 0, null);
    const result = await run;
    assert.equal(Boolean(result.isError), overflow);
    assert.equal(children.length, 1);
    if (overflow) assert.match(result.details.results[0].errorMessage!, /total protocol byte limit/);
    assert.equal(fs.existsSync(path.dirname(spawnArgs[0].at(-1)!.slice(1))), false);
  });
}

test("total event work counts consumed and ignored events across chunks and cannot recover after refusal", async (t) => {
  const { children, execute, spawnArgs } = setup(t);
  const run = execute(undefined, true);
  const child = children[0];
  child.stdout.emit("data", messageLine("completed synthetic answer"));
  for (let i = 0; i < 65535; i++) {
    const line = i % 2 ? '0\n' : messageLine("small valid answer");
    child.stdout.emit("data", line);
  }
  assert.deepEqual(child.signals, []);
  child.stdout.emit("data", '{"type":');
  child.stdout.emit("data", '"ignored"}\n');
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.stdout.emit("data", messageLine("late answer"));
  child.emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, true);
  assert.match(result.details.results[0].errorMessage!, /total protocol event limit/);
  assert.equal(children.length, 1);
  assert.equal(fs.existsSync(path.dirname(spawnArgs[0].at(-1)!.slice(1))), false);
});

const update = (type: string, bytes: number) => {
  const line = JSON.stringify({ type, text: "" });
  return line.replace('""', `"${"x".repeat(bytes - line.length - 1)}"`) + "\n";
};

test("streaming updates beyond both total limits do not end a working agent", async (t) => {
  const { children, execute } = setup(t);
  const run = execute();
  const child = children[0];
  const command = Buffer.from(update("tool_execution_update", 1024 * 1024));
  for (let i = 0; i < 65; i++) child.stdout.emit("data", command);
  const deltas = Buffer.from(update("message_update", 64).repeat(1024));
  for (let i = 0; i < 65; i++) child.stdout.emit("data", deltas);
  assert.deepEqual(child.signals, []);
  child.stdout.emit("data", messageLine("finished"));
  child.emit("close", 0, null);
  const result = await run;
  assert.equal(result.isError, undefined);
  assert.equal(result.content[0].text, "finished");
});

test("streaming updates do not extend the limits of other events", async (t) => {
  const { children, execute } = setup(t);
  const run = execute();
  const child = children[0];
  const updates = Buffer.from(update("message_update", 64).repeat(1024));
  const ignored = Buffer.from('{"type":"ignored"}\n'.repeat(1024));
  for (let i = 0; i < 64; i++) for (const batch of [updates, ignored]) child.stdout.emit("data", batch);
  assert.deepEqual(child.signals, []);
  child.stdout.emit("data", '{"type":"ignored"}\n');
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.emit("close", null, "SIGTERM");
  assert.match((await run).details.results[0].errorMessage!, /total protocol event limit/);
});

for (const [limit, bytes, count] of [["events", 64, 524288], ["bytes", 16 * 1024 * 1024, 512]] as const) {
  test(`endless streaming updates are stopped by their own ${limit} limit`, async (t) => {
    const { children, execute } = setup(t);
    const run = execute();
    const child = children[0];
    child.stdout.emit("data", messageLine("partial"));
    const perChunk = limit === "events" ? 1024 : 1;
    const chunk = Buffer.from(update("tool_execution_update", bytes).repeat(perChunk));
    for (let i = 0; i < count / perChunk; i++) child.stdout.emit("data", chunk);
    assert.deepEqual(child.signals, []);
    child.stdout.emit("data", update("message_update", 64));
    assert.deepEqual(child.signals, ["SIGTERM"]);
    child.emit("close", null, "SIGTERM");
    const result = await run;
    assert.equal(result.isError, true);
    assert.match(result.details.results[0].errorMessage!, /streaming update limit exceeded/);
  });
}
