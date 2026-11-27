// ffi: @lightstart/pty/native/ffi.json
// The home's model over a temp store and records: a fake child command in a pty, a hub started by the
// test, and a second lightcode registered but not started by the hub. The assistant is dispatched
// once and listed first; two dispatched sessions group by project; a shown child feeds the sink, takes
// input and is replaced on exit; the elsewhere lightcode answers why it cannot be shown; no hub says so.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { HubClient } from "../src/hub/client.ts";
import { HubOptions, startHub } from "../src/hub/daemon.ts";
import { DispatchRequest, LiveLightcode } from "../src/hub/protocol.ts";
import { HomeGroup, HomeModel, HomeOptions, HomeRow } from "../src/home/model.ts";
import type { PaneSink } from "../src/home/model.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const waitFor = async (check: () => Promise<boolean>, ms: number): Promise<boolean> => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await wait(10);
  }
  return await check();
};

class FakeSink implements PaneSink {
  text = "";
  resets = 0;
  cols = 0;
  rows = 0;

  feed(text: string): void {
    this.text += text;
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }

  reset(): void {
    this.text = "";
    this.resets++;
  }
}

const groupOf = (model: HomeModel, name: string): HomeGroup | null => {
  for (const g of model.groups.peek()) if (g.name === name) return g;
  return null;
};

const rowIn = (group: HomeGroup | null, folder: string): HomeRow | null => {
  if (group === null) return null;
  for (const r of group.rows) if (r.folder === folder) return r;
  return null;
};

