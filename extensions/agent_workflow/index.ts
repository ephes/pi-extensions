import { displayText } from "../../shared/display.js";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import { getMarkdownTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { clipText, hasUnpairedSurrogate } from "../../shared/text.js";
import { type AgentConfig, discoverBundledAgents, formatAgentList } from "./agents.js";
import { REVIEWER_MODEL, resolveAgentModel, resolveReviewerModel, type ModelRef } from "./model_resolution.js";
import { collectReviewChanges } from "./review_changes.js";

const PROGRESS_FAILURE = new Error("Agent workflow progress delivery failed; retry the task.");

// Pi repeats every message of a run in its final agent_end line.
const MAX_PROTOCOL_LINE_BYTES = 16 * 1024 * 1024;
const MAX_PROTOCOL_BYTES = 64 * 1024 * 1024;
const MAX_PROTOCOL_EVENTS = 65536;
// Streaming updates are discarded unread. Pi repeats up to 100 KB of command output
// in each, ten times a second, so they only need a bound that ends runaway output.
const MAX_UPDATE_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_UPDATE_EVENTS = 524288;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGES = 256;
const MAX_PARALLEL_TASKS = 8;
const MAX_CHAIN_STEPS = 32;
const MAX_CONCURRENCY = 4;
const MAX_TASK_INPUT_BYTES = 1024 * 1024;
const MAX_WORKFLOW_INPUT_BYTES = 4 * 1024 * 1024;
const COLLAPSED_ITEM_COUNT = 10;
const MAX_CHAIN_CONTEXT_CHARS = 12000;
const PROGRESS_INTERVAL_MS = 100;

interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}

interface SingleResult {
  agent: string;
  task: string;
  exitCode: number;
  messages: Message[];
  stderr: string;
  warnings: string[];
  usage: UsageStats;
  model?: string;
  requestedModel?: string;
  selectedModel?: string;
  observedModel?: string;
  stopReason?: string;
  errorMessage?: string;
  step?: number;
  omitted?: { messages: number; taskChars: number; stderrBytes: number; outputChars?: number; metadataChars?: number };
  output?: string;
  handoff?: { sourceChars: number; insertedChars: number; truncated: boolean };
}

interface AgentWorkflowDetails {
  mode: "single" | "parallel" | "chain";
  agentsDir: string;
  diagnostics?: string[];
  results: SingleResult[];
}

type DisplayItem =
  | { type: "text"; text: string }
  | { type: "toolCall"; name: string; args: Record<string, unknown> };

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: AgentWorkflowDetails;
  isError?: boolean;
};

type OnUpdateCallback = (partial: ToolResult, flush?: boolean) => void;

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    contextTokens?: number;
    turns?: number;
  },
  model?: string,
): string {
  if (!Object.entries(usage).every(([field, value]) => value === undefined ||
    (field === "cost" ? Number.isFinite(value) : Number.isSafeInteger(value)))) {
    return "Usage total exceeds numeric range; expand for per-agent totals.";
  }
  const parts: string[] = [];
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
  if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
  if (usage.contextTokens && usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
  if (model) parts.push(model);
  return parts.join(" ");
}

type DisplayThemeColor = "muted" | "toolOutput" | "accent" | "warning" | "dim";

function formatToolCall(toolName: string, args: Record<string, unknown>, rawThemeFg: (color: DisplayThemeColor, text: string) => string): string {
  const themeFg: typeof rawThemeFg = (color, text) => rawThemeFg(color, displayText(text));
  const shortenPath = (value: string) => {
    const home = os.homedir();
    return value.startsWith(home) ? `~${value.slice(home.length)}` : value;
  };

  switch (toolName) {
    case "bash": {
      const command = typeof args.command === "string" ? args.command : "...";
      const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
      return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
    }
    case "read": {
      const rawPath = typeof args.path === "string" ? args.path : "...";
      const filePath = shortenPath(rawPath);
      const offset = typeof args.offset === "number" ? args.offset : undefined;
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      let text = themeFg("accent", filePath);
      if (offset !== undefined || limit !== undefined) {
        const startLine = offset ?? 1;
        const endLine = limit !== undefined ? startLine + limit - 1 : "";
        text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
      }
      return themeFg("muted", "read ") + text;
    }
    case "write": {
      const rawPath = typeof args.path === "string" ? args.path : "...";
      const filePath = shortenPath(rawPath);
      return themeFg("muted", "write ") + themeFg("accent", filePath);
    }
    case "edit": {
      const rawPath = typeof args.path === "string" ? args.path : "...";
      return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
    }
    case "ls": {
      const rawPath = typeof args.path === "string" ? args.path : ".";
      return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
    }
    case "find": {
      const pattern = typeof args.pattern === "string" ? args.pattern : "*";
      const rawPath = typeof args.path === "string" ? args.path : ".";
      return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
    }
    case "grep": {
      const pattern = typeof args.pattern === "string" ? args.pattern : "";
      const rawPath = typeof args.path === "string" ? args.path : ".";
      return themeFg("muted", "grep ") + themeFg("accent", `/${pattern}/`) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
    }
    default: {
      const argsStr = JSON.stringify(args);
      const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
      return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
    }
  }
}

// Keep bulk workflow details bounded while preserving one outcome per task/step.
function boundWorkflowDetails(results: SingleResult[], mode: "Chain" | "Parallel"): void {
  let messageBytes = MAX_MESSAGE_BYTES - results.length * 2 - MAX_MESSAGES;
  let messages = MAX_MESSAGES;
  let taskChars = MAX_CHAIN_CONTEXT_CHARS;
  let stderrBytes = MAX_STDERR_BYTES;
  for (let index = results.length - 1; index >= 0; index -= 1) {
    const result = results[index];
    let kept = 0;
    for (let at = result.messages.length - 1; at >= 0; at -= 1) {
      const size = Buffer.byteLength(JSON.stringify(result.messages[at]));
      if (messages === 0 || size > messageBytes) { messages = 0; break; }
      messageBytes -= size;
      messages -= 1;
      kept += 1;
    }
    const omittedMessages = result.messages.length - kept;
    result.messages = result.messages.slice(omittedMessages);
    const omittedTaskChars = Math.max(0, result.task.length - taskChars);
    result.task = result.task.slice(0, taskChars);
    taskChars -= result.task.length;
    const stderr = Buffer.from(result.stderr);
    let start = Math.max(0, stderr.length - stderrBytes);
    while (start < stderr.length && (stderr[start] & 0xc0) === 0x80) start += 1;
    result.stderr = stderr.subarray(start).toString("utf8");
    stderrBytes -= stderr.length - start;
    if (omittedMessages || omittedTaskChars || start) {
      const omitted = result.omitted ?? { messages: 0, taskChars: 0, stderrBytes: 0 };
      result.omitted = {
        ...omitted,
        messages: omitted.messages + omittedMessages,
        taskChars: omitted.taskChars + omittedTaskChars,
        stderrBytes: omitted.stderrBytes + start,
      };
      const warning = `${mode} result details truncated (4 MiB / 256 messages, 12,000 task characters, 64 KiB stderr); see per-${mode === "Chain" ? "step" : "task"} omitted counts.`;
      if (!result.warnings.includes(warning)) result.warnings.push(warning);
    }
  }
}

// Parsed JSON is acyclic; inspect depth iteratively before serialization or cloning.
function hasBoundedNesting(value: unknown): boolean {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (pending.length) {
    const { value: current, depth } = pending.pop()!;
    if (current === null || typeof current !== "object") continue;
    if (depth > 64) return false;
    for (const child of Object.values(current)) pending.push({ value: child, depth: depth + 1 });
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Validate the protocol fields consumed by output, display and usage accounting.
// Additional provider metadata is deliberately left alone.
function isConsumedMessage(value: unknown): value is Message {
  if (!isRecord(value) || !hasBoundedNesting(value)) return false;
  const { role, content } = value;
  if (role !== "assistant" && role !== "user" && role !== "toolResult") return false;
  if (role === "user" && typeof content === "string") return true;
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!isRecord(part)) return false;
    switch (part.type) {
      case "text":
        if (typeof part.text !== "string") return false;
        break;
      case "thinking":
        if (role !== "assistant" || typeof part.thinking !== "string") return false;
        break;
      case "toolCall":
        if (role !== "assistant" || typeof part.id !== "string" || typeof part.name !== "string" || !isRecord(part.arguments)) return false;
        break;
      case "image":
        if (role === "assistant" || typeof part.data !== "string" || typeof part.mimeType !== "string") return false;
        break;
      default:
        return false;
    }
  }
  if (role === "assistant") {
    if (value.model !== undefined && typeof value.model !== "string") return false;
    if (value.errorMessage !== undefined && typeof value.errorMessage !== "string") return false;
    if (value.stopReason !== undefined && !["stop", "length", "toolUse", "error", "aborted"].includes(value.stopReason as string)) return false;
    if (value.usage !== undefined) {
      const usage = value.usage;
      const finiteNonnegative = (number: unknown) => typeof number === "number" && Number.isFinite(number) && number >= 0;
      if (!isRecord(usage) || !isRecord(usage.cost)) return false;
      for (const field of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
        if (!finiteNonnegative(usage[field]) || !Number.isSafeInteger(usage[field])) return false;
      }
      for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
        if (!finiteNonnegative(usage.cost[field])) return false;
      }
    }
  }
  return true;
}

