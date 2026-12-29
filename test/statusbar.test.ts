// ffi: @lightstart/plugins/native/ffi.json
// The status tables (the status JS plugin) through the app, on a recorded session: the default
// table under the chat (the session, its limits, what is happening now, and who is running at the
// right), its right block lined up across rows, both models and efforts kept at narrow widths,
// the narrow-bar drops in order, the message replacing the tool counts, the cache misses only when
// there are some; the tools strip under the tools column; custom layouts from config.json; presses
// on each segment (main model, effort and mode, the subagents label, model and effort, a target's
// model and effort, the session title); each /subagents choice, two targets, no targets, a main
// agent that is not Claude Code; old defaults migrating and custom lines still drawn; command cells.
import { readFileSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsBand } from "@lightstart/harness/runtime/views.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { Line, Run } from "@lightstart/light/native/tui/lines.ts";
import { palette } from "@lightstart/tui/palette.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "./support/until.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });
const textOf = (l: Line): string => l.runs.map((r) => r.text).join("").replace(/\s+$/, "");
const styled = (runs: Run[]): string => runs.map((r) => (r.fg.length > 0 || r.bold ? "[" + r.fg + (r.bold ? "b" : "") + (r.bg.length > 0 ? "/" + r.bg : "") + "]" : "") + r.text).join("");
/** Where a row's column rules are. */
const rules = (row: string): string => {
  const at: number[] = [];
  for (let i = 0; i < row.length; i++) if (row.charAt(i) === "│") at.push(i);
  return at.join(",");
};
const lastRule = (row: string): number => {
  const r = rules(row).split(",");
  return Number(r[r.length - 1] ?? -1);
};

