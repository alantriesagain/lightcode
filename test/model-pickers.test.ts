// ffi: @lightstart/plugins/native/ffi.json
// The model pickers list what each agent has: Claude Code's models, asked of the CLI with the
// `initialize` request (a stand-in program answers here), land in the select while it is open, are
// kept for the next start and give each model its own efforts, while a name it does not list is
// still taken; a Task target's models come from its agent's "models" command, grouped by provider
// and searched by name, with the efforts of the model chosen; and a choice for a target outlives a
// session the acp plugin notes in the same state.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoStateFile } from "@lightstart/kernel/settings.ts";
import { JsBand } from "@lightstart/harness/runtime/views.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { until } from "./support/until.ts";
import { KeyEvent } from "@lightstart/light/native/tui";
import type { Line } from "@lightstart/light/native/tui/lines.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const textOf = (l: Line): string => l.runs.map((r) => r.text).join("").replace(/\s+$/, "");

const CLAUDE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(process.env.ASKED_LOG, process.argv.slice(2).join(" ") + "\\n");
const all = ["low", "medium", "high", "xhigh", "max"];
const models = [
  { value: "default", displayName: "Default (recommended)", supportsEffort: true, supportedEffortLevels: all },
  { value: "opus", displayName: "Opus 5.6", supportsEffort: true, supportedEffortLevels: all },
  { value: "sonnet", displayName: "Sonnet 5.6", supportsEffort: true, supportedEffortLevels: all },
  { value: "claude-opus-4-6", displayName: "Opus 4.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "max"] },
  { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5" },
];
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type !== "control_request" || m.request.subtype !== "initialize") process.exit(3);
  console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { models } } }));
}).on("close", () => process.exit(0));
`;

/** As `opencode models --verbose` prints them: the id, then what it knows of the model. */
const LISTED = `import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "asked\\n");
const model = (id, name, variants) => console.log(id + "\\n" + JSON.stringify({ id: id.split("/")[1], providerID: id.split("/")[0], name, cost: { input: 1 }, variants: Object.fromEntries(variants.map((v) => [v, { reasoningEffort: v }])) }, null, 2));
model("maker/deep-flash", "Deep Flash", ["low", "high"]);
model("maker/deep-pro", "Deep Pro", ["high", "max"]);
model("zen/big-pickle", "Big Pickle", []);
model("zen/deep-flash", "Deep Flash (Zen)", ["low"]);
`;

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-pickers-"));
  const claude = join(folder, "claude.mjs");
  const listed = join(folder, "listed.mjs");
  const asked = join(folder, "asked.txt");
  const commands = join(folder, "commands.txt");
  writeFileSync(claude, CLAUDE);
  chmodSync(claude, 0o755);
  writeFileSync(listed, LISTED);
  const lines = (path: string): number => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").length : 0);
  process.env.ASKED_LOG = asked;
  process.env.LIGHTCODE_CLAUDE_TEST_MODELS = claude;

  const state = new NoStateFile();
  const open = (plugins: string): Promise<Lightcode> => openLightcode({ folder, state, plugins: JSON.parse(plugins) });
  const rows = (w: Lightcode): string[] => {
    for (const b of w.host.screen.band) if (b.id === "status" && b.view instanceof JsBand) return b.view.lines(175).map(textOf);
    return [];
  };
  /** Press the status table where `text` stands. */
  const press = (w: Lightcode, text: string): void => {
    const at = rows(w).findIndex((r) => r.includes(text));
    for (const b of w.host.screen.band) if (at >= 0 && b.id === "status" && b.view instanceof JsBand) b.view.pressAt(at, rows(w)[at].lastIndexOf(text) + 1);
  };
  const labels = (w: Lightcode): string[] => (w.host.screen.chooser !== null ? w.host.screen.chooser.labels() : []);
  const said = (w: Lightcode): string => w.host.screen.message.peek();

  let w = await open('{"models":{"list":["opus[1m]","fable[1m]"]}}');
  press(w, "Opus 1M");
  eq("the select opens at once with the config's models", labels(w).join(" | "), "opus[1m] now | fable[1m] F5");
  await until(() => labels(w).length > 2);
  eq("Claude Code's list lands in it: the current one, the favorites, then its own order", labels(w).join(" | "), "opus[1m] now · Opus 5.6 1M | fable[1m] F5 | opus Opus 5.6 | sonnet Sonnet 5.6 | claude-opus-4-6 Opus 4.6 | claude-haiku-4-5-20251001 Haiku 4.5");
  const how = readFileSync(asked, "utf8");
  ok("it was asked without a session, hooks or MCP servers", how.includes("--no-session-persistence") && how.includes("--strict-mcp-config") && how.includes('"disableAllHooks":true'));
  const chooser = w.host.screen.chooser;
  if (chooser !== null) {
    for (const c of "4.6 opus") chooser.key(new KeyEvent("char", c, false, false, false));
    chooser.key(new KeyEvent("enter", "", false, false, false));
  }
  await until(() => w.host.conversation.modelName === "claude-opus-4-6");
  ok("searched by its name, words in any order, and chosen", true);
  w.host.roles.chat.submit("/effort xhigh");
  ok("the efforts are the model's own: 4.6 has no xhigh", said(w).startsWith("effort is one of low, medium, high, max"));
  w.host.roles.chat.submit("/effort high");
  ok("one it has is taken and shown", said(w) === "effort high" && rows(w)[0].includes("· high"));
  w.host.roles.chat.submit("/model claude-haiku-4-5-20251001");
  ok("a model that takes no effort shows none", rows(w)[0].includes("Haiku 4.5") && !rows(w)[0].includes("high"));
  w.host.roles.chat.submit("/effort low");
  eq("and has none to choose", said(w), "Claude has no effort to choose");
  w.host.roles.chat.submit("/model some-model-9");
  eq("a name it does not list is still taken", w.host.conversation.modelName, "some-model-9");
  w.host.roles.chat.submit("/model opus[1m]");
  w.host.roles.chat.submit("/effort xhigh");
  eq("a window's variant has its model's efforts", said(w), "effort xhigh");
  press(w, "same model");
  ok("the subagents' select lists them too", labels(w).some((l) => l.startsWith("same model") && l.includes("now")) && labels(w).includes("claude-opus-4-6 Opus 4.6") && labels(w).includes("fable[1m]"));
  w.host.screen.chooser?.cancel();
  closeLightcode(w);

  w = await open('{"models":{"list":["opus[1m]","fable[1m]"]}}');
  press(w, "Opus 1M");
  ok("the next start opens with the list kept", labels(w).includes("claude-opus-4-6 Opus 4.6"));
  eq("and does not ask again within the hour", String(lines(asked)), "1");
  w.host.screen.chooser?.cancel();
  closeLightcode(w);

  // A Task target on another agent than the main one.
  const target = JSON.stringify({
    models: { agents: { other: ["maker/deep-pro"] } },
    acp: {
      agents: { other: { name: "Other", command: ["node", join(process.cwd(), "test/fake-acp.mjs")], models: ["node", listed, commands] } },
      tasks: { replaceClaudeSubagents: true, targets: { deep: { agent: "other", model: "maker/deep-flash", effort: "low" } } },
    },
  });
  w = await open(target);
  await until(() => rows(w).join("|").includes("deep-flash"));
  press(w, "deep-flash");
  eq("a target's select opens with its model and the favorites", labels(w).join(" | "), "maker/deep-flash now | maker/deep-pro favorite");
  await until(() => labels(w).length > 2);
  eq("then all its agent has", labels(w).join(" | "), "maker/deep-flash now · Deep Flash | maker/deep-pro favorite · Deep Pro | zen/big-pickle Big Pickle | zen/deep-flash Deep Flash (Zen)");
  w.host.screen.chooser?.pick("maker/deep-pro");
  await until(() => rows(w).join("|").includes("deep-pro"));
  ok("an effort the new model does not take is not shown", !rows(w)[1].includes("· low"));
  press(w, "deep-pro");
  w.host.screen.chooser?.pick("zen/deep-flash");
  await until(() => rows(w)[1].includes("deep-flash"));
  press(w, "deep-flash");
  eq("grouped under a heading by provider once several are left", labels(w).join(" | "), "zen/deep-flash now · Deep Flash (Zen) | maker/deep-pro favorite · Deep Pro | maker | maker/deep-flash Deep Flash | zen | zen/big-pickle Big Pickle");
  w.host.screen.chooser?.pick("maker/deep-flash");
  await until(() => rows(w)[1].includes("· low"));
  press(w, "low");
  eq("the efforts are the model's", labels(w).join(" | "), "low now | high");
  w.host.screen.chooser?.pick("high");
  await until(() => rows(w)[1].includes("· high"));
  eq("its agent was asked once", String(lines(commands)), "1");
  closeLightcode(w);

  // The acp plugin keeps the sessions it made in the same state: a target's choice stays.
  w = await openLightcode({ folder, state, plugins: JSON.parse(target), before: (app: Lightcode) => void (app.host.session.agentId.value = "other") });
  const c = w.host.conversation;
  c.prepare();
  await until(() => c.info.modelId.length > 0);
  closeLightcode(w);
  const kept = JSON.stringify(w.host.kernel.settings.state("acp"));
  ok("the target's choice outlives a session noted beside it", kept.includes('"effort":"high"') && kept.includes('"fresh"'));

  delete process.env.LIGHTCODE_CLAUDE_TEST_MODELS;
  delete process.env.ASKED_LOG;
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