function getFinalOutput(messages: Message[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const text = message.content.filter((part) => part.type === "text");
    if (text.length > 0) return text.map((part) => part.text).join("\n");
  }
  return "";
}

function getResultOutput(result: SingleResult): string {
  return result.output ?? getFinalOutput(result.messages);
}

// JSON byte accounting includes escaping and truncation notices.
function boundAnswer(text: string, bytes: number): { text: string; omittedChars: number } {
  if (Buffer.byteLength(JSON.stringify(text)) <= bytes) return { text, omittedChars: 0 };
  const notice = "\n[Parallel answer truncated to the shared output budget.]";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(text.slice(0, middle) + notice)) <= bytes) low = middle;
    else high = middle - 1;
  }
  if (low && /[\uD800-\uDBFF]/.test(text[low - 1])) low -= 1;
  return { text: text.slice(0, low) + notice, omittedChars: text.length - low };
}

function boundParallelDetails(results: SingleResult[], taskCount: number): void {
  // Keep a fair, independent answer share before evicting any history.
  for (const result of results) {
    if (result.output !== undefined) continue;
    const answer = getFinalOutput(result.messages);
    const bounded = boundAnswer(answer, Math.floor(1024 * 1024 / taskCount));
    result.output = bounded.text;
    let metadataChars = 0;
    for (const field of ["agent", "model", "requestedModel", "selectedModel", "observedModel", "errorMessage"] as const) {
      const value = result[field];
      if (value === undefined) continue;
      const limit = field === "errorMessage" ? 2048 : 512;
      metadataChars += Math.max(0, value.length - limit);
      result[field] = value.slice(0, limit);
    }
    const warnings = result.warnings.slice(0, 8).map(warning => warning.slice(0, 512));
    metadataChars += result.warnings.join("").length - warnings.join("").length;
    result.warnings = warnings;
    if (bounded.omittedChars || metadataChars) {
      result.omitted = { messages: 0, taskChars: 0, stderrBytes: 0, ...result.omitted,
        outputChars: bounded.omittedChars, metadataChars };
      result.warnings.push("Parallel result details truncated; see omitted counts and retained answer.");
    }
  }
  boundWorkflowDetails(results, "Parallel");
}

// Preview only bounded fields before cloning: never serialize retained history
// or arbitrary provider/tool metadata to construct an intermediate update.
function progressSnapshot(partial: ToolResult): ToolResult {
  const clip = (value: string | undefined) => value?.slice(0, 512);
  const results = partial.details.results.slice(-8).map((result): SingleResult => {
    let preview = "";
    for (const message of result.messages.slice(-8).reverse()) {
      if (message.role !== "assistant") continue;
      for (const part of message.content.slice(0, 16)) {
        if (part.type !== "text") continue;
        if (preview) preview += "\n";
        preview += part.text.slice(0, 2048 - preview.length);
        if (preview.length >= 2048) break;
      }
      if (preview) break;
    }
    return {
      agent: clip(result.agent)!, task: clip(result.task)!, exitCode: result.exitCode,
      messages: preview ? [{ role: "assistant", content: [{ type: "text", text: preview }] } as Message] : [],
      stderr: clip(result.stderr)!, warnings: [
        ...getNotices(result).warnings.slice(0, 3).map(warning => warning.slice(0, 256)),
        "Intermediate progress preview; complete details follow at completion.",
      ],
      usage: { ...result.usage }, model: clip(result.model), requestedModel: clip(result.requestedModel),
      selectedModel: clip(result.selectedModel), observedModel: clip(result.observedModel),
      stopReason: clip(result.stopReason), errorMessage: clip(result.errorMessage), step: result.step,
      omitted: result.omitted ? { ...result.omitted } : undefined,
      handoff: result.handoff ? { ...result.handoff } : undefined,
    };
  });
  const latest = results.at(-1);
  const text = partial.details.mode === "parallel" ? partial.content[0]?.text.slice(0, 2048) :
    latest ? combineTextWithWarnings(getFinalOutput(latest.messages) || "(running...)", latest.warnings) : "(running...)";
  return {
    content: [{ type: "text", text: text || "(running...)" }],
    details: {
      mode: partial.details.mode, agentsDir: clip(partial.details.agentsDir)!,
      diagnostics: partial.details.diagnostics?.slice(0, 4).map(warning => warning.slice(0, 256)), results,
    },
    isError: partial.isError,
  };
}

function getDisplayItems(messages: Message[]): DisplayItem[] {
  const items: DisplayItem[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "text") {
        items.push({ type: "text", text: part.text });
      } else if (part.type === "toolCall") {
        items.push({ type: "toolCall", name: part.name, args: (part.arguments ?? {}) as Record<string, unknown> });
      }
    }
  }
  return items;
}

function formatWarningsBlock(warnings: string[]): string {
  if (warnings.length === 0) return "";
  return `Warnings:\n${warnings.map((warning) => `- ${warning}`).join("\n")}`;
}

function combineTextWithWarnings(text: string, warnings: string[]): string {
  const warningsBlock = formatWarningsBlock(warnings);
  if (!warningsBlock) return text;
  return text ? `${warningsBlock}\n\n${text}` : warningsBlock;
}

function isSuccessful(result: SingleResult): boolean {
  return result.exitCode === 0 && result.stopReason === "stop" && !result.errorMessage;
}

/** Why a finished agent failed, for the terminal; undefined while it runs or after success. */
function getFailureReason(result: SingleResult): string | undefined {
  if (result.exitCode === -1 || isSuccessful(result)) return undefined;
  return result.errorMessage || result.stderr.trim() ||
    (result.exitCode ? `Agent exited with code ${result.exitCode}.` : "Agent did not complete its answer.");
}

/** Failure reason and warnings, naming a warning that is also the reason only once. */
function getNotices(result: SingleResult): { reason?: string; warnings: string[] } {
  const reason = getFailureReason(result);
  return { reason, warnings: result.warnings.filter((warning) => warning !== reason) };
}

/** Workers claim tasks in order, so the first unfinished ones are running and the others wait. */
function countUnfinished(results: SingleResult[]): { running: number; waiting: number } {
  const unfinished = results.filter((result) => result.exitCode === -1).length;
  const running = Math.min(MAX_CONCURRENCY, unfinished);
  return { running, waiting: unfinished - running };
}

