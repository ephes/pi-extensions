import test from "node:test";
import assert from "node:assert/strict";
import webContent from "../extensions/web_content.js";
import kagiSearch from "../extensions/kagi_search.js";
import { displayText } from "../shared/display.js";
import { hasUnpairedSurrogate } from "../shared/text.js";
import workflow from "../extensions/agent_workflow/index.js";

const attack = "Grüße 東京\u001b]52;c;Y2xpcA==\u0007\u001b[2J\u001b[9;9H\u001b[31mRot\u001b[0m\u009b2J\u0000";
type Component = { render(width: number): string[] };
type Tool = {
  renderCall(args: unknown, theme: unknown): Component;
  renderResult(result: unknown, options: { expanded: boolean; isPartial: boolean }, theme: unknown, context: { isError: boolean; args?: unknown }): Component;
};
const theme = {
  fg: (_color: string, text: string) => {
    for (const control of ["\u001b", "\u0000", "\u0007", "\u009b"]) assert.equal(text.includes(control), false);
    return text;
  },
  bold: (text: string) => text,
};
const render = (component: Component) => component.render(2000).join("\n");
function register(extension: typeof webContent) {
  let tool!: Tool;
  extension({ registerTool(definition: Tool) { tool = definition; } } as never);
  return tool;
}
for (const [name, extension] of [["web", webContent], ["kagi", kagiSearch]] as const) {
  test(`${name} projects external display strings before styling, preserving source content`, () => {
    const tool = register(extension);
    const result = { content: [{ type: "text", text: attack }], details: { title: attack, resultCount: 1 } };
    for (const expanded of [false, true]) {
      for (const isError of [false, true]) {
        const output = render(tool.renderResult(result, { expanded, isPartial: false }, theme, { isError }));
        for (const control of ["\u001b]52", "\u001b[2J", "\u001b[9;9H", "\u009b"]) assert.equal(output.includes(control), false);
        if (expanded || isError || name === "web") assert.match(output, /Grüße 東京/);
      }
    }
    render(tool.renderCall({ query: attack, url: "https://example.test/" + attack }, theme));
    assert.equal(result.content[0].text, attack);
    assert.equal(result.details.title, attack);
  });
}
test("workflow projects diagnostics, labels, tasks, tool arguments and Markdown answers in every mode", () => {
  const tool = register(workflow);
  const entry = {
    agent: attack, task: attack, warnings: [attack], errorMessage: attack, stopReason: attack,
    exitCode: 1, model: attack, step: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
    messages: [{ role: "assistant", content: [{ type: "text", text: attack }, { type: "toolCall", id: "x", name: "bash", arguments: { command: attack } }] }],
  };
  for (const mode of ["single", "chain", "parallel"]) {
    for (const expanded of [false, true]) {
      const result = { content: [], details: { mode, diagnostics: [attack], results: [entry] } };
      const output = render(tool.renderResult(result, { expanded, isPartial: false }, theme, { isError: true }));
      for (const control of ["\u001b]52", "\u001b[2J", "\u001b[9;9H", "\u009b"]) assert.equal(output.includes(control), false);
      assert.match(output, /Grüße 東京/);
    }
  }
  render(tool.renderResult({ content: [{ type: "text", text: attack }] }, { expanded: false, isPartial: false }, theme, { isError: true }));
  for (const args of [{ agent: attack, task: attack }, { chain: [{ agent: attack, task: attack }] }, { tasks: [{ agent: attack, task: attack }] }]) render(tool.renderCall(args, theme));
  assert.equal(entry.messages[0].content[0].text, attack);
});

test("display projection preserves Unicode and newlines before application styles are added", () => {
  assert.equal(displayText("Grüße 東京\n\u001b[31mRot\u001b[0m"), "Grüße 東京\nRot");
  assert.equal(displayText("```go\nfunc f() {\n\treturn\n}\n```"), "```go\nfunc f() {\n\treturn\n}\n```");
  assert.equal(displayText("-\ta\n\t-\tb\u0007\u001b[2J"), "-\ta\n\t-\tb ");
  const tool = register(webContent);
  const styledTheme = { fg: (_color: string, text: string) => `\u001b[32m${text}\u001b[0m`, bold: (text: string) => text };
  const output = render(tool.renderResult({ content: [], details: { title: attack } }, { expanded: false, isPartial: false }, styledTheme, { isError: false }));
  assert.ok(output.includes("\u001b[32m"));
  assert.equal(output.includes("\u001b[31m"), false);
  assert.equal(output.includes("\u001b]52"), false);
});

const usage = { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 };
const entry = (values: object) => ({ agent: "implementer", task: "task", exitCode: 0, stopReason: "stop", stderr: "", warnings: [], messages: [], usage, ...values });
const answer = (text: string) => [{ role: "assistant", content: [{ type: "text", text }] }];
const show = (mode: string, results: object[], expanded = false, args?: unknown) =>
  render(register(workflow).renderResult({ content: [], details: { mode, results } }, { expanded, isPartial: false }, theme, { isError: false, args }));

