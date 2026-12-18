#!/usr/bin/env node
/**
 * @file A stand-in for `codex app-server` in tests: Codex 0.178.0's JSON-RPC over stdio, shaped from
 * the protocol schema in .lightcode/spike/codex/schema (copies of the asserted shapes are under
 * test/fixtures/codex-schema). It answers initialize, account/read (--signed-out refuses auth),
 * model/list, thread/start/resume/read/list/fork/delete/archive, turn/start/interrupt/steer and
 * logs each incoming line to --log. A prompt's first word picks the turn's behaviour:
 *
 * - `hello` (default: "You said: ..."): a thought, a streamed reply, usage, and turn/completed;
 * - `rich`: reasoning, agent message, command execution, file change (with patchUpdated), MCP tool
 *   call, web search, plan update, usage and turn/completed;
 * - `ask-command`: a command item and item/commandExecution/requestApproval, then completion;
 * - `ask-file`: a fileChange item and item/fileChange/requestApproval, then completion;
 * - `ask-permissions` / `ask-input`: the permissions and requestUserInput server requests;
 * - `hang`: a long command whose approval waits for cancel or interrupt;
 * - `slow`: streams "Working…" and waits for turn/interrupt;
 * - `fail`: turn/completed with status failed and a turn error;
 * - `error`: an error notification (--retry makes willRetry true), then completion;
 * - `title`: thread/name/updated then completion; `warn`: warning and config/deprecation notices;
 * - `exit`: streams a delta then exits with code 3 mid-turn;
 * - `malformed`: writes a line that is not JSON, then completes.
 *
 * thread/list pages at --page-size (1 by default) over threads in the requested folder plus a
 * thread in another folder, so the bridge pages with nextCursor and filters by exact cwd.
 * thread/read (includeTurns) returns a turn with userMessage, reasoning, agentMessage,
 * commandExecution, fileChange, mcpToolCall and plan items. Server requests wait for the client's
 * response with the same id. Responses carry no jsonrpc field, as Codex's recorded exchange doesn't.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const args = process.argv.slice(2);
const valueOf = (flag) => {
  const at = args.indexOf(flag);
  return at >= 0 ? args[at + 1] ?? "" : "";
};
const logPath = valueOf("--log");
const signedOut = args.includes("--signed-out");
const retryError = args.includes("--retry");
const pageSizeArg = Number(valueOf("--page-size") || "1");
const pageSize = Number.isFinite(pageSizeArg) && pageSizeArg > 0 ? Math.floor(pageSizeArg) : 1;
const failExit = () => process.exit(3);

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const respond = (id, result) => send({ id, result });
const respondError = (id, code, message) => send({ id, error: { code, message } });
const notify = (method, params) => send({ method, params });

const nowSec = () => Math.floor(Date.now() / 1000);
let nextThread = 0;
let nextTurn = 0;
let nextServerRequest = 9000;
const threads = new Map();
const activeTurns = new Map();
const serverAnswers = new Map();

const threadOf = (id, cwd, extra = {}) => {
  const now = nowSec();
  return {
    id,
    environments: [],
    extra: null,
    sessionId: id,
    forkedFromId: null,
    attachedToThreadId: null,
    parentThreadId: null,
    preview: "",
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: "paginated",
    modelProvider: "openai",
    model: "gpt-6.3-astra",
    reasoningEffort: "low",
    createdAt: now,
    updatedAt: now,
    recencyAt: now,
    status: { type: "idle" },
    path: null,
    cwd,
    cliVersion: "0.178.0",
    originator: "lightcode",
    source: "appServer",
    canAcceptDirectInput: true,
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    daybreakEnabled: null,
    daybreakProgramPropagationEnrolled: null,
    turns: [],
    ...extra,
  };
};

const ensureThread = (id, cwd) => {
  let t = threads.get(id);
  if (t === undefined) {
    t = threadOf(id, cwd || process.cwd());
    threads.set(id, t);
  }
  return t;
};

const sandboxPolicy = (mode) => {
  if (mode === "danger-full-access") return { type: "dangerFullAccess" };
  if (mode === "read-only") return { type: "readOnly", networkAccess: false };
  return { type: "workspaceWrite", writableRoots: [process.cwd()], networkAccess: false, excludeTmpdirVar: false, excludeSlashTmp: false, excludeTmpdirEnvVar: false };
};

const modelList = () => {
  const effort = (reasoningEffort, description) => ({ reasoningEffort, description });
  const base = (id, displayName, isDefault, efforts, defaultReasoningEffort, extra = {}) => ({
    id,
    model: id,
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    displayName,
    description: displayName + " test model",
    modelSpecialty: null,
    hidden: false,
    supportedReasoningEfforts: efforts,
    defaultReasoningEffort,
    inputModalities: ["text"],
    supportsPersonality: false,
    multiAgentVersion: "v2",
    additionalSpeedTiers: [],
    serviceTiers: [],
    defaultServiceTier: null,
    availableAccessPrograms: null,
    isDefault,
    ...extra,
  });
  return [
    base("gpt-6.3-astra", "GPT-6.3-Astra", true, [effort("low", "Fast"), effort("medium", "Balanced"), effort("high", "Deep")], "low"),
    base("gpt-6.2-sol", "GPT-6.2-Sol", false, [effort("low", "Fast"), effort("high", "Deep")], "low"),
    base("hidden-model", "Hidden", false, [effort("low", "Fast")], "low", { hidden: true }),
  ];
};

const turnResponse = (id, status = "inProgress", error = null) => ({
  id,
  clientTurnId: null,
  rootTurnId: null,
  items: [],
  itemsView: "full",
  status,
  error,
  startedAt: nowSec(),
  completedAt: null,
  durationMs: null,
});

const request = (method, params, then) => {
  const id = nextServerRequest++;
  serverAnswers.set(id, then);
  send({ id, method, params });
};

const textBlock = (text) => ({ type: "content", content: { type: "text", text } });

const commandItem = (id, command, cwd, status = "inProgress", extra = {}) => ({
  type: "commandExecution",
  id,
  pluginId: null,
  scriptPath: null,
  command,
  cwd,
  processId: null,
  source: "agent",
  status,
  commandActions: [{ type: "unknown", command }],
  aggregatedOutput: null,
  exitCode: null,
  durationMs: null,
  ...extra,
});

const fileItem = (id, changes, status = "inProgress") => ({
  type: "fileChange",
  id,
  changes,
  status,
});

const mcpItem = (id, tool, args, status = "inProgress", extra = {}) => ({
  type: "mcpToolCall",
  id,
  server: "lightcode",
  environmentId: null,
  tool,
  status,
  arguments: args,
  appContext: null,
  mcpAppUi: null,
  pluginId: null,
  readOnlyHint: null,
  result: null,
  error: null,
  durationMs: null,
  ...extra,
});

const tokens = (total, input, output) => ({
  total: { totalTokens: total, inputTokens: input, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 },
  last: { totalTokens: total, inputTokens: input, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 },
  modelContextWindow: 200000,
});

const beginTurn = (threadId, turnId) => {
  const turn = {
    threadId,
    turnId,
    done: false,
    finish(status, error = null) {
      if (turn.done) return;
      turn.done = true;
      if (activeTurns.get(threadId) === turn) activeTurns.delete(threadId);
      notify("turn/completed", { threadId, turn: turnResponse(turnId, status, error) });
    },
  };
  activeTurns.set(threadId, turn);
  return turn;
};

const runTurn = (turn, thread, turnId, words, text) => {
  const threadId = thread.id;
  const cwd = thread.cwd || process.cwd();
  const first = words.trim().split(/\s+/)[0] || "";
  const itemStarted = (item) => notify("item/started", { item, threadId, turnId, startedAtMs: Date.now() });
  const itemCompleted = (item) => notify("item/completed", { item, threadId, turnId, completedAtMs: Date.now() });
  const delta = (itemId, value) => notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: value });

  if (first === "rich") {
    itemStarted({ type: "reasoning", id: "think-1", summary: [], content: [] });
    notify("item/reasoning/summaryTextDelta", { threadId, turnId, itemId: "think-1", delta: "Thinking", summaryIndex: 0 });
    notify("item/reasoning/summaryPartAdded", { threadId, turnId, itemId: "think-1", summaryIndex: 1 });
    notify("item/reasoning/summaryTextDelta", { threadId, turnId, itemId: "think-1", delta: "More thought", summaryIndex: 1 });
    itemCompleted({ type: "reasoning", id: "think-1", summary: ["Thinking", "More thought"], content: ["detail"] });

    itemStarted({ type: "agentMessage", id: "msg-1", text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    delta("msg-1", "All ");
    delta("msg-1", "done.");
    itemCompleted({ type: "agentMessage", id: "msg-1", text: "All done.", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });

    const path = cwd + "/a.txt";
    const cmd = commandItem("cmd-1", "echo hi", cwd);
    itemStarted(cmd);
    notify("item/commandExecution/outputDelta", { threadId, turnId, itemId: "cmd-1", delta: "hi\n" });
    itemCompleted({ ...cmd, status: "completed", aggregatedOutput: "hi\n", exitCode: 0, durationMs: 3 });

    const changes = [{ path, kind: { type: "update", move_path: null }, diff: "@@ -1,1 +1,1 @@\n-one\n+two" }];
    const file = fileItem("file-1", changes);
    itemStarted(file);
    notify("item/fileChange/patchUpdated", { threadId, turnId, itemId: "file-1", changes });
    itemCompleted({ ...file, status: "completed" });

    const mcp = mcpItem("mcp-1", "AskUser", { question: "Which?" });
    itemStarted(mcp);
    notify("item/mcpToolCall/progress", { threadId, turnId, itemId: "mcp-1", message: "asking" });
    itemCompleted({ ...mcp, status: "completed", result: { content: [{ type: "text", text: "answer" }], structuredContent: null, _meta: null }, durationMs: 2 });

    itemStarted({ type: "webSearch", id: "web-1", query: "codex docs", action: { type: "search", query: "codex docs", queries: null }, results: null });
    itemCompleted({ type: "webSearch", id: "web-1", query: "codex docs", action: { type: "search", query: "codex docs", queries: null }, results: null });

    notify("turn/plan/updated", {
      threadId,
      turnId,
      explanation: null,
      plan: [
        { step: "read code", status: "completed" },
        { step: "edit", status: "inProgress" },
        { step: "test", status: "pending" },
      ],
    });
    notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: tokens(120, 100, 20) });
    turn.finish("completed");
    return;
  }

  if (first === "ask-command") {
    const cmd = commandItem("cmd-ask", "rm -f important.txt", cwd);
    itemStarted(cmd);
    request(
      "item/commandExecution/requestApproval",
      {
        kind: "command",
        threadId,
        turnId,
        itemId: "cmd-ask",
        startedAtMs: Date.now(),
        environmentId: null,
        reason: "delete file",
        command: "rm -f important.txt",
        cwd,
        commandActions: [{ type: "unknown", command: "rm -f important.txt" }],
        availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
      },
      (result, error) => {
        if (turn.done) return;
        const decision = error !== undefined ? "cancel" : result && result.decision !== undefined ? result.decision : "cancel";
        const ok = decision === "accept" || decision === "acceptForSession";
        itemCompleted({ ...cmd, status: ok ? "completed" : "failed", aggregatedOutput: ok ? "removed" : "", exitCode: ok ? 0 : 1, durationMs: 1 });
        turn.finish("completed");
      },
    );
    return;
  }

  if (first === "ask-file") {
    const path = cwd + "/a.txt";
    const changes = [{ path, kind: { type: "update", move_path: null }, diff: "@@ -1,1 +1,1 @@\n-one\n+two" }];
    const file = fileItem("file-ask", changes);
    itemStarted(file);
    request(
      "item/fileChange/requestApproval",
      { threadId, turnId, itemId: "file-ask", startedAtMs: Date.now(), reason: "apply patch", grantRoot: null },
      (result, error) => {
        if (turn.done) return;
        const decision = error !== undefined ? "cancel" : result && result.decision !== undefined ? result.decision : "cancel";
        const ok = decision === "accept" || decision === "acceptForSession";
        itemCompleted({ ...file, status: ok ? "completed" : "declined" });
        turn.finish("completed");
      },
    );
    return;
  }

  if (first === "ask-permissions") {
    request(
      "item/permissions/requestApproval",
      {
        threadId,
        turnId,
        itemId: "perm-ask",
        environmentId: null,
        startedAtMs: Date.now(),
        cwd,
        reason: "extra access",
        permissions: { network: { enabled: true }, fileSystem: { read: [cwd], write: [], entries: [] } },
      },
      (_result, _error) => {
        if (!turn.done) turn.finish("completed");
      },
    );
    return;
  }

  if (first === "ask-input") {
    request(
      "item/tool/requestUserInput",
      {
        threadId,
        turnId,
        itemId: "input-ask",
        questions: [{ id: "color", header: "Color", question: "Which color?", isOther: false, isSecret: false, options: [{ label: "Red", description: "" }, { label: "Blue", description: "" }] }],
        isBlocking: true,
        autoResolutionMs: null,
      },
      (_result, _error) => {
        if (!turn.done) turn.finish("completed");
      },
    );
    return;
  }

  if (first === "hang") {
    const cmd = commandItem("cmd-hang", "sleep 30", cwd);
    itemStarted(cmd);
    request(
      "item/commandExecution/requestApproval",
      { kind: "command", threadId, turnId, itemId: "cmd-hang", startedAtMs: Date.now(), environmentId: null, reason: "long command", command: "sleep 30", cwd, commandActions: [], availableDecisions: ["accept", "acceptForSession", "decline", "cancel"] },
      (result, error) => {
        if (turn.done) return;
        const decision = error !== undefined ? "cancel" : result && result.decision !== undefined ? result.decision : "cancel";
        if (decision === "decline" || decision === "cancel") turn.finish("interrupted");
        else itemCompleted({ ...cmd, status: "completed", aggregatedOutput: "", exitCode: 0, durationMs: 1 });
        if (decision === "accept" || decision === "acceptForSession") turn.finish("completed");
      },
    );
    return;
  }

  if (first === "slow") {
    itemStarted({ type: "agentMessage", id: "msg-slow", text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    delta("msg-slow", "Working…");
    return;
  }

  if (first === "fail") {
    turn.finish("failed", { message: "model unavailable", codexErrorInfo: null, additionalDetails: null, misalignment: null });
    return;
  }

  if (first === "error") {
    notify("error", { error: { message: "temporary failure", codexErrorInfo: null, additionalDetails: null, misalignment: null }, willRetry: retryError, threadId, turnId });
    turn.finish("completed");
    return;
  }

  if (first === "title") {
    notify("thread/name/updated", { threadId, threadName: "Named by Codex" });
    itemStarted({ type: "agentMessage", id: "msg-title", text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    delta("msg-title", "Titled.");
    itemCompleted({ type: "agentMessage", id: "msg-title", text: "Titled.", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    turn.finish("completed");
    return;
  }

  if (first === "warn") {
    notify("warning", { threadId, message: "careful now" });
    notify("configWarning", { summary: "a config warning", details: "details here" });
    notify("deprecationNotice", { summary: "deprecated", details: "use something else" });
    itemStarted({ type: "agentMessage", id: "msg-warn", text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    delta("msg-warn", "Warned.");
    itemCompleted({ type: "agentMessage", id: "msg-warn", text: "Warned.", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    turn.finish("completed");
    return;
  }

  if (first === "exit") {
    itemStarted({ type: "agentMessage", id: "msg-exit", text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    delta("msg-exit", "Leaving.");
    setTimeout(failExit, 20);
    return;
  }

  if (first === "malformed") {
    process.stdout.write("this is not json\n");
    itemStarted({ type: "agentMessage", id: "msg-bad", text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    delta("msg-bad", "Recovered.");
    itemCompleted({ type: "agentMessage", id: "msg-bad", text: "Recovered.", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    turn.finish("completed");
    return;
  }

  if (first === "hello" || text.trim().length === 0) {
    itemStarted({ type: "reasoning", id: "think-h", summary: [], content: [] });
    notify("item/reasoning/summaryTextDelta", { threadId, turnId, itemId: "think-h", delta: "Thinking about it.", summaryIndex: 0 });
    itemCompleted({ type: "reasoning", id: "think-h", summary: ["Thinking about it."], content: [] });
    itemStarted({ type: "agentMessage", id: "msg-h", text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    delta("msg-h", "Hello, ");
    delta("msg-h", "world.");
    itemCompleted({ type: "agentMessage", id: "msg-h", text: "Hello, world.", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: tokens(15, 10, 5) });
    turn.finish("completed");
    return;
  }

  const reply = "You said: " + text;
  itemStarted({ type: "agentMessage", id: "msg-y", text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
  delta("msg-y", reply);
  itemCompleted({ type: "agentMessage", id: "msg-y", text: reply, phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
  turn.finish("completed");
};

const preloadedThreads = (cwd) => {
  const base = nowSec() - 1000;
  const list = [];
  // Two threads in the requested folder and one in another folder, all filtered by exact cwd.
  list.push(threadOf("past-1", cwd, { name: "An earlier session", preview: "earlier question", updatedAt: base + 20 }));
  list.push(threadOf("past-2", cwd, { name: null, preview: "second question\nmore", updatedAt: base + 10 }));
  list.push(threadOf("past-other", cwd + "-other", { name: "Other folder", preview: "elsewhere", updatedAt: base + 30 }));
  for (const t of threads.values()) list.push(t);
  return list;
};

const historyThread = (id, cwd) => {
  const path = (cwd || process.cwd()) + "/a.txt";
  const items = [
    { type: "userMessage", id: "u1", clientId: null, content: [{ type: "text", text: "earlier question", text_elements: [] }] },
    { type: "reasoning", id: "r1", summary: ["thought one", "thought two"], content: ["detail"] },
    { type: "agentMessage", id: "a1", text: "earlier answer", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null },
    commandItem("c1", "ls -1", cwd || process.cwd(), "completed", { aggregatedOutput: "a.txt\nb.txt", exitCode: 0, durationMs: 5 }),
    fileItem("f1", [{ path, kind: { type: "update", move_path: null }, diff: "@@ -1,1 +1,1 @@\n-one\n+two" }], "completed"),
    mcpItem("m1", "AskUser", { question: "q" }, "completed", { result: { content: [{ type: "text", text: "answer" }], structuredContent: null, _meta: null }, durationMs: 2 }),
    { type: "plan", id: "p1", text: "1. do it" },
  ];
  return threadOf(id, cwd || process.cwd(), {
    name: id === "past-1" ? "An earlier session" : null,
    preview: "earlier question",
    turns: [{ id: "turn-past", clientTurnId: null, rootTurnId: null, items, itemsView: "full", status: "completed", error: null, startedAt: nowSec() - 100, completedAt: nowSec() - 99, durationMs: 1 }],
  });
};

const handle = (m) => {
  if (logPath.length > 0) {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, JSON.stringify(m) + "\n");
  }
  if (m.method === undefined || m.method === null) {
    const then = serverAnswers.get(m.id);
    serverAnswers.delete(m.id);
    if (then !== undefined) then(m.result, m.error);
    return;
  }
  const p = m.params ?? {};
  if (m.method === "initialize") {
    respond(m.id, { userAgent: "codex/0.178.0 (Debian 12.0.0; x86_64) unknown (lightcode; 0.1.0)", codexHome: process.env.HOME ? process.env.HOME + "/.codex" : "/tmp/.codex", platformFamily: "unix", platformOs: "linux" });
  } else if (m.method === "initialized") {
    // Notification; no answer.
  } else if (m.method === "account/read") {
    if (signedOut) respond(m.id, { account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null });
    else respond(m.id, { account: { type: "chatgpt", email: "test@example.com", planType: "plus", workspaceName: null }, userId: "test-user", requiresOpenaiAuth: false, workspaceRouting: null });
  } else if (m.method === "model/list") {
    respond(m.id, { data: modelList(), nextCursor: null });
  } else if (m.method === "thread/start") {
    const cwd = typeof p.cwd === "string" && p.cwd.length > 0 ? p.cwd : process.cwd();
    const id = "thread-" + String(++nextThread);
    const model = typeof p.model === "string" && p.model.length > 0 ? p.model : "gpt-6.3-astra";
    const t = threadOf(id, cwd, { model, reasoningEffort: "low" });
    threads.set(id, t);
    respond(m.id, {
      thread: t,
      model,
      modelProvider: "openai",
      serviceTier: null,
      disabledPluginIds: [],
      cwd,
      runtimeWorkspaceRoots: [],
      instructionSources: [],
      approvalPolicy: p.approvalPolicy ?? "on-request",
      approvalsReviewer: p.approvalsReviewer ?? "user",
      sandbox: sandboxPolicy(p.sandbox),
      activePermissionProfile: null,
      reasoningEffort: "low",
      multiAgentMode: "explicitRequestOnly",
    });
  } else if (m.method === "thread/list") {
    const cwd = typeof p.cwd === "string" ? p.cwd : "";
    const all = preloadedThreads(cwd).filter((t) => t.cwd === cwd);
    // Deduplicate ids, newest updated_at first.
    const seen = new Set();
    const unique = [];
    for (const t of all.sort((a, b) => b.updatedAt - a.updatedAt)) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      unique.push(t);
    }
    const offset = typeof p.cursor === "string" && p.cursor.length > 0 ? Number(p.cursor) || 0 : 0;
    const page = unique.slice(offset, offset + pageSize);
    const next = offset + pageSize < unique.length ? String(offset + pageSize) : null;
    respond(m.id, { data: page, readStates: null, nextCursor: next, backwardsCursor: null });
  } else if (m.method === "thread/read") {
    const id = String(p.threadId ?? "");
    const stored = threads.get(id);
    const t = p.includeTurns === true ? historyThread(id, stored ? stored.cwd : process.cwd()) : stored ?? threadOf(id, process.cwd());
    if (p.includeTurns === true && stored !== undefined) t.name = stored.name ?? t.name;
    respond(m.id, { thread: t, readState: null });
  } else if (m.method === "thread/resume") {
    const id = String(p.threadId ?? "");
    const cwd = typeof p.cwd === "string" && p.cwd.length > 0 ? p.cwd : process.cwd();
    const stored = threads.get(id);
    const t = stored ?? threadOf(id, cwd, { name: id === "past-1" ? "An earlier session" : null, preview: "earlier question" });
    if (stored === undefined) threads.set(id, t);
    const model = typeof p.model === "string" && p.model.length > 0 ? p.model : t.model;
    respond(m.id, {
      thread: t,
      model,
      modelProvider: "openai",
      serviceTier: null,
      disabledPluginIds: [],
      cwd: t.cwd,
      runtimeWorkspaceRoots: [],
      instructionSources: [],
      approvalPolicy: p.approvalPolicy ?? "on-request",
      approvalsReviewer: p.approvalsReviewer ?? "user",
      sandbox: sandboxPolicy(p.sandbox),
      activePermissionProfile: null,
      reasoningEffort: t.reasoningEffort ?? "low",
      collaborationMode: { mode: "default", settings: { model, reasoning_effort: "low", developer_instructions: null } },
      multiAgentMode: "explicitRequestOnly",
      initialTurnsPage: null,
      turnsBackwardsCursor: null,
      itemsBackwardsCursor: null,
      itemsRevision: null,
    });
  } else if (m.method === "thread/fork") {
    const parentId = String(p.threadId ?? "");
    const parent = threads.get(parentId);
    const cwd = typeof p.cwd === "string" && p.cwd.length > 0 ? p.cwd : parent ? parent.cwd : process.cwd();
    const id = "fork-" + String(++nextThread);
    const model = typeof p.model === "string" && p.model.length > 0 ? p.model : parent ? parent.model : "gpt-6.3-astra";
    const t = threadOf(id, cwd, { model, forkedFromId: parentId, reasoningEffort: "low" });
    threads.set(id, t);
    respond(m.id, {
      thread: t,
      model,
      modelProvider: "openai",
      serviceTier: null,
      disabledPluginIds: [],
      cwd,
      runtimeWorkspaceRoots: [],
      instructionSources: [],
      approvalPolicy: p.approvalPolicy ?? "on-request",
      approvalsReviewer: p.approvalsReviewer ?? "user",
      sandbox: sandboxPolicy(p.sandbox),
      activePermissionProfile: null,
      reasoningEffort: "low",
      multiAgentMode: "explicitRequestOnly",
    });
  } else if (m.method === "thread/delete" || m.method === "thread/archive" || m.method === "thread/unarchive") {
    if (typeof p.threadId === "string") threads.delete(p.threadId);
    respond(m.id, {});
  } else if (m.method === "turn/start") {
    const threadId = String(p.threadId ?? "");
    const t = ensureThread(threadId, typeof p.cwd === "string" ? p.cwd : process.cwd());
    if (typeof p.model === "string" && p.model.length > 0) t.model = p.model;
    if (typeof p.effort === "string" && p.effort.length > 0) t.reasoningEffort = p.effort;
    const turnId = "turn-" + String(++nextTurn);
    respond(m.id, { turn: turnResponse(turnId, "inProgress") });
    const turn = beginTurn(threadId, turnId);
    const text = Array.isArray(p.input) ? p.input.filter((x) => x && x.type === "text").map((x) => String(x.text ?? "")).join(" ") : "";
    setTimeout(() => {
      if (!turn.done) runTurn(turn, t, turnId, text, text);
    }, 0);
  } else if (m.method === "turn/interrupt") {
    const threadId = String(p.threadId ?? "");
    respond(m.id, {});
    const turn = activeTurns.get(threadId);
    if (turn !== undefined) turn.finish("interrupted");
  } else if (m.method === "turn/steer") {
    respondError(m.id, -32601, "turn/steer is not supported");
  } else if (m.id !== undefined && m.id !== null) {
    respondError(m.id, -32601, "no method " + m.method);
  }
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (line.length === 0) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    handle(m);
  }
});
process.stdin.on("end", () => process.exit(0));