function formatParallelProgress(results: SingleResult[]): string {
  const { running, waiting } = countUnfinished(results);
  return `${results.length - running - waiting}/${results.length} done, ${running} running${waiting ? `, ${waiting} waiting` : ""}`;
}

function getErrorText(result: SingleResult): string {
  const baseText = result.errorMessage || result.stderr || getResultOutput(result) || "(no output)";
  const warnings = result.warnings.filter((warning) => warning !== baseText);
  return combineTextWithWarnings(baseText, warnings);
}

function getSuccessText(result: SingleResult): string {
  return combineTextWithWarnings(getResultOutput(result) || "(no output)", result.warnings);
}

async function mapWithConcurrencyLimit<TInput, TOutput>(
  items: TInput[],
  concurrency: number,
  fn: (item: TInput, index: number) => Promise<TOutput>,
  signal: AbortSignal | undefined,
  onAborted: (item: TInput) => TOutput,
): Promise<TOutput[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<TOutput>(items.length);
  let nextIndex = 0;

  const workers = new Array(limit).fill(null).map(async () => {
    while (!signal?.aborted) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      results[current] = await fn(items[current], current);
    }
  });

  await Promise.all(workers);
  for (let i = nextIndex; i < items.length; i++) results[i] = onAborted(items[i]);
  return results;
}

function abortedResult(agent: string, task: string, step?: number): SingleResult {
  return {
    agent, task, step, exitCode: 1, stopReason: "aborted",
    errorMessage: "Agent workflow was aborted.", messages: [], stderr: "", warnings: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
  };
}

function isDirectory(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.X_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function writeAgentInputFiles(agentName: string, prompt: string, task: string, changes?: string): { dir: string; systemPromptPath: string; taskPath: string; changesPath?: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-workflow-"));
  const safeName = agentName.replace(/[^\w.-]+/g, "_");
  const systemPromptPath = path.join(tempDir, `prompt-${safeName}.md`);
  const taskPath = path.join(tempDir, "task.md");
  const changesPath = changes === undefined ? undefined : path.join(tempDir, "changes.md");
  try {
    fs.writeFileSync(systemPromptPath, prompt, { encoding: "utf-8", mode: 0o600 });
    fs.writeFileSync(taskPath, `Task: ${task}`, { encoding: "utf-8", mode: 0o600 });
    if (changesPath) fs.writeFileSync(changesPath, changes!, { encoding: "utf-8", mode: 0o600 });
  } catch (error) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new Error("Unable to create agent input files or remove their temporary directory.", {
        cause: new AggregateError([error, cleanupError]),
      });
    }
    throw new Error("Unable to create agent input files.", { cause: error });
  }
  return { dir: tempDir, systemPromptPath, taskPath, changesPath };
}

function truncatePreviousOutput(previousOutput: string, limit: number): string {
  if (previousOutput.length <= limit) return previousOutput;
  const notice = `[Previous agent workflow output truncated from ${previousOutput.length} to ${limit} characters.]\n\n`;
  if (limit <= notice.length) return clipText(previousOutput, limit);
  return notice + clipText(previousOutput, limit - notice.length);
}