interface Frame {
  dir?: unknown;
  raw?: unknown;
}

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "demo-"));
  /** lightcode with `config`, a recorded session fed to it, and the session's status filled in. */
  const make = async (config: string): Promise<Lightcode> => {
    const w = await openLightcode({ folder, plugins: JSON.parse(config) });
    const c = w.host.conversation;
    for (const line of readFileSync(join(process.cwd(), "test", "fixtures", "edit.ndjson"), "utf8").split("\n")) {
      if (line.length === 0) continue;
      const f = JSON.parse(line) as Frame;
      if (f.dir === "out" && typeof f.raw === "string") c.receive(f.raw);
    }
    c.title = "List file edits";
    c.effort = "low";
    w.host.conversation.changed();
    c.info.branch = "main";
    c.info.costUsd = 0.0181;
    c.info.activity = "Bash npm test";
    c.info.reads = 1;
    c.info.writes = 0;
    c.info.execs = 25;
    c.info.agents = 2;
    // Task is offered once lightcode's tool server answers.
    if (config.includes('"tasks"')) await until(() => !draw(w, 175).join("|").includes("same model") && !draw(w, 175).join("|").includes("subagents Claude's own"));
    return w;
  };
  const bandOf = (w: Lightcode, id = "status"): JsBand | null => {
    for (const b of w.host.screen.band) if (b.id === id && b.view instanceof JsBand) return b.view;
    return null;
  };
  const draw = (w: Lightcode, width: number, id = "status"): string[] => {
    const b = bandOf(w, id);
    return b !== null ? b.lines(width).map(textOf) : [];
  };

  let w = await make("{}");
  const table = draw(w, 164);
  eq("the default table: three rows", String(table.length), "3");
  ok("row 1: the folder and branch, the context, the title, and the main model, effort and approval mode", table[0].startsWith(" ◆ demo-") && table[0].includes(" · main") && table[0].includes("│ ctx ▰▱▱▱▱▱▱▱  10% 21k/200k") && table[0].includes("│ List file edits ▾") && table[0].includes("│ main       Haiku 4.5 · low · bypass"));
  ok("row 2: time, cost and thinking, the 5h limit, the activity, and the subagents model and effort", table[1].startsWith(" 0s · $0.02 · think 267") && table[1].includes("│ 5h  ") && table[1].includes("5% ↻") && table[1].includes("│ ↳ Bash npm test") && table[1].includes("│ subagents  same model · low"));
  ok("row 3: the cache and week limit, the tool counts in words, and an empty right block still ruled", table[2].startsWith(" cache ● ") && table[2].includes(" · 92% hit") && !table[2].includes("miss") && table[2].includes("│ wk  ▰▰▰▰▰▱▱▱  65% ↻") && table[2].includes("│ 1 read · 25 commands · 2 agents") && table[2].endsWith("│"));
  ok("the right block lines up: the rules are at the same places in every row", rules(table[0]) === rules(table[1]) && rules(table[1]) === rules(table[2]));
  ok("the labels main and subagents start at the same edge and pad their content to the same column", table[0].indexOf("main       Haiku 4.5") >= 0 && table[0].indexOf("main       Haiku 4.5") === table[1].indexOf("subagents") && table[0].indexOf("Haiku 4.5") === table[1].indexOf("same model"));
  ok("the context and limit meters stack", [table[0].indexOf("▰"), table[1].indexOf("▱"), table[2].indexOf("▰")].every((x) => x === table[0].indexOf("▰")));
  ok("no tools strip by default: the table above already spans it", bandOf(w, "tools-status") === null);

  // Narrow bars: both models and efforts stay, the right block stays lined up, no row overflows.
  for (const width of [175, 120, 90, 60]) {
    const rows = draw(w, width);
    const right = rows.map(lastRule);
    ok("at " + String(width) + " cells: three rows, both efforts present, right block lined up, nothing wider than the bar", rows.length === 3 && rows[0].includes("low") && rows[1].includes("low") && right[0] === right[1] && right[1] === right[2] && rows.every((r) => r.length <= width));
  }
  const narrow = draw(w, 120);
  ok("narrow at 120: cache and thinking are dropped first", !narrow.join("|").includes("cache") && !narrow.join("|").includes("think "));
  const narrower = draw(w, 90);
  ok("narrow at 90: the limits column is dropped", !narrower.join("|").includes("ctx ") && !narrower.join("|").includes("5h ") && !narrower.join("|").includes("wk "));
  const narrowest = draw(w, 60);
  ok("narrow at 60: the session column is dropped, the models and efforts remain", !narrowest.join("|").includes("demo-") && narrowest[0].includes("main") && narrowest[0].includes("low") && narrowest[1].includes("subagents") && narrowest[1].includes("low"));

  w.host.screen.tell("saved");
  const withMessage = draw(w, 164);
  ok("a message replaces the counts in the third row's middle cell", withMessage[2].includes("saved") && !withMessage.join("|").includes("commands"));
  const said = "a message longer than the middle column, to its last word";
  w.host.screen.tell(said);
  ok("a message too long for the middle column runs into the empty right block", draw(w, 120)[2].endsWith("its last word"));
  w.host.conversation.changed();
  w.host.conversation.info.title = "A title far longer than the room the bar has left for it at this width";
  const clipped = draw(w, 74);
  ok("a long middle cell is clipped with an ellipsis before the right block", clipped[0].includes("…") && clipped[0].includes("main") && clipped[1].includes("subagents") && clipped.every((r) => r.length <= 74));
  closeLightcode(w);

  w = await make("{}");
  w.host.conversation.info.title = "";
  const noSession = draw(w, 164);
  ok("no session: the title cell still draws, as a muted placeholder with its caret", noSession[0].includes("│ New session ▾"));
  const placeholder = bandOf(w);
  if (placeholder !== null) placeholder.pressAt(0, noSession[0].indexOf("New session") + 2);
  ok("a press on the placeholder opens the Sessions dropdown", w.host.screen.chooser !== null);
  const sessions = w.host.screen.chooser;
  const rows = sessions !== null ? sessions.labels() : [];
  ok("a folder with no sessions says so on the New session row", rows[0] !== undefined && rows[0].startsWith("New session") && rows[0].includes("no sessions in this folder yet"));
  sessions?.cancel();
  closeLightcode(w);

  w = await make('{"status": {"toolsLines": [[["activity"]], [["tools"]], [["thinking"]]]}}');
  eq("a configured tools strip under the tools column: the running tool, its calls in words, its thinking", draw(w, 60, "tools-status").join(" | "), " ↳ Bash npm test |  1 read · 25 commands · 2 agents |  think 267");
  const info = w.host.conversation.info;
  info.activity = "thinking";
  info.activitySince = Date.now() - 3200;
  ok("while Claude thinks the activity cell says so, and for how long", draw(w, 60, "tools-status")[0] === " ✻ thinking… 3s");
  info.activitySince = 0;
  info.activity = "compacting";
  ok("and while Claude Code compacts the conversation", draw(w, 60, "tools-status")[0] === " ✻ compacting…");
  info.activity = "";
  eq("nothing running: an empty row", draw(w, 60, "tools-status")[0], "");
  closeLightcode(w);

  w = await make('{"status": {"separator": " │ ", "lines": [["cost", "model"], [{"segment": "calls", "fg": "#ff0000", "label": "n"}, "spacer", "nope"]]}}');
  const custom = draw(w, 100);
  eq("a custom layout: its order and separator", custom[0], " $0.02 │ Haiku 4.5");
  ok("a label, the spacer, an unknown name shown as ?name", custom[1].startsWith(" n 2 calls") && custom[1].includes("│ ?nope") && custom[1].endsWith("?nope"));
  const b = bandOf(w);
  const recolored = b !== null ? b.lines(100)[1].runs.filter((r) => r.text === "2" || r.text === " calls") : [];
  ok("a segment recolored", recolored.length === 2 && recolored.every((r) => r.fg === "#ff0000"));
  closeLightcode(w);
  w = await make('{"status": {"lines": [["cost", "activity"], ["cost", "calls"]]}}');
  w.host.conversation.info.activity = "";
  const quiet = draw(w, 84);
  eq("an empty last cell leaves no dangling rule", quiet[0] + " /" + quiet[1], " $0.02 / $0.02 │ 2 calls");
  closeLightcode(w);
  w = await make('{"status": {"lines": [["queued", "cost", "title"], ["queued", "calls", "note"]]}}');
  eq("a column blank in every row is left out", draw(w, 84).map((l) => l.replace(/ +$/, "")).join(" / ").replace(/│ [^/]*$/, "│ note"), " $0.02   │ List file edits ▾ /  2 calls │ note");
  closeLightcode(w);
  w = await make('{"status": {"lines": [[["cost", "calls", "queued"]], [{"segment": "cost", "fg": "salmon"}]]}}');
  const listed = draw(w, 84);
  eq("a list cell joins its segments", listed[0], " $0.02 · 2 calls");
  const salmon = bandOf(w);
  ok("an unknown color is ignored, not fatal", salmon !== null && salmon.lines(84)[1].runs.every((r) => r.fg !== "salmon"));
  closeLightcode(w);

  // Presses on the main rows: the model and effort open their own Selects, the mode toggles plan.
  w = await make("{}");
  const pressed = bandOf(w);
  const row0 = draw(w, 164)[0];
  if (pressed !== null) pressed.pressAt(0, row0.indexOf("Haiku 4.5") + 2);
  ok("a press on the main model opens a Select", w.host.screen.chooser !== null);
  const models = w.host.screen.chooser;
  const modelLabels = models !== null ? models.labels() : [];
  ok("the model list lists models only", modelLabels.length > 0 && modelLabels.every((l) => !l.includes("lightcode") && !l.includes("both")));
  models?.pick("fable");
  await wait(0);
  eq("picking one switches the model", w.host.conversation.modelName, "fable[1m]");
  const afterModel = draw(w, 164)[0];
  if (pressed !== null) pressed.pressAt(0, afterModel.indexOf("low") + 1);
  ok("a press on the main effort opens a Select", w.host.screen.chooser !== null);
  const efforts = w.host.screen.chooser;
  const effortLabels = efforts !== null ? efforts.labels() : [];
  ok("the effort list lists efforts only, now marked", effortLabels.some((l) => l.startsWith("low") && l.includes("now")) && effortLabels.every((l) => !l.includes("lightcode")));
  efforts?.pick("high");
  await wait(0);
  const effortState = w.host.kernel.settings.state("models") as { effort?: { default?: unknown } } | null;
  eq("picking one sets the effort", String(effortState?.effort?.default ?? ""), "high");
  if (pressed !== null) pressed.pressAt(0, afterModel.indexOf("bypass") + 1);
  eq("a press on the mode toggles plan mode", w.host.conversation.model.permissionMode, "plan");

  // Presses on the subagents row: the label opens /subagents, the model a model list, the effort says it follows main.
  const row1 = draw(w, 164)[1];
  if (pressed !== null) pressed.pressAt(1, row1.indexOf("subagents") + 2);
  ok("a press on the subagents label opens the /subagents choice", w.host.screen.chooser !== null);
  const subChooser = w.host.screen.chooser;
  const subLabels = subChooser !== null ? subChooser.labels() : [];
  ok("the /subagents choice lists Claude's own models without acp targets", subLabels.some((l) => l.startsWith("claude ")) && subLabels.some((l) => l.includes("now")) && subLabels.every((l) => !l.startsWith("lightcode") && !l.startsWith("both")));
  subChooser?.cancel();
  const row1b = draw(w, 164)[1];
  if (pressed !== null) pressed.pressAt(1, row1b.indexOf("same model") + 2);
  ok("a press on the subagents model opens a model list only", w.host.screen.chooser !== null);
  const subModels = w.host.screen.chooser;
  const subModelLabels = subModels !== null ? subModels.labels() : [];
  ok("the subagents model list has same model and models, no modes", subModelLabels.some((l) => l.includes("same model") && l.includes("now")) && subModelLabels.some((l) => l.startsWith("sonnet")) && subModelLabels.every((l) => !l.includes("lightcode") && !l.includes("both")));
  subModels?.pick("sonnet");
  await wait(0);
  const choiceState = w.host.kernel.settings.state("claude") as { subagents?: { mode?: unknown; model?: unknown } } | null;
  eq("picking a subagent model keeps a Claude's own choice on that model", String(choiceState?.subagents?.mode ?? "") + " " + String(choiceState?.subagents?.model ?? ""), "claude sonnet");
  const row1c = draw(w, 164)[1];
  ok("the subagents row shows the model", row1c.includes("subagents  sonnet · high"));
  if (pressed !== null) pressed.pressAt(1, row1c.indexOf("high") + 1);
  ok("a press on the inherited effort says it follows the main agent's", w.host.screen.message.peek().includes("follows the main agent"));
  closeLightcode(w);

  // Lightcode's Task target: the stripped model, its effort and boxed/unboxed; the model and effort Selects.
  w = await make(JSON.stringify({ acp: { tasks: { replaceClaudeSubagents: true, targets: { deepseek: { agent: "claude", model: "opencode-go/deepseek-v4.1-flash", effort: "high" } } } }, models: { agents: { claude: ["claude-sonnet-5", "claude-opus-5"] } } }));
  const taskTable = draw(w, 175);
  ok("the subagents row names the target's model without its provider prefix, its effort and unboxed", taskTable[1].includes("│ subagents  deepseek-v4.1-flash · high · unboxed") && !taskTable.join("|").includes("opencode-go/"));
  const unboxedRun = bandOf(w)?.lines(175)[1].runs.find((r) => r.text === "unboxed");
  ok("unboxed is in the warning colour", unboxedRun !== undefined && unboxedRun.fg === palette.warn);
  const taskBand = bandOf(w);
  if (taskBand !== null) taskBand.pressAt(1, taskTable[1].indexOf("deepseek-v4.1-flash") + 2);
  ok("a press on the target model opens a Select", w.host.screen.chooser !== null);
  const targetModels = w.host.screen.chooser;
  const targetModelLabels = targetModels !== null ? targetModels.labels() : [];
  ok("the target model list has models only and marks the current one now", targetModelLabels.some((l) => l.includes("opencode-go/deepseek-v4.1-flash") && l.includes("now")) && targetModelLabels.every((l) => !l.includes("lightcode") && !l.includes("both")));
  targetModels?.pick("claude-sonnet-5");
  await wait(50);
  const keptModel = w.host.kernel.settings.state("acp") as { subagentTargets?: { deepseek?: { model?: unknown } } } | null;
  eq("picking a target model keeps it for the target", String(keptModel?.subagentTargets?.deepseek?.model ?? ""), "claude-sonnet-5");
  const afterTargetModel = draw(w, 200)[1];
  ok("the row shows the new target model", afterTargetModel.includes("claude-sonnet-5") && afterTargetModel.includes("high"));
  if (taskBand !== null) taskBand.pressAt(1, afterTargetModel.indexOf("high") + 1);
  ok("a press on the target effort opens a Select", w.host.screen.chooser !== null);
  const targetEfforts = w.host.screen.chooser;
  const targetEffortLabels = targetEfforts !== null ? targetEfforts.labels() : [];
  ok("the target effort list marks the current one now and has efforts only", targetEffortLabels.some((l) => l.startsWith("high") && l.includes("now")) && targetEffortLabels.every((l) => !l.includes("lightcode")));
  targetEfforts?.pick("low");
  await wait(100);
  const kept = w.host.kernel.settings.state("acp") as { subagentTargets?: { deepseek?: { effort?: unknown } } } | null;
  eq("picking an effort keeps it for the target", String(kept?.subagentTargets?.deepseek?.effort ?? ""), "low");
  ok("and the row shows it", draw(w, 260)[1].includes("claude-sonnet-5") && draw(w, 260)[1].includes("low"));
  closeLightcode(w);

  // /subagents choices: Claude's own hides the targets; both says both; a main that is not Claude shows the targets or no row.
  w = await make(JSON.stringify({ acp: { tasks: { replaceClaudeSubagents: true, targets: { deepseek: { agent: "claude", model: "opencode-go/deepseek-v4.1-flash", effort: "high" } } } } }));
  w.host.roles.chat.submit("/subagents claude");
  await wait(50);
  const claudeChoice = draw(w, 175);
  ok("Claude's own subagents show their model and inherited effort, not the targets", claudeChoice[1].includes("│ subagents  same model · low") && !claudeChoice.join("|").includes("deepseek") && !claudeChoice.join("|").includes("unboxed"));
  w.host.roles.chat.submit("/subagents both");
  await wait(50);
  const bothChoice = draw(w, 175);
  ok("both says both briefly with the target's model and effort", bothChoice[1].includes("Claude's own + deepseek-v4.1-flash") && bothChoice[1].includes("high"));
  closeLightcode(w);

  w = await make(JSON.stringify({ acp: { tasks: { replaceClaudeSubagents: true, box: { script: "box/box.mjs" }, targets: { deepseek: { agent: "claude", model: "opencode-go/deepseek-v4.1-flash", effort: "high", box: true }, tiny: { agent: "claude", model: "opencode-go/tiny-model", effort: "low", box: true } } } } }));
  const twoTargets = draw(w, 175);
  ok("two targets show the first name, model and effort, then +1 and boxed", twoTargets[1].includes("│ subagents  deepseek deepseek-v4.1-flash · high · +1 · boxed"));
  const twoBand = bandOf(w);
  if (twoBand !== null) twoBand.pressAt(1, twoTargets[1].indexOf("deepseek-v4.1-flash") + 2);
  const grouped = w.host.screen.chooser;
  const groupedLabels = grouped !== null ? grouped.labels() : [];
  ok("with several targets the model list has a group heading per target", groupedLabels.includes("deepseek") && groupedLabels.includes("tiny") && groupedLabels.some((l) => l.includes("deepseek-v4.1-flash") && l.includes("now")));
  grouped?.pick("tiny-model");
  await wait(50);
  const keptTiny = w.host.kernel.settings.state("acp") as { subagentTargets?: { tiny?: { model?: unknown } } } | null;
  eq("picking a model in the second group keeps it for the second target", String(keptTiny?.subagentTargets?.tiny?.model ?? ""), "opencode-go/tiny-model");
  if (twoBand !== null) twoBand.pressAt(1, twoTargets[1].indexOf("high") + 1);
  const groupedEfforts = w.host.screen.chooser;
  const groupedEffortLabels = groupedEfforts !== null ? groupedEfforts.labels() : [];
  ok("and the effort list has the group headings too", groupedEffortLabels.includes("deepseek") && groupedEffortLabels.includes("tiny") && groupedEffortLabels.some((l) => l.startsWith("high") && l.includes("now")));
  groupedEfforts?.cancel();
  closeLightcode(w);

  w = await make(JSON.stringify({ acp: { tasks: { replaceClaudeSubagents: true, targets: { deepseek: { agent: "claude", model: "maker/a-model-whose-name-is-longer-than-the-whole-block-has-room-for", effort: "high" } } } } }));
  const longName = draw(w, 60);
  ok("a model's name too long for the bar is cut, its effort kept", longName[1].includes("a-model") && longName[1].includes("…") && longName[1].includes(" · high"));
  closeLightcode(w);

  // Warnings stay at the narrowest widths with the models.
  w = await make(JSON.stringify({ acp: { tasks: { replaceClaudeSubagents: true, targets: { deepseek: { agent: "claude", model: "opencode-go/deepseek-v4.1-flash", effort: "high" } } } } }));
  w.host.roles.chat.submit("/mode plan");
  await wait(50);
  const warned = draw(w, 60);
  ok("plan mode and unboxed stay as warnings at 60 cells with both models and efforts", warned[0].includes("plan mode") && warned[0].includes("low") && warned[1].includes("unboxed") && warned[1].includes("deepseek-v4.1-flash") && warned[1].includes("high"));
  closeLightcode(w);

  w = await make('{"status": {"lines": [["targets"], ["subagents"], ["box"]]}}');
  const alone = draw(w, 160);
  ok("custom lines of targets, subagents and box still draw: targets and box empty, subagents Claude's own", !alone.join("|").includes("?") && alone[0].trim() === "" && alone[1].includes("subagents Claude's own") && alone[2].trim() === "");
  closeLightcode(w);
  w = await make(JSON.stringify({ acp: { tasks: { replaceClaudeSubagents: true, targets: { deepseek: { agent: "claude", model: "opencode-go/deepseek-v4.1-flash", effort: "high" } } } }, status: { lines: [["targets"], ["subagents"], ["box"]] } }));
  const aloneTargets = draw(w, 160);
  ok("targets, subagents and box used alone still make sense", aloneTargets[0].includes("targets deepseek opencode-go/deepseek-v4.1-flash high") && aloneTargets[1].includes("subagents Task") && aloneTargets[2].includes("unboxed"));
  w.host.roles.chat.submit("/subagents claude");
  await wait(50);
  const aloneClaude = draw(w, 160);
  ok("an untouched custom layout hides the targets once Claude's own subagents are chosen", !aloneClaude.join("|").includes("deepseek") && aloneClaude[1].includes("subagents Claude's own"));
  closeLightcode(w);

  // A main agent that is not Claude Code: the targets, or no subagents row without targets.
  const fakeAcp = join(process.cwd(), "test/fake-acp.mjs");
  const beforeAcp = (w0: Lightcode): void => {
    w0.host.session.agentId.value = "fake";
  };
  const acpFolder = mkdtempSync(join(tmpdir(), "demo-acp-"));
  w = await openLightcode({ folder: acpFolder, plugins: { acp: { agents: { fake: { name: "Fake", command: ["node", fakeAcp] } }, tasks: { targets: { deepseek: { agent: "fake", model: "opencode-go/deepseek-v4.1-flash", effort: "high" } } } } }, before: beforeAcp });
  const acpDrawn = draw(w, 164);
  ok("a main agent that is not Claude Code shows the targets on the subagents row", acpDrawn[1].includes("│ subagents  deepseek-v4.1-flash · high · unboxed"));
  closeLightcode(w);
  w = await openLightcode({ folder: acpFolder, plugins: { acp: { agents: { fake: { name: "Fake", command: ["node", fakeAcp] } } } }, before: beforeAcp });
  const acpAlone = draw(w, 164);
  ok("a main agent that is not Claude Code with no targets has no subagents row", !acpAlone.join("|").includes("subagents") && !acpAlone.join("|").includes("deepseek"));
  closeLightcode(w);
  rmSync(acpFolder, { recursive: true, force: true });

  // Old defaults, untouched, move to the new table.
  w = await make('{"status": {"separator": " │ ", "lines": [["project","branch","model","effort","mode","title","spacer","note"],["context","limit5h","limitWeek","cache"],["activity","tools","calls","thinking","cost","duration"]]}}');
  const migrated = draw(w, 164);
  ok("the previous default becomes the table", migrated[0].includes("│ main       Haiku 4.5 · low · bypass") && migrated[1].includes("│ subagents  same model · low"));
  closeLightcode(w);
  w = await make('{"status": {"separator": " │ ", "lines": [["project", "context", "cache", "cost", "title"], ["branch", "limit5h", "tools", "duration", "activity"], [["model", "effort"], "limitWeek", ["calls", "thinking"], "mode", "note"]]}}');
  ok("an earlier default, as written, becomes the current one", draw(w, 164)[0].includes("│ main") && draw(w, 164)[1].includes("│ subagents"));
  closeLightcode(w);
  w = await make('{"status": {"separator": " │ ", "lines": [["project", "context", "cache", "cost", "title"], ["branch", "limit5h", "tools", "duration", "activity"], [["model", "effort"], "limitWeek", "calls", "mode", "note"]]}}');
  ok("the last earlier default, as written, too", draw(w, 164)[0].includes("│ main") && !draw(w, 164).join("|").includes("calls"));
  closeLightcode(w);
  w = await make('{"status": {"separator": " │ ", "lines": [["project", "context", "cost", "title"], [["model", "effort"], "limit5h", "duration", "note"], ["mode", "limitWeek", "cache", "peers"]]}}');
  ok("an even earlier default with peers moves to the current table", draw(w, 164)[0].includes("│ main") && draw(w, 164)[2].includes("│ 1 read · 25 commands · 2 agents"));
  closeLightcode(w);
  w = await make(JSON.stringify({ status: { separator: " │ ", lines: [["project", "context", "cache", "title"], ["branch", "limit5h", ["duration", "cost"], "tools", "activity"], [["mode", "box"], "limitWeek", "thinking", "message", "spacer", "model", "effort", "subagents", "targets"]] } }));
  const oldCurrent = draw(w, 164);
  ok("the current default as it was written, untouched, moves to the new one", oldCurrent[0].includes("│ main") && oldCurrent[1].includes("│ subagents  same model · low") && oldCurrent[2].includes("│ 1 read · 25 commands · 2 agents"));
  closeLightcode(w);

  const reader = JSON.stringify("calls=$(grep -o '\"calls\":[0-9]*'); printf '\\033[1;32m%s\\033[0m cols=%s\\nsecond line\\n' \"$calls\" \"$COLUMNS\"");
  w = await make('{"status": {"lines": [[{"command": ' + reader + '}], [{"command": "sleep 5"}], [{"command": "echo broken >&2; exit 3"}]]}}');
  draw(w, 77);
  await wait(400);
  w.host.conversation.changed();
  await wait(2900);
  const cmd = bandOf(w);
  const out = cmd !== null ? cmd.lines(77) : [];
  eq("a command reads the JSON on stdin and prints colored lines, COLUMNS set", out.slice(0, 2).map((l) => styled(l.runs.slice(1))).join(" | "), '[2b]"calls":2 cols=77 | second line');
  ok("a slow one is stopped, with a note", out.length > 2 && textOf(out[2]).includes("took over 2 s"));
  ok("a failing one says why", out.length > 3 && textOf(out[3]).includes("status command exited 3: broken"));
  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exit(1);
});
