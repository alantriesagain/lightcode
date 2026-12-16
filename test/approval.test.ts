// ffi: @lightstart/plugins/native/ffi.json
// The approval mode: the pure decision (each mode, a call's kind, paths inside and outside the
// folder), the mode kept in the state file across a run, and Shift+Tab cycling ask, auto, plan and
// full through the chat plugin (the fake ACP agent offers a plan mode).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approve, pathsOf } from "@lightstart/harness/plugins/acp/approval.ts";
import { KeyEvent } from "@lightstart/light/native/tui";
import type { Lightcode } from "../src/compose.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { NOTICE } from "@lightstart/harness/conversation/model.ts";
import { Answer, Reply } from "@lightstart/harness/conversation/requests.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

const folder = "/work/project";

const main = async (): Promise<void> => {
  eq("ask: a read inside still asks", approve("ask", "read", [folder + "/a.txt"], folder), "ask");
  eq("ask: an edit outside asks", approve("ask", "edit", ["/etc/passwd"], folder), "ask");
  eq("full: a shell command is allowed", approve("full", "execute", [], folder), "allow");
  eq("full: a path outside is allowed", approve("full", "edit", ["/etc/passwd"], folder), "allow");
  eq("plan: a read inside is allowed", approve("plan", "read", [folder + "/a.txt"], folder), "allow");
  eq("plan: a read outside is allowed", approve("plan", "read", ["/etc/passwd"], folder), "allow");
  eq("plan: a search is allowed", approve("plan", "search", [folder + "/src"], folder), "allow");
  eq("plan: a think is allowed", approve("plan", "think", [], folder), "allow");
  eq("plan: an edit inside is rejected", approve("plan", "edit", [folder + "/a.txt"], folder), "reject");
  eq("plan: an edit outside is rejected", approve("plan", "edit", ["/etc/passwd"], folder), "reject");
  eq("plan: a command is rejected", approve("plan", "execute", [], folder), "reject");
  eq("auto: a read inside is allowed", approve("auto", "read", [folder + "/a.txt"], folder), "allow");
  eq("auto: a search inside is allowed", approve("auto", "search", [folder + "/src"], folder), "allow");
  eq("auto: a think is allowed", approve("auto", "think", [], folder), "allow");
  eq("auto: an edit inside is allowed", approve("auto", "edit", [folder + "/a.txt"], folder), "allow");
  eq("auto: the folder itself is inside", approve("auto", "read", [folder], folder), "allow");
  eq("auto: a relative path is inside", approve("auto", "read", ["a.txt"], folder), "allow");
  eq("auto: an edit outside asks", approve("auto", "edit", ["/etc/passwd"], folder), "ask");
  eq("auto: one path outside asks", approve("auto", "edit", [folder + "/a.txt", "/etc/passwd"], folder), "ask");
  eq("auto: a relative path out of the folder asks", approve("auto", "read", ["../other/a.txt"], folder), "ask");
  eq("auto: a home path asks", approve("auto", "read", ["~/a.txt"], folder), "ask");
  eq("auto: a path with .. inside still inside is allowed", approve("auto", "read", [folder + "/src/../a.txt"], folder), "allow");
  eq("auto: a shell command asks", approve("auto", "execute", [], folder), "ask");
  eq("auto: a fetch asks", approve("auto", "fetch", [folder + "/a.txt"], folder), "ask");
  eq("auto: an unknown kind asks", approve("auto", "mystery", [folder + "/a.txt"], folder), "ask");
  eq("an unknown mode asks", approve("yolo", "read", [folder + "/a.txt"], folder), "ask");
  eq("a call's paths: its locations and its input's path fields", pathsOf([folder + "/a.txt"], { filePath: folder + "/b.txt", paths: [folder + "/c.txt"], command: "rm" }).join(","), folder + "/a.txt," + folder + "/b.txt," + folder + "/c.txt");

  // The mode is kept across a run.
  const home = mkdtempSync(join(tmpdir(), "lightcode-approval-home-"));
  const dir = mkdtempSync(join(tmpdir(), "lightcode-approval-"));
  const first = await openLightcode({ folder: dir, state: new Store(home).stateFile() });
  eq("a new run asks", first.host.approval.approval.peek(), "ask");
  first.host.approval.set("auto");
  eq("set, the signal says so", first.host.approval.approval.peek(), "auto");
  closeLightcode(first);
  const next = await openLightcode({ folder: dir, state: new Store(home).stateFile() });
  eq("the next run starts on the mode kept", next.host.approval.approval.peek(), "auto");
  closeLightcode(next);
  new Store(home).stateFile().write(JSON.stringify({ approval: "plan", approvalBeforePlan: "auto" }));
  const restored = await openLightcode({ folder: dir, state: new Store(home).stateFile() });
  eq("plan kept with the mode before it starts in that mode", restored.host.approval.approval.peek(), "auto");
  closeLightcode(restored);
  new Store(home).stateFile().write(JSON.stringify({ approval: "plan" }));
  const asked = await openLightcode({ folder: dir, state: new Store(home).stateFile() });
  eq("plan kept alone starts in ask", asked.host.approval.approval.peek(), "ask");
  closeLightcode(asked);
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });

  // Shift+Tab cycles through the chat plugin, the fake ACP agent offering a plan mode.
  const fake = join(process.cwd(), "test/fake-acp.mjs");
  const chatFolder = mkdtempSync(join(tmpdir(), "lightcode-approval-chat-"));
  const chatHome = mkdtempSync(join(tmpdir(), "lightcode-approval-chat-home-"));
  const w = await openLightcode({
    folder: chatFolder,
    state: new Store(chatHome).stateFile(),
    plugins: { acp: { agents: { fake: { name: "Fake", command: ["node", fake] } } } },
    before: (app: Lightcode) => {
      app.host.session.agentId.value = "fake";
    },
  });
  w.host.conversation.prepare();
  const press = (): void => {
    w.shell.handleKey(new KeyEvent("tab", "", false, false, true));
  };
  const seen = [w.host.approval.approval.peek()];
  for (let i = 0; i < 4; i++) {
    press();
    seen.push(w.host.approval.approval.peek());
  }
  eq("Shift+Tab cycles ask, auto, plan, full, ask", seen.join(","), "ask,auto,plan,full,ask");
  w.host.roles.chat.submit("/mode");
  ok("/mode opens a picker of the four modes", await until(() => w.host.conversation.model.openRequests().length === 1));
  const modeAsk = w.host.conversation.model.openRequests()[0];
  eq("/mode's picker names the four modes", modeAsk.questions[0].options.map((o) => o.label).join(","), "ask,auto,plan,full");
  eq("/mode's picker says what each does", modeAsk.questions[0].options.map((o) => o.description).join(" | "), "every permission asks | reads and edits in the folder go through, the rest asks | reads only, nothing changes | nothing asks, subagents included");
  const modeReply = new Reply("answered");
  const modeAnswer = new Answer(modeAsk.questions[0].question, false);
  modeAnswer.labels.push("full");
  modeReply.answers.push(modeAnswer);
  w.host.conversation.respond(modeAsk, modeReply);
  ok("/mode's picker sets one", await until(() => w.host.approval.approval.peek() === "full"));
  w.host.roles.chat.submit("/mode yolo");
  eq("/mode refuses another", w.host.screen.message.peek(), "/mode takes ask, auto, plan or full (now full)");
  w.host.roles.chat.submit("/mode auto");
  w.host.roles.chat.submit("/plan");
  eq("/plan enters plan from auto", w.host.approval.approval.peek(), "plan");
  w.host.roles.chat.submit("/plan");
  eq("/plan returns to auto", w.host.approval.approval.peek(), "auto");
  w.host.roles.chat.submit("/plan");
  eq("plan again, kept for the restart with auto before it", w.host.approval.approval.peek(), "plan");
  closeLightcode(w);

  const again = await openLightcode({
    folder: chatFolder,
    state: new Store(chatHome).stateFile(),
    plugins: { acp: { agents: { fake: { name: "Fake", command: ["node", fake] } } } },
    before: (app: Lightcode) => {
      app.host.session.agentId.value = "fake";
    },
  });
  again.host.conversation.prepare();
  eq("a kept plan starts on the mode before it", again.host.approval.approval.peek(), "auto");
  again.host.roles.chat.submit("/plan");
  eq("and /plan enters plan", again.host.approval.approval.peek(), "plan");
  again.host.roles.chat.submit("/plan");
  eq("and /plan returns to the kept mode", again.host.approval.approval.peek(), "auto");

  const c = again.host.conversation;
  const idle = (): boolean => !c.model.running && c.model.pending.length === 0;
  const turn = async (text: string): Promise<boolean> => {
    const before = c.model.turns.length;
    again.host.roles.chat.submit(text);
    return until(() => c.model.turns.length > before && idle());
  };
  again.host.roles.chat.submit("/mode plan");
  ok("plan lets a read outside the folder through", await turn("readoutside"));
  const read = c.model.tool("call_readoutside");
  eq("the read ran", read === null || read.result === null ? "" : read.result.text + " " + String(read.result.isError), "outside false");
  ok("plan turns down a command", await turn("asktwice"));
  const notices = c.model.turns[c.model.turns.length - 1].body.children.filter((i) => i.kind === NOTICE).map((i) => i.text);
  eq("one notice for the turn", notices.join(" | "), "plan mode turned down rm a.txt: Shift+Tab or /mode leaves plan");
  closeLightcode(again);
  rmSync(chatHome, { recursive: true, force: true });
  rmSync(chatFolder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