const module = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-home-model-"));
  const store = join(root, "store");
  const records = join(root, "records");
  const alpha = join(root, "alpha");
  const beta = join(root, "beta");
  const elsewhereFolder = join(root, "elsewhere");
  for (const dir of [store, alpha, beta, elsewhereFolder]) mkdirSync(dir);
  mkdirSync(join(records, "projects", "pa"), { recursive: true });
  mkdirSync(join(records, "projects", "pb"), { recursive: true });
  writeFileSync(
    join(records, "projects", "pa", "project.json"),
    JSON.stringify({ id: "pa", name: "Alpha", rootCommit: "", folders: [alpha, elsewhereFolder], createdMs: 1 }),
  );
  writeFileSync(
    join(records, "projects", "pb", "project.json"),
    JSON.stringify({ id: "pb", name: "Beta", rootCommit: "", folders: [beta], createdMs: 1 }),
  );
  const script = join(root, "child.sh");
  writeFileSync(
    script,
    "printf 'args:%s\\n' \"$*\"\n" +
      "stty size\n" +
      "while IFS= read -r line; do\n" +
      "  if [ \"$line\" = \"quit\" ]; then exit 7; fi\n" +
      "  printf 'got:%s\\n' \"$line\"\n" +
      "  printf 'args:%s\\n' \"$*\"\n" +
      "done\n",
  );

  const options = new HubOptions();
  options.recordsRoot = records;
  options.childCommand = ["sh", script];
  const hub = await startHub(store, options);
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(store);

  const elsewhere = new LiveLightcode();
  elsewhere.pid = process.pid;
  elsewhere.port = 1;
  elsewhere.token = "elsewhere-token";
  elsewhere.folder = elsewhereFolder;
  elsewhere.project = "pa";
  elsewhere.agent = "claude";
  elsewhere.session = "elsewhere";
  elsewhere.state = "waiting";
  elsewhere.title = "Elsewhere";
  ok("the elsewhere lightcode registers", await client.register(elsewhere));

  const sink = new FakeSink();
  const modelOptions = new HomeOptions();
  modelOptions.storeRoot = store;
  modelOptions.recordsRoot = records;
  modelOptions.sink = sink;
  modelOptions.cols = 100;
  modelOptions.rows = 40;
  const model = new HomeModel(modelOptions);
  await model.start();

  const first = model.groups.peek().length > 0 ? model.groups.peek()[0] : null;
  ok("the assistant's group is first", first !== null && first.assistant);
  ok("it holds the assistant", first !== null && first.rows.length > 0 && first.rows[0].assistant);
  const assistantPid = model.assistantPid;
  ok("the model dispatched the assistant", assistantPid > 0);

  let said = "";
  const watch = client.attach(String(assistantPid), 100, 40, (text: string) => {
    said += text;
  }, () => {});
  await waitFor(async (): Promise<boolean> => {
    await client.input(String(assistantPid), "\n");
    return said.includes("args:--assistant");
  }, 4000);
  ok("the child got --assistant", said.includes("args:--assistant") && !said.includes("--dir"));
  watch.close();

  await model.refresh();
  eqn("the assistant is dispatched once", (await client.children()).length, 1);

  const alphaRequest = new DispatchRequest();
  alphaRequest.folder = alpha;
  alphaRequest.cols = 100;
  alphaRequest.rows = 40;
  const alphaAnswer = await client.dispatch(alphaRequest);
  ok("a session starts in alpha", alphaAnswer.ok && alphaAnswer.pid > 0);
  const betaRequest = new DispatchRequest();
  betaRequest.folder = beta;
  betaRequest.cols = 100;
  betaRequest.rows = 40;
  const betaAnswer = await client.dispatch(betaRequest);
  ok("a session starts in beta", betaAnswer.ok && betaAnswer.pid > 0);

  await model.refresh();
  const alphaGroup = groupOf(model, "Alpha");
  const betaGroup = groupOf(model, "Beta");
  ok("the sessions group under their project's name", alphaGroup !== null && betaGroup !== null);
  const alphaRow = rowIn(alphaGroup, alpha);
  const betaRow = rowIn(betaGroup, beta);
  ok("each project holds its folder's row", alphaRow !== null && betaRow !== null);
  eq("the row is named from the folder", alphaRow !== null ? alphaRow.title : "", "alpha");
  eq("the row of the other project is named too", betaRow !== null ? betaRow.title : "", "beta");

  const alphaKey = alphaRow !== null ? alphaRow.key : "";
  const betaKey = betaRow !== null ? betaRow.key : "";
  ok("a dispatched session is shown", await model.show(alphaKey));
  eq("the shown key is the row's", model.shown.value, alphaKey);
  const attached = await waitFor(async (): Promise<boolean> => {
    const children = await client.children();
    for (const c of children) if (String(c.pid) === alphaKey && c.attached > 0) return true;
    return false;
  }, 4000);
  ok("the hub shows a client attached", attached);

  ok("input goes to the shown session", await model.input("hello\n"));
  const echoed = await waitFor(async (): Promise<boolean> => {
    await wait(10);
    return sink.text.includes("got:hello");
  }, 4000);
  ok("the echo reaches the sink", echoed);

  await model.next();
  eq("next shows the next session", model.shown.value, betaKey);
  ok("the sink was reset for it", !sink.text.includes("got:hello"));
  await model.previous();
  eq("previous shows the one before", model.shown.value, alphaKey);
  ok("the sink was reset again", !sink.text.includes("got:hello"));

  const elsewhereRow = rowIn(alphaGroup, elsewhereFolder);
  ok("the elsewhere lightcode is listed", elsewhereRow !== null);
  eq("it is not marked as started", elsewhereRow !== null && elsewhereRow.started ? "true" : "false", "false");
  eq("its waiting state is kept", elsewhereRow !== null && elsewhereRow.waiting ? "true" : "false", "true");
  ok("it cannot be shown", !(await model.show(elsewhereRow !== null ? elsewhereRow.key : "")));
  ok("the message says it is elsewhere", model.message.value.includes("elsewhere"));

  ok("the session shown again is alpha", await model.show(alphaKey));
  ok("quit reaches the shown session", await model.input("quit\n"));
  const moved = await waitFor(async (): Promise<boolean> => model.shown.peek() !== alphaKey, 4000);
  ok("a shown session that exits is left", moved);
  const dropped = groupOf(model, "Alpha");
  eq("its row is dropped", rowIn(dropped, alpha) === null ? "dropped" : "still there", "dropped");
  eq("the next session is shown", model.shown.value, betaKey);

  model.stop();
  watch.close();
  ok("stop is answered", await client.stop());
  await wait(100);
  rmSync(root, { recursive: true, force: true });

  const lonely = mkdtempSync(join(tmpdir(), "lightcode-home-nohub-"));
  const lonelyStore = join(lonely, "store");
  const lonelyRecords = join(lonely, "records");
  mkdirSync(lonelyStore);
  mkdirSync(lonelyRecords);
  const lonelyOptions = new HomeOptions();
  lonelyOptions.storeRoot = lonelyStore;
  lonelyOptions.recordsRoot = lonelyRecords;
  lonelyOptions.sink = new FakeSink();
  const lonelyModel = new HomeModel(lonelyOptions);
  await lonelyModel.start();
  ok("no hub says so", lonelyModel.message.value.includes("no hub"));
  lonelyModel.stop();
  rmSync(lonely, { recursive: true, force: true });

  done();
};

module().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