test("every workflow view names the reason of a failed agent once", () => {
  for (const mode of ["single", "chain", "parallel"]) {
    for (const expanded of [false, true]) {
      for (const [values, reason] of [
        [{ stopReason: "error", errorMessage: "400: quota exhausted" }, /Error: 400: quota exhausted/g],
        [{ exitCode: 1, stopReason: undefined, stderr: "Unknown agent: nobody", warnings: ["Unknown agent: nobody", "fallback used"] }, /Unknown agent: nobody/g],
        [{ exitCode: 3, messages: answer("partial") }, /Error: Agent exited with code 3\./g],
        [{ stopReason: "length", messages: answer("partial") }, /Error: Agent did not complete its answer\./g],
      ] as const) {
        const output = show(mode, [entry({ step: 1, ...values })], expanded);
        assert.equal([...output.matchAll(reason)].length, 1, `${mode} ${expanded}: ${output}`);
        assert.equal(output.includes("fallback used"), "warnings" in values);
      }
      for (const healthy of [entry({ step: 1, stderr: "notice" }), entry({ step: 1, exitCode: -1, stopReason: "toolUse", stderr: "notice" })]) {
        assert.doesNotMatch(show(mode, [healthy], expanded), /Error:|notice/);
      }
    }
    const long = entry({ step: 1, exitCode: 1, stderr: "one\ntwo\nthree\nfour" });
    assert.match(show(mode, [long]), /Error: one\s+two\s+three\.\.\./);
    assert.match(show(mode, [long], true), /three\s+four/);
    const crash = entry({ step: 1, exitCode: 1, stderr: "/x/cli.js:1\nthrow new E()\n^\n\nTypeError: real reason\n    at a\n    at b\n    at c" });
    assert.match(show(mode, [crash]), /TypeError: real reason/);
  }
});

test("chain view counts the requested steps and those no longer in the progress preview", () => {
  const steps = (from: number, to: number, last: object = {}) =>
    Array.from({ length: to - from + 1 }, (_, i) => entry({ step: from + i, ...(from + i === to ? last : {}) }));
  const args = (length: number) => ({ chain: Array.from({ length }, () => ({ agent: "implementer", task: "task" })) });
  for (const expanded of [false, true]) {
    const stopped = show("chain", steps(1, 2, { stopReason: "error" }), expanded, args(3));
    assert.match(stopped, /✗ chain 1\/3 steps/);
    assert.match(stopped, /Total: 2 turns/);
    const live = show("chain", steps(5, 12, { exitCode: -1, stopReason: undefined }), expanded, args(14));
    assert.match(live, /⏳ chain 11\/14 steps\s+\.\.\. 4 earlier steps/);
    assert.doesNotMatch(live, /Total:/, "a total without the earlier steps would be too low");
    assert.match(show("chain", steps(1, 2), expanded), /✓ chain 2\/2 steps/);
  }
});

test("unfinished agents are shown as running or waiting, never as without output", () => {
  const pending = { exitCode: -1, stopReason: undefined };
  for (const mode of ["single", "chain"]) {
    const output = show(mode, [entry({ step: 1, ...pending })]);
    assert.match(output, /\(running\.\.\.\)/);
    assert.doesNotMatch(output, /no output/);
  }
  const output = show("parallel", [entry(pending), entry({}), ...Array.from({ length: 5 }, () => entry(pending))]);
  assert.match(output, /1\/7 done, 4 running, 2 waiting/);
  assert.deepEqual([...output.matchAll(/\((running|waiting)\.\.\.\)/g)].map((match) => match[1]),
    ["running", "running", "running", "running", "waiting", "waiting"]);
  assert.match(show("parallel", [entry({}), entry(pending)]), /1\/2 done, 1 running(?!,)/);
});

test("a shortened single answer says how to see the rest", () => {
  assert.match(show("single", [entry({ messages: answer("one\ntwo\nthree\nfour") })]), /three\s+[^]*Ctrl\+O to expand/);
});

test("shortened previews never end in half an emoji", () => {
  const calls = [
    [workflow, { agent: "implementer", task: "x".repeat(59) + "🎉 rest" }],
    [workflow, { chain: [{ agent: "implementer", task: "x".repeat(39) + "🎉 rest" }] }],
    [workflow, { tasks: [{ agent: "implementer", task: "x".repeat(39) + "🎉 rest" }] }],
    [kagiSearch, { query: "x".repeat(56) + "🎉 rest" }],
  ] as const;
  for (const [extension, args] of calls) {
    const output = render(register(extension).renderCall(args, theme));
    assert.match(output, /x\.\.\./);
    assert.equal(hasUnpairedSurrogate(output), false);
  }
  const command = { type: "toolCall", id: "1", name: "bash", arguments: { command: "x".repeat(59) + "🎉 rest" } };
  assert.equal(hasUnpairedSurrogate(show("single", [entry({ messages: [{ role: "assistant", content: [command] }] })])), false);
  assert.equal(displayText("Grüße 🎉"), "Grüße 🎉");
});