async function runSingleAgent(
  defaultCwd: string,
  agents: AgentConfig[],
  availableModels: ModelRef[],
  currentModel: ModelRef | undefined,
  agentName: string,
  task: string,
  cwd: string | undefined,
  step: number | undefined,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdateCallback | undefined,
  makeDetails: (results: SingleResult[]) => AgentWorkflowDetails,
  abortAsResult = false,
): Promise<SingleResult> {
  if (signal?.aborted) {
    if (abortAsResult) return abortedResult(agentName, task, step);
    throw new Error("Agent workflow was aborted.");
  }
  const agent = agents.find((candidate) => candidate.name === agentName);

  if (!agent) {
    return {
      agent: agentName,
      task,
      exitCode: 1,
      messages: [],
      stderr: `Unknown agent: ${agentName}`,
      warnings: [],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
      step,
    };
  }

  const modelSelection = agent.name === "reviewer"
    ? resolveReviewerModel(agent.model, availableModels)
    : resolveAgentModel(agent.model, availableModels, currentModel);
  if (!modelSelection.resolvedModel) {
    return {
      agent: agent.name,
      task,
      exitCode: 1,
      messages: [],
      stderr: modelSelection.warning ?? "No authenticated Pi models are configured. Run /login or configure an API key.",
      warnings: modelSelection.warning ? [modelSelection.warning] : [],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
      requestedModel: agent.model,
      step,
    };
  }

  const args: string[] = [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-prompt-templates",
    "--no-skills",
    "--model",
    modelSelection.resolvedModel,
  ];
  if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

  let tempInputDir: string | null = null;
  let tempSystemPromptPath: string | null = null;
  let aborted = false;
  let completedAnswer = false;

  const currentResult: SingleResult = {
    agent: agent.name,
    task,
    exitCode: -1,
    messages: [],
    stderr: "",
    warnings: modelSelection.warning ? [modelSelection.warning] : [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
    model: modelSelection.resolvedModel,
    requestedModel: agent.model,
    selectedModel: modelSelection.resolvedModel,
    step,
  };

  const emitUpdate = (flush = false) => {
    if (!onUpdate) return;
    onUpdate({
      content: [{ type: "text", text: "(running...)" }],
      details: makeDetails([currentResult]),
    }, flush);
  };

  try {
    if (process.platform === "win32") {
      currentResult.exitCode = 1;
      currentResult.errorMessage = "Agent workflows require POSIX process groups; Windows is not supported.";
      return currentResult;
    }
    // spawn reports a missing working directory as if the pi executable were missing.
    const workingDir = path.resolve(defaultCwd, cwd ?? "");
    if (!isDirectory(workingDir)) {
      currentResult.exitCode = 1;
      currentResult.errorMessage = `Working directory is not an accessible directory: ${clipText(workingDir, 512)}${workingDir.includes(`${path.sep}~`) ? ' ("~" is not expanded; use an absolute path)' : ""}`;
      return currentResult;
    }
    // The reviewer has no shell, so the workflow reads the changes for it.
    const changes = agent.name === "reviewer" ? collectReviewChanges(workingDir) : undefined;
    if (changes?.warning) currentResult.warnings.push(changes.warning);
    const temp = writeAgentInputFiles(agent.name, agent.systemPrompt, task, changes?.text);
    tempInputDir = temp.dir;
    tempSystemPromptPath = temp.systemPromptPath;
    if (agent.systemPrompt.trim()) args.push("--append-system-prompt", tempSystemPromptPath);

    // Defensive guard at the spawn boundary; prompt preparation is synchronous.
    if (signal?.aborted) {
      if (abortAsResult) return abortedResult(agentName, task, step);
      throw new Error("Agent workflow was aborted.");
    }
    if (temp.changesPath) args.push(`@${temp.changesPath}`);
    args.push(`@${temp.taskPath}`);

    const exitCode = await new Promise<number>((resolve) => {
      const proc = spawn("pi", args, {
        cwd: workingDir,
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let buffer = "";
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let protocolError = false;
      let stderrTail = Buffer.alloc(0);
      let lineBytes = 0;
      let protocolBytes = 0;
      let protocolEvents = 0;
      let updateBytes = 0;
      let updateEvents = 0;
      let messageBytes = 0;
      const messageSizes: number[] = [];
      const warnOnce = (warning: string) => {
        if (!currentResult.warnings.includes(warning)) currentResult.warnings.push(warning);
      };
      const retainMessage = (message: Message) => {
        const size = Buffer.byteLength(JSON.stringify(message));
        currentResult.messages.push(message);
        messageSizes.push(size);
        messageBytes += size;
        while (messageBytes > MAX_MESSAGE_BYTES || currentResult.messages.length > MAX_MESSAGES) {
          messageBytes -= messageSizes.shift()!;
          currentResult.messages.shift();
          warnOnce("Earlier agent message details truncated (4 MiB / 256 messages).");
        }
      };
      let settled = false;
      let closed = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let closedCode = 1;
      let cleanupFailed = false;
      const signalGroup = (groupSignal: "SIGTERM" | "SIGKILL" | 0): boolean => {
        // detached:true creates a new group with the child's PID, never the host's.
        if (!proc.pid || proc.pid === process.pid) return false;
        try {
          process.kill(-proc.pid, groupSignal);
          return true;
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === "ESRCH") return false;
          // macOS answers EPERM while only not-yet-reaped zombies of the group
          // remain, so EPERM alone is no failure: the bounded confirmation after
          // SIGKILL decides, and an EPERM that persists there still fails closed.
          if (code !== "EPERM") {
            cleanupFailed = true;
            warnOnce("Unable to signal the owned agent process group.");
          }
          return true; // Still attempt bounded escalation when the group may exist.
        }
      };
      const cleanup = () => {
        if (killTimer) clearTimeout(killTimer);
        if (reprobeTimer) clearTimeout(reprobeTimer);
        signal?.removeEventListener("abort", killProc);
      };
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (cleanupFailed) currentResult.errorMessage = `${currentResult.errorMessage ? currentResult.errorMessage + " " : ""}Unable to retire the owned agent process group; cleanup could not be confirmed.`;
        resolve(cleanupFailed ? 1 : code);
      };
      const terminate = () => {
        if (settled || killTimer) return;
        signalGroup("SIGTERM");
        killTimer = setTimeout(() => {
          signalGroup("SIGKILL");
          let remainingChecks = 10;
          const confirm = () => {
            if (signalGroup(0) && remainingChecks-- > 0) {
              killTimer = setTimeout(confirm, 100);
              return;
            }
            if (signalGroup(0)) {
              cleanupFailed = true;
              warnOnce("Unable to signal the owned agent process group.");
            }
            killTimer = undefined;
            if (closed) finish(closedCode);
          };
          confirm();
        }, 5000);
      };
      // After exit/close: "gone", "alive", or "denied" (EPERM, which macOS also
      // answers while only not-yet-reaped zombies of the group remain).
      const probeGroup = (): "gone" | "alive" | "denied" => {
        if (!proc.pid || proc.pid === process.pid) return "gone";
        try {
          process.kill(-proc.pid, 0);
          return "alive";
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === "ESRCH") return "gone";
          if (code === "EPERM") return "denied";
          cleanupFailed = true;
          warnOnce("Unable to signal the owned agent process group.");
          return "alive";
        }
      };
      // Re-probe a denied group briefly before escalating: zombies are reaped
      // within milliseconds, so a successful run is not delayed by the five-second
      // grace. A group that stays denied gets the normal escalation and, if the
      // denial persists through confirmation, fails closed.
      let deniedChecks = 10;
      let reprobeTimer: ReturnType<typeof setTimeout> | undefined;
      const retireAfterExit = (onGone: () => void) => {
        if (settled || reprobeTimer) return;
        const state = probeGroup();
        if (state === "gone") { onGone(); return; }
        if (state === "denied" && !killTimer && deniedChecks-- > 0) {
          reprobeTimer = setTimeout(() => { reprobeTimer = undefined; retireAfterExit(onGone); }, 50);
          return;
        }
        terminate();
      };

      const killProc = () => {
        if (signal?.reason === PROGRESS_FAILURE) currentResult.errorMessage = PROGRESS_FAILURE.message;
        else aborted = true;
        terminate();
      };
      const failProtocol = (message: string) => {
        if (protocolError || signal?.reason === PROGRESS_FAILURE) return;
        protocolError = true;
        buffer = "";
        currentResult.errorMessage = message;
        terminate();
      };

      const processLine = (line: string, bytes: number) => {
        const blank = !line.trim();
        let event: unknown;
        try {
          if (!blank) event = JSON.parse(line);
        } catch {
          failProtocol("Agent protocol contains invalid JSON.");
          return;
        }

        if (isRecord(event) && (event.type === "message_update" || event.type === "tool_execution_update")) {
          updateBytes += bytes;
          if (updateBytes > MAX_UPDATE_BYTES || ++updateEvents > MAX_UPDATE_EVENTS) {
            failProtocol("Agent streaming update limit exceeded (8 GiB or 524,288 updates); retry with less command output or a shorter task.");
          }
          return;
        }
        protocolBytes += bytes;
        if (protocolBytes > MAX_PROTOCOL_BYTES) {
          failProtocol("Agent total protocol byte limit exceeded (64 MiB); retry with a shorter task.");
          return;
        }
        if (blank) return;
        if (++protocolEvents > MAX_PROTOCOL_EVENTS) {
          failProtocol("Agent total protocol event limit exceeded (65,536); retry with a shorter task.");
          return;
        }

        if (!isRecord(event)) return;
        if (event.type !== "message_end" && event.type !== "tool_result_end") return;
        // Pi reports its system prompt as a message; it is neither output nor usage.
        if (event.type === "message_end" && isRecord(event.message) && event.message.role === "system") return;
        if (!isConsumedMessage(event.message) ||
          (event.type === "tool_result_end" && event.message.role !== "toolResult")) {
          failProtocol("Agent protocol contains a malformed message.");
          return;
        }
        const message = event.message;

        if (event.type === "message_end") {
          if (message.role === "assistant") {
            const usage = message.usage;
            const nextUsage: UsageStats = {
              turns: currentResult.usage.turns + 1,
              input: currentResult.usage.input + (usage?.input ?? 0),
              output: currentResult.usage.output + (usage?.output ?? 0),
              cacheRead: currentResult.usage.cacheRead + (usage?.cacheRead ?? 0),
              cacheWrite: currentResult.usage.cacheWrite + (usage?.cacheWrite ?? 0),
              cost: currentResult.usage.cost + (usage?.cost.total ?? 0),
              contextTokens: usage?.totalTokens ?? currentResult.usage.contextTokens,
            };
            if (!Object.entries(nextUsage).every(([field, value]) =>
              field === "cost" ? Number.isFinite(value) : Number.isSafeInteger(value))) {
              failProtocol("Agent usage aggregate overflow; retry with a shorter task.");
              return;
            }
            currentResult.usage = nextUsage;
            if (message.model) {
              currentResult.observedModel = message.model;
              currentResult.model = message.model;
              const selected = modelSelection.resolvedModel!;
              if (message.model !== selected && message.model !== selected.slice(selected.indexOf("/") + 1)) {
                warnOnce("An assistant event reported a model different from the selected model; see model provenance.");
              }
            }
            completedAnswer = message.stopReason === "stop" && message.content.some(
              (part) => part.type === "text" && part.text.trim().length > 0,
            );
            currentResult.stopReason = message.stopReason;
            // Pi retries transient provider errors itself; a later answer supersedes them.
            currentResult.errorMessage = message.errorMessage;
          }
          retainMessage(message);
          if (message.role === "assistant" && completedAnswer && currentResult.messages.length === 0) {
            failProtocol("Agent answer exceeds the 4 MiB message limit; retry with a shorter task.");
            return;
          }
          emitUpdate();
        }

        if (event.type === "tool_result_end") {
          retainMessage(message);
          emitUpdate();
        }
      };

      proc.stdout.on("data", (chunk) => {
        if (protocolError || signal?.reason === PROGRESS_FAILURE) return;
        const bytes: Buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        let offset = 0;
        while (offset < bytes.length) {
          const newline = bytes.indexOf(10, offset);
          const end = newline === -1 ? bytes.length : newline;
          lineBytes += end - offset;
          if (lineBytes > MAX_PROTOCOL_LINE_BYTES) {
            failProtocol("Agent protocol line exceeds 16 MiB.");
            return;
          }
          try {
            buffer += decoder.decode(bytes.subarray(offset, end), { stream: newline === -1 });
          } catch {
            failProtocol("Agent protocol contains invalid UTF-8.");
            return;
          }
          if (newline !== -1) {
            processLine(buffer, lineBytes + 1);
            if (protocolError || signal?.reason === PROGRESS_FAILURE) return;
            buffer = "";
            lineBytes = 0;
          }
          offset = end + 1;
        }
      });

      proc.stderr.on("data", (chunk) => {
        const bytes: Buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        const totalBytes = stderrTail.length + bytes.length;
        stderrTail = bytes.length >= MAX_STDERR_BYTES
          ? Buffer.from(bytes.subarray(bytes.length - MAX_STDERR_BYTES))
          : Buffer.concat([stderrTail.subarray(Math.max(0, stderrTail.length - (MAX_STDERR_BYTES - bytes.length))), bytes]);
        if (totalBytes > MAX_STDERR_BYTES) warnOnce("Agent stderr truncated to its last 64 KiB.");

      });

      // exit can precede close when descendants inherited the output pipes.
      proc.on("exit", () => { retireAfterExit(() => { if (closed) finish(closedCode); }); });
      proc.on("close", (code, closeSignal) => {
        closed = true;
        let start = 0;
        while (start < stderrTail.length && (stderrTail[start] & 0xc0) === 0x80) start += 1;
        currentResult.stderr = stderrTail.subarray(start).toString("utf8");
        // Replacement characters for malformed bytes must also fit the rendered budget.
        const encodedStderr = Buffer.from(currentResult.stderr);
        if (encodedStderr.length > MAX_STDERR_BYTES) {
          let offset = encodedStderr.length - MAX_STDERR_BYTES;
          while ((encodedStderr[offset] & 0xc0) === 0x80) offset += 1;
          currentResult.stderr = encodedStderr.subarray(offset).toString("utf8");
          warnOnce("Agent stderr truncated to its last 64 KiB.");
        }
        if (!protocolError && signal?.reason !== PROGRESS_FAILURE) {
          try { buffer += decoder.decode(); }
          catch { failProtocol("Agent protocol contains incomplete UTF-8."); }
          if (!protocolError && lineBytes) processLine(buffer, lineBytes);
        }
        // Flush while the supervisor still owns this group, so observer failure
        // at EOF can terminate descendants before input-file cleanup.
        if (!protocolError) emitUpdate(true);
        if (closeSignal) {
          currentResult.errorMessage = `${currentResult.errorMessage ? currentResult.errorMessage + " " : ""}Agent subprocess terminated by ${closeSignal}. Output may be incomplete.`;
        } else if (code === null) {
          currentResult.errorMessage = `${currentResult.errorMessage ? currentResult.errorMessage + " " : ""}Agent subprocess closed without an exit code. Output may be incomplete.`;
        }
        // Pi reports the unknown model but not why the session knows it and the agent does not.
        if (code && currentResult.stderr.includes(`Model "${modelSelection.resolvedModel}" not found`)) {
          const configured = agent.model && modelSelection.warning ? ` The configured model ${agent.model} is unavailable, too.` : "";
          const reason = `Agents do not load Pi extensions, so they cannot use ${modelSelection.resolvedModel} if an extension registers it.${configured} Switch the session or the agent definition to a model from a built-in provider or models.json.`;
          currentResult.errorMessage ??= reason;
          // The fallback notice would contradict the failure. An earlier error keeps its place, so the reason is a warning, too.
          currentResult.warnings = [reason, ...currentResult.warnings.filter((warning) => warning !== modelSelection.warning)];
        }
        closedCode = protocolError || signal?.reason === PROGRESS_FAILURE || closeSignal ? 1 : (code ?? 1);
        // close can precede descendant exit when descendants redirected their pipes.
        retireAfterExit(() => finish(closedCode));
      });

      proc.on("error", (error) => {
        currentResult.errorMessage = error.message;
        // Spawn failures have no child to reap; running children still settle on close.
        if (proc.pid === undefined) finish(1);
      });

      if (signal?.aborted) killProc();
      else signal?.addEventListener("abort", killProc, { once: true });
    });

    currentResult.exitCode = exitCode;
    if (aborted) {
      if (!abortAsResult) throw new Error("Agent workflow was aborted.");
      currentResult.exitCode = 1;
      currentResult.stopReason = "aborted";
      currentResult.errorMessage = `Agent workflow was aborted.${currentResult.errorMessage ? " " + currentResult.errorMessage : ""}`;
    }
    if (currentResult.exitCode === 0 && !completedAnswer && !currentResult.errorMessage &&
        currentResult.stopReason !== "error" && currentResult.stopReason !== "aborted") {
      currentResult.exitCode = 1;
      currentResult.errorMessage = "Agent exited without a completed assistant answer (stop with nonblank text). Please retry the task.";
    }
    return currentResult;
  } catch (error) {
    if (!abortAsResult) throw error;
    if (signal?.aborted) return abortedResult(agentName, task, step);
    currentResult.exitCode = 1;
    currentResult.errorMessage = "Unable to prepare or start agent task. Check local configuration and temporary-directory access, then retry.";
    return currentResult;
  } finally {
    if (tempSystemPromptPath) {
      try {
        fs.unlinkSync(tempSystemPromptPath);
      } catch {
        // Ignore cleanup failures for temp prompt files.
      }
    }
    if (tempInputDir) {
      try {
        fs.rmSync(tempInputDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures for temp input directories.
      }
    }
  }
}

const TaskItem = Type.Object({
  agent: Type.String({ description: "Name of the bundled agent to invoke." }),
  task: Type.String({ description: "Task to delegate to the bundled agent." }),
  cwd: Type.Optional(Type.String({ description: "Working directory for this agent. Relative paths start at the top-level cwd, or at the session directory without one." })),
});

const AgentWorkflowParams = Type.Object({
  agent: Type.Optional(Type.String({ description: "Name of the bundled agent to invoke (single mode)." })),
  task: Type.Optional(Type.String({ description: "Task to delegate (single mode)." })),
  tasks: Type.Optional(Type.Array(TaskItem, { maxItems: MAX_PARALLEL_TASKS, description: "Up to 8 {agent, task} items for parallel execution." })),
  chain: Type.Optional(Type.Array(TaskItem, { maxItems: MAX_CHAIN_STEPS, description: "Up to 32 sequential {agent, task} steps. Use {previous} to insert prior output." })),
  cwd: Type.Optional(Type.String({ description: "Working directory for the agent, or the starting point for every task and chain step. Relative paths start at the session directory." })),
  mode: Type.Optional(StringEnum(["single", "parallel", "chain"] as const, { description: "Optional explicit mode for readability." })),
});

export default function agentWorkflowExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "agent_workflow",
    label: "Agent Workflow",
    description: "Run bundled specialist agent workflows with isolated context. Supports single, parallel, and chain modes.",
    promptSnippet: "Run bundled specialist agent workflows with isolated context.",
    promptGuidelines: [
      "Use the bundled implementer for implementation tasks that benefit from an isolated context window.",
      "Use the bundled reviewer for review tasks. It cannot run commands and receives the uncommitted changes of its working directory; to review commits, include their diff in the task.",
      "Use chain mode when a later agent should consume the previous agent's output via {previous}.",
    ],
    parameters: AgentWorkflowParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const progress = new AbortController();
      const deliverUpdate = onUpdate;
      signal = signal ? AbortSignal.any([signal, progress.signal]) : progress.signal;
      let pending: ToolResult | undefined;
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      const flushProgress = () => {
        if (progressTimer) clearTimeout(progressTimer);
        progressTimer = undefined;
        const partial = pending;
        pending = undefined;
        if (!partial || progress.signal.aborted) return;
        try {
          deliverUpdate!(structuredClone(progressSnapshot(partial)));
        }
        catch { progress.abort(PROGRESS_FAILURE); }
        if (!progress.signal.aborted) progressTimer = setTimeout(flushProgress, PROGRESS_INTERVAL_MS);
      };
      const workflowUpdate: OnUpdateCallback | undefined = deliverUpdate ? (partial, flush) => {
        if (progress.signal.aborted) return;
        pending = partial;
        if (flush || !progressTimer) flushProgress();
      } : undefined;
      const tooManyTasks = (params.tasks?.length ?? 0) > MAX_PARALLEL_TASKS;
      // Refuse cardinality before discovering definitions or walking submitted input.
      const discovery = tooManyTasks
        ? { agents: [], agentsDir: "", diagnostics: [] }
        : discoverBundledAgents();
      const agents = discovery.agents;
      const availableModels: ModelRef[] = ctx.modelRegistry.getAvailable().map((model) => ({
        provider: model.provider,
        id: model.id,
      }));
      const currentModel: ModelRef | undefined = ctx.model
        ? { provider: ctx.model.provider, id: ctx.model.id }
        : undefined;

      const hasChain = (params.chain?.length ?? 0) > 0;
      const hasTasks = (params.tasks?.length ?? 0) > 0;
      const hasSingle = Boolean(params.agent && params.task);
      const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

      const makeDetails = (mode: "single" | "parallel" | "chain") => (results: SingleResult[]): AgentWorkflowDetails => ({
        mode,
        agentsDir: discovery.agentsDir,
        diagnostics: discovery.diagnostics,
        results,
      });

      const toolContent = (text: string): ToolResult["content"] => [
        { type: "text", text: combineTextWithWarnings(text, discovery.diagnostics) },
      ];

      const invalidParameters = `Invalid parameters. Use exactly one mode: "agent" with "task", "tasks", or "chain". Available bundled agents: ${formatAgentList(agents)}`;

      const runWorkflow = async (): Promise<ToolResult> => {
        if (tooManyTasks) {
          return { isError: true, content: toolContent("Agent workflow exceeds the limit of 8 parallel tasks."),
            details: makeDetails("parallel")([]) };
        }

        if (modeCount !== 1) {
          return {
            isError: true,
            content: toolContent(invalidParameters),
            details: makeDetails("single")([]),
          };
        }

        if (hasChain && params.chain!.length > MAX_CHAIN_STEPS) {
          return { isError: true, content: toolContent("Agent workflow exceeds the limit of 32 chain steps."),
            details: makeDetails("chain")([]) };
        }

        // Admit the complete submitted workflow before creating any prompt files.
        // System prompts count once per invocation; prepared chain context has its
        // separate, existing 12,000-character allowance.
        const submitted = hasChain ? params.chain! : hasTasks ? params.tasks! : [{ agent: params.agent!, task: params.task!, cwd: undefined }];
        const submittedMode = hasChain ? "chain" : hasTasks ? "parallel" : "single";
        const workflowCwd = path.resolve(ctx.cwd, params.cwd ?? "");
        let inputBytes = Buffer.byteLength(params.cwd ?? "");
        for (const item of submitted) {
          if ([item.task, item.agent, item.cwd ?? "", params.cwd ?? ""].some(hasUnpairedSurrogate)) {
            return { isError: true, content: toolContent("Agent workflow input must be valid Unicode text."),
              details: makeDetails(submittedMode)([]) };
          }
          const taskBytes = Buffer.byteLength(item.task);
          inputBytes += taskBytes + Buffer.byteLength(agents.find(agent => agent.name === item.agent)?.systemPrompt ?? "");
          inputBytes += Buffer.byteLength(item.agent) + Buffer.byteLength(item.cwd ?? "");
          if (taskBytes > MAX_TASK_INPUT_BYTES || inputBytes > MAX_WORKFLOW_INPUT_BYTES) {
            return { isError: true, content: toolContent("Agent workflow input exceeds byte limit (1 MiB per task; 4 MiB total including system prompts and task labels)."),
              details: makeDetails(submittedMode)([]) };
          }
        }

        // Refuse an unapproved or unavailable reviewer model before any chain step or
        // parallel task creates prompt files or launches a child.
        const reviewer = agents.find(agent => agent.name === "reviewer");
        if ((hasChain || hasTasks) && submitted.some(item => item.agent === "reviewer")) {
          const selection = reviewer
            ? resolveReviewerModel(reviewer.model, availableModels)
            : { warning: `Bundled reviewer definition is unavailable; it must be discoverable and use ${REVIEWER_MODEL}.` };
          if (!selection.resolvedModel) {
            return { isError: true, content: toolContent(selection.warning ?? "Bundled reviewer model is unavailable."),
              details: makeDetails(hasChain ? "chain" : "parallel")([]) };
          }
        }

        if (params.chain && params.chain.length > 0) {
          const results: SingleResult[] = [];
          let previousOutput = "";

          for (let index = 0; index < params.chain.length; index += 1) {
            const step = params.chain[index];
            const placeholders = step.task.match(/\{previous\}/g)?.length ?? 0;
            const context = truncatePreviousOutput(previousOutput, Math.floor(MAX_CHAIN_CONTEXT_CHARS / Math.max(1, placeholders)));
            const handoff = { sourceChars: previousOutput.length, insertedChars: context.length * placeholders,
              truncated: placeholders > 0 && context.length < previousOutput.length };
            const taskWithContext = step.task.replace(/\{previous\}/g, () => context);
            const chainUpdate: OnUpdateCallback | undefined = workflowUpdate
              ? (partial, flush) => {
                  const current = partial.details?.results[0];
                  if (!current) return;
                  current.handoff = handoff;
                  workflowUpdate({
                    content: partial.content,
                    details: makeDetails("chain")([...results.slice(-7), current]),
                  }, flush);
                }
              : undefined;

            const result = await runSingleAgent(
              workflowCwd,
              agents,
              availableModels,
              currentModel,
              step.agent,
              taskWithContext,
              step.cwd,
              index + 1,
              signal,
              chainUpdate,
              makeDetails("chain"),
            );
            result.handoff = handoff;
            previousOutput = getResultOutput(result);
            results.push(result);
            boundWorkflowDetails(results, "Chain");

            const isError = !isSuccessful(result);
            if (isError) {
              return {
                content: toolContent(`Chain stopped at step ${index + 1} (${step.agent}): ${getErrorText(result)}`),
                details: makeDetails("chain")(results),
                isError: true,
              };
            }

          }

          return {
            // Read before detail eviction, which can drop the message holding the answer.
            content: toolContent(combineTextWithWarnings(previousOutput || "(no output)", results[results.length - 1].warnings)),
            details: makeDetails("chain")(results),
          };
        }

        if (params.tasks && params.tasks.length > 0) {
          const allResults: SingleResult[] = new Array(params.tasks.length).fill(null).map((_, index) => ({
            agent: params.tasks?.[index]?.agent ?? "unknown",
            task: params.tasks?.[index]?.task ?? "",
            exitCode: -1,
            messages: [],
            stderr: "",
            warnings: [],
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
          }));

          const emitParallelUpdate = (flush = false) => {
            if (!workflowUpdate) return;
            workflowUpdate({
              content: [{ type: "text", text: `Parallel: ${formatParallelProgress(allResults)}...` }],
              details: makeDetails("parallel")([...allResults]),
            }, flush);
          };

          const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (taskItem, index) => {
            const result = await runSingleAgent(
              workflowCwd,
              agents,
              availableModels,
              currentModel,
              taskItem.agent,
              taskItem.task,
              taskItem.cwd,
              undefined,
              signal,
              (partial, flush) => {
                const current = partial.details?.results[0];
                if (!current) return;
                allResults[index] = current;
                emitParallelUpdate(flush);
              },
              makeDetails("parallel"),
              true,
            );
            allResults[index] = result;
            boundParallelDetails(allResults.filter(item => item.exitCode !== -1), params.tasks!.length);
            emitParallelUpdate(true);
            // Completion updates can fail after this child has already closed.
            if (progress.signal.aborted) {
              result.exitCode = 1;
              result.errorMessage = PROGRESS_FAILURE.message;
            }
            return result;
          }, signal, (taskItem) => abortedResult(taskItem.agent, taskItem.task));

          boundParallelDetails(results, params.tasks.length);
          const successCount = results.filter(isSuccessful).length;
          const summaries = results.map((result) => {
            const isError = !isSuccessful(result);
            const resultText = isError ? result.errorMessage || getErrorText(result) : getSuccessText(result);
            const preview = resultText.length > 100 ? `${clipText(resultText, 100)}...` : resultText;
            return `[${result.agent}] ${isError ? "failed" : "completed"}: ${preview || "(no output)"}`;
          });

          return {
            isError: results.some((result) => !isSuccessful(result)) || undefined,
            content: toolContent(`Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n")}`),
            details: makeDetails("parallel")(results),
          };
        }

        if (params.agent && params.task) {
          const result = await runSingleAgent(
            workflowCwd,
            agents,
            availableModels,
            currentModel,
            params.agent,
            params.task,
            undefined,
            undefined,
            signal,
            workflowUpdate,
            makeDetails("single"),
          );
          const isError = !isSuccessful(result);
          if (isError) {
            return {
              content: toolContent(`Agent ${result.agent} failed: ${getErrorText(result)}`),
              details: makeDetails("single")([result]),
              isError: true,
            };
          }
          return {
            content: toolContent(getSuccessText(result)),
            details: makeDetails("single")([result]),
          };
        }

        return {
          content: toolContent(invalidParameters),
          details: makeDetails("single")([]),
        };
      };
      try {
        const result = await runWorkflow();
        if (progressTimer) clearTimeout(progressTimer);
        progressTimer = undefined;
        pending = undefined;
        if (deliverUpdate && !progress.signal.aborted) {
          try { deliverUpdate(structuredClone(result)); }
          catch {
            progress.abort(PROGRESS_FAILURE);
            result.isError = true;
            result.content = toolContent(PROGRESS_FAILURE.message);
            const last = result.details.results.at(-1);
            if (last) { last.exitCode = 1; last.errorMessage = PROGRESS_FAILURE.message; }
          }
        }
        return result;
      } finally {
        if (progressTimer) clearTimeout(progressTimer);
        pending = undefined;
      }
    },

    renderCall(args, theme) {
      if (Array.isArray(args.chain) && args.chain.length > 0) {
        let text = theme.fg("toolTitle", theme.bold("agent_workflow ")) + theme.fg("accent", `chain (${args.chain.length} steps)`);
        for (const [index, step] of args.chain.slice(0, 3).entries()) {
          const task = typeof step.task === "string" ? step.task.replace(/\{previous\}/g, "").trim() : "";
          const preview = task.length > 40 ? `${task.slice(0, 40)}...` : task;
          text += `\n  ${theme.fg("muted", `${index + 1}.`)} ${theme.fg("accent", displayText(String(step.agent ?? "...")))}${theme.fg("dim", displayText(` ${preview}`))}`;
        }
        if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
        return new Text(text, 0, 0);
      }

      if (Array.isArray(args.tasks) && args.tasks.length > 0) {
        let text = theme.fg("toolTitle", theme.bold("agent_workflow ")) + theme.fg("accent", `parallel (${args.tasks.length} tasks)`);
        for (const task of args.tasks.slice(0, 3)) {
          const preview = typeof task.task === "string" && task.task.length > 40 ? `${task.task.slice(0, 40)}...` : String(task.task ?? "...");
          text += `\n  ${theme.fg("accent", displayText(String(task.agent ?? "...")))}${theme.fg("dim", displayText(` ${preview}`))}`;
        }
        if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
        return new Text(text, 0, 0);
      }

      const agentName = String(args.agent ?? "...");
      const task = String(args.task ?? "...");
      const preview = task.length > 60 ? `${task.slice(0, 60)}...` : task;
      return new Text(
        theme.fg("toolTitle", theme.bold("agent_workflow ")) + theme.fg("accent", displayText(agentName)) + `\n  ${theme.fg("dim", displayText(preview))}`,
        0,
        0,
      );
    },

    renderResult(result, { expanded }, theme, context) {
      const details = result.details as AgentWorkflowDetails | undefined;
      if (!details || details.results.length === 0) {
        const first = result.content.find((item) => item.type === "text");
        return new Text(displayText(first?.text ?? "(no output)"), 0, 0);
      }

      const withDiagnostics = (component: Text | Container) => {
        if (!details.diagnostics?.length) return component;
        const container = new Container();
        container.addChild(new Text(theme.fg("warning", displayText(formatWarningsBlock(details.diagnostics))), 0, 0));
        container.addChild(component);
        return container;
      };

      const failureText = (reason: string) => {
        const lines = reason.split("\n");
        // An uncaught exception on stderr starts with source lines before its message.
        const start = Math.max(0, lines.findIndex((line) => /error:/i.test(line)));
        const preview = clipText(lines.slice(start, start + 3).join("\n"), 320);
        return theme.fg("error", displayText(`Error: ${expanded || preview === reason ? reason : `${preview}...`}`));
      };

      const markdownTheme = getMarkdownTheme();
      const aggregateUsage = (results: SingleResult[]) => results.reduce(
        (total, current) => ({
          input: total.input + current.usage.input,
          output: total.output + current.usage.output,
          cacheRead: total.cacheRead + current.usage.cacheRead,
          cacheWrite: total.cacheWrite + current.usage.cacheWrite,
          cost: total.cost + current.usage.cost,
          turns: total.turns + current.usage.turns,
        }),
        { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      );

      const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
        const itemsToShow = limit ? items.slice(-limit) : items;
        const skipped = limit && items.length > limit ? items.length - limit : 0;
        let text = "";
        if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
        for (const item of itemsToShow) {
          if (item.type === "text") {
            const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
            text += `${theme.fg("toolOutput", displayText(preview))}\n`;
          } else {
            text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
          }
        }
        return text.trimEnd();
      };

      if (details.mode === "single" && details.results.length === 1) {
        const single = details.results[0];
        const running = single.exitCode === -1;
        const isError = !running && !isSuccessful(single);
        const icon = running ? theme.fg("warning", "⏳") : isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
        const displayItems = getDisplayItems(single.messages);
        const finalOutput = getResultOutput(single);
        const { reason, warnings } = getNotices(single);

        if (expanded) {
          const container = new Container();
          let header = `${icon} ${theme.fg("toolTitle", theme.bold(displayText(single.agent)))}`;
          if (isError && single.stopReason) header += ` ${theme.fg("error", displayText(`[${single.stopReason}]`))}`;
          container.addChild(new Text(header, 0, 0));
          if (reason) container.addChild(new Text(failureText(reason), 0, 0));
          if (warnings.length > 0) container.addChild(new Text(theme.fg("warning", displayText(formatWarningsBlock(warnings))), 0, 0));
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
          container.addChild(new Text(theme.fg("dim", displayText(single.task)), 0, 0));
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
          for (const item of displayItems) {
            if (item.type === "toolCall") {
              container.addChild(new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)), 0, 0));
            }
          }
          if (finalOutput) {
            container.addChild(new Spacer(1));
            container.addChild(new Markdown(displayText(finalOutput.trim()), 0, 0, markdownTheme));
          }
          const usage = formatUsageStats(single.usage, single.model);
          if (usage) {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg("dim", displayText(usage)), 0, 0));
          }
          return withDiagnostics(container);
        }

        let text = `${icon} ${theme.fg("toolTitle", theme.bold(displayText(single.agent)))}`;
        if (reason) text += `\n${failureText(reason)}`;
        if (warnings.length > 0) text += `\n${theme.fg("warning", displayText(formatWarningsBlock(warnings)))}`;
        if (displayItems.length === 0) {
          text += `\n${theme.fg("muted", displayText(finalOutput || (running ? "(running...)" : "(no output)")))}`;
        } else {
          text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
        }
        const usage = formatUsageStats(single.usage, single.model);
        if (usage) text += `\n${theme.fg("dim", displayText(usage))}`;
        text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
        return withDiagnostics(new Text(text, 0, 0));
      }

      if (details.mode === "chain") {
        const successCount = details.results.filter(isSuccessful).length;
        const running = details.results.some((entry) => entry.exitCode === -1);
        const icon = running ? theme.fg("warning", "⏳") : successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");
        // Progress keeps only the latest steps, and a failed chain never reaches the later ones.
        const earlierSteps = (details.results[0].step ?? 1) - 1;
        const requestedSteps = (context?.args as { chain?: unknown[] } | undefined)?.chain?.length ?? 0;
        const stepCount = Math.max(requestedSteps, earlierSteps + details.results.length);
        let text = `${icon} ${theme.fg("toolTitle", theme.bold("chain "))}${theme.fg("accent", `${earlierSteps + successCount}/${stepCount} steps`)}`;
        if (earlierSteps) text += `\n${theme.fg("muted", `... ${earlierSteps} earlier steps`)}`;

        if (expanded) {
          const container = new Container();
          container.addChild(new Text(text, 0, 0));
          for (const entry of details.results) {
            const itemIcon = entry.exitCode === -1 ? theme.fg("warning", "⏳") : isSuccessful(entry) ? theme.fg("success", "✓") : theme.fg("error", "✗");
            const displayItems = getDisplayItems(entry.messages);
            const finalOutput = getResultOutput(entry);
            container.addChild(new Spacer(1));
            container.addChild(new Text(`${theme.fg("muted", `─── Step ${entry.step}: `)}${theme.fg("accent", displayText(entry.agent))} ${itemIcon}`, 0, 0));
            container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", displayText(entry.task)), 0, 0));
            const { reason, warnings } = getNotices(entry);
            if (reason) container.addChild(new Text(failureText(reason), 0, 0));
            if (warnings.length > 0) container.addChild(new Text(theme.fg("warning", displayText(formatWarningsBlock(warnings))), 0, 0));
            for (const item of displayItems) {
              if (item.type === "toolCall") container.addChild(new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)), 0, 0));
            }
            if (finalOutput) {
              container.addChild(new Spacer(1));
              container.addChild(new Markdown(displayText(finalOutput.trim()), 0, 0, markdownTheme));
            }
            const usage = formatUsageStats(entry.usage, entry.model);
            if (usage) container.addChild(new Text(theme.fg("dim", displayText(usage)), 0, 0));
          }
          const totalUsage = earlierSteps ? "" : formatUsageStats(aggregateUsage(details.results));
          if (totalUsage) {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg("dim", `Total: ${totalUsage}`), 0, 0));
          }
          return withDiagnostics(container);
        }

        for (const entry of details.results) {
          const itemIcon = entry.exitCode === -1 ? theme.fg("warning", "⏳") : isSuccessful(entry) ? theme.fg("success", "✓") : theme.fg("error", "✗");
          text += `\n\n${theme.fg("muted", `─── Step ${entry.step}: `)}${theme.fg("accent", displayText(entry.agent))} ${itemIcon}`;
          const { reason, warnings } = getNotices(entry);
          if (reason) text += `\n${failureText(reason)}`;
          if (warnings.length > 0) text += `\n${theme.fg("warning", displayText(formatWarningsBlock(warnings)))}`;
          const displayItems = getDisplayItems(entry.messages);
          text += `\n${displayItems.length === 0 ? theme.fg("muted", entry.exitCode === -1 ? "(running...)" : "(no output)") : renderDisplayItems(displayItems, 5)}`;
        }
        const totalUsage = earlierSteps ? "" : formatUsageStats(aggregateUsage(details.results));
        if (totalUsage) text += `\n\n${theme.fg("dim", `Total: ${totalUsage}`)}`;
        text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
        return withDiagnostics(new Text(text, 0, 0));
      }

      const { running } = countUnfinished(details.results);
      const successCount = details.results.filter(isSuccessful).length;
      const failureCount = details.results.filter((entry) => entry.exitCode !== -1 && !isSuccessful(entry)).length;
      const isRunning = running > 0;
      const icon = isRunning ? theme.fg("warning", "⏳") : failureCount > 0 ? theme.fg("warning", "◐") : theme.fg("success", "✓");
      const status = isRunning ? formatParallelProgress(details.results) : `${successCount}/${details.results.length} tasks`;

      if (expanded && !isRunning) {
        const container = new Container();
        container.addChild(new Text(`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`, 0, 0));
        for (const entry of details.results) {
          const itemIcon = entry.exitCode === -1 ? theme.fg("warning", "⏳") : isSuccessful(entry) ? theme.fg("success", "✓") : theme.fg("error", "✗");
          const displayItems = getDisplayItems(entry.messages);
          const finalOutput = getResultOutput(entry);
          container.addChild(new Spacer(1));
          container.addChild(new Text(`${theme.fg("muted", "─── ")}${theme.fg("accent", displayText(entry.agent))} ${itemIcon}`, 0, 0));
          container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", displayText(entry.task)), 0, 0));
          const { reason, warnings } = getNotices(entry);
          if (reason) container.addChild(new Text(failureText(reason), 0, 0));
          if (warnings.length > 0) container.addChild(new Text(theme.fg("warning", displayText(formatWarningsBlock(warnings))), 0, 0));
          for (const item of displayItems) {
            if (item.type === "toolCall") container.addChild(new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)), 0, 0));
          }
          if (finalOutput) {
            container.addChild(new Spacer(1));
            container.addChild(new Markdown(displayText(finalOutput.trim()), 0, 0, markdownTheme));
          }
          const usage = formatUsageStats(entry.usage, entry.model);
          if (usage) container.addChild(new Text(theme.fg("dim", displayText(usage)), 0, 0));
        }
        const totalUsage = formatUsageStats(aggregateUsage(details.results));
        if (totalUsage) {
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("dim", `Total: ${totalUsage}`), 0, 0));
        }
        return withDiagnostics(container);
      }

      let unfinished = 0;
      let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
      for (const entry of details.results) {
        const itemIcon = entry.exitCode === -1 ? theme.fg("warning", "⏳") : isSuccessful(entry) ? theme.fg("success", "✓") : theme.fg("error", "✗");
        const displayItems = getDisplayItems(entry.messages);
        text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", displayText(entry.agent))} ${itemIcon}`;
        const { reason, warnings } = getNotices(entry);
        if (reason) text += `\n${failureText(reason)}`;
        if (warnings.length > 0) text += `\n${theme.fg("warning", displayText(formatWarningsBlock(warnings)))}`;
        const waiting = entry.exitCode === -1 && ++unfinished > running;
        text += `\n${displayItems.length === 0 ? theme.fg("muted", waiting ? "(waiting...)" : entry.exitCode === -1 ? "(running...)" : "(no output)") : renderDisplayItems(displayItems, 5)}`;
      }
      if (!isRunning) {
        const totalUsage = formatUsageStats(aggregateUsage(details.results));
        if (totalUsage) text += `\n\n${theme.fg("dim", `Total: ${totalUsage}`)}`;
      }
      if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
      return withDiagnostics(new Text(text, 0, 0));
    },
  });
}



