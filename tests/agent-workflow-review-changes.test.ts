import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectReviewChanges } from "../extensions/agent_workflow/review_changes.js";

function directory(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-changes-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repository(t: TestContext) {
  const dir = directory(t);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd: dir, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  };
  git("init");
  write("staged.txt", "staged before\n");
  write("sub/ünstaged.txt", "unstaged before\n");
  git("add", ".");
  git("commit", "-m", "synthetic");
  return { dir, git, write };
}

test("staged, unstaged and untracked changes of the whole repository reach the reviewer from a subdirectory", (t) => {
  const { dir, git, write } = repository(t);
  write("staged.txt", "staged after\n");
  git("add", ".");
  write("sub/ünstaged.txt", "unstaged after\n");
  write("new/untracked.txt", "content is not in the diff\n");
  const { text, warning } = collectReviewChanges(path.join(dir, "sub"));
  assert.equal(warning, undefined);
  assert.ok(text.includes(`Uncommitted changes in ${dir},`));
  assert.match(text, /^M {2}staged\.txt$/m);
  assert.match(text, /^ M sub\/ünstaged\.txt$/m);
  assert.match(text, /^\?\? new\/untracked\.txt$/m);
  assert.match(text, /^-staged before\n\+staged after$/m);
  assert.match(text, /^-unstaged before\n\+unstaged after$/m);
  assert.doesNotMatch(text, /content is not in the diff/);
});

test("collecting changes starts no configured monitor or diff helper", (t) => {
  const { dir, git, write } = repository(t);
  const marker = path.join(dir, ".git", "helper-ran");
  const helper = path.join(dir, ".git", "helper");
  fs.writeFileSync(helper, `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o700 });
  write(".gitattributes", "*.txt diff=helper\n");
  git("config", "core.fsmonitor", helper);
  git("config", "diff.external", helper);
  git("config", "diff.helper.textconv", helper);
  write("staged.txt", "staged after\n");
  fs.rmSync(marker, { force: true });
  assert.match(collectReviewChanges(dir).text, /^\+staged after$/m);
  assert.equal(fs.existsSync(marker), false);
});

test("a clean repository says that there is nothing uncommitted", (t) => {
  const { text, warning } = collectReviewChanges(repository(t).dir);
  assert.match(text, /There are no uncommitted changes\./);
  assert.equal(warning, undefined);
});

test("an oversized diff is cut at a character and reported", (t) => {
  const { dir, write } = repository(t);
  write("staged.txt", "🦊".repeat(100000));
  const { text, warning } = collectReviewChanges(dir);
  assert.match(warning!, /exceed the review limit/);
  assert.ok(text.includes(warning!));
  assert.match(text, /^ M staged\.txt$/m);
  assert.doesNotMatch(text, /\uFFFD/);
  assert.ok(Buffer.byteLength(text) < 257 * 1024);
});

test("missing Git data is reported instead of failing the review", (t) => {
  const plain = collectReviewChanges(directory(t));
  assert.match(plain.warning!, /could not list uncommitted changes/);

  const dir = directory(t);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "first.txt"), "synthetic\n");
  const unborn = collectReviewChanges(dir);
  assert.match(unborn.warning!, /could not produce a diff against HEAD/);
  assert.match(unborn.text, /^\?\? first\.txt$/m);
});
