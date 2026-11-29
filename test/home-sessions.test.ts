// ffi: @lightstart/plugins/native/ffi.json
// The home-sessions plugin: without LIGHTCODE_IN_HOME it adds nothing; with it, over an in-process
// hub with two fake live sessions, it puts the Sessions menu in the bar, grouped by project with a
// waiting mark and a separator, and a chosen row writes home's private OSC. Switched off it does
// nothing even with the variable set.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyEvent } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { HubClient } from "../src/hub/client.ts";
import { HubOptions, startHub } from "../src/hub/daemon.ts";
import { LiveLightcode } from "../src/hub/protocol.ts";
import type { MenuEntry } from "../src/screen/contributions.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const sessionsMenu = (w: Lightcode): MenuEntry[] => w.host.screen.menuEntries.filter((e: MenuEntry) => e.menu === "Sessions");

const waitForMenu = async (w: Lightcode): Promise<boolean> => {
  const until = Date.now() + 4000;
  while (Date.now() < until) {
    if (sessionsMenu(w).length > 0) return true;
    await wait(20);
  }
  return sessionsMenu(w).length > 0;
};

const live = (pid: number, project: string, session: string, state: string, title: string): LiveLightcode => {
  const l = new LiveLightcode();
  l.pid = pid;
  l.port = 1;
  l.token = "t";
  l.folder = "/tmp/" + project;
  l.project = project;
  l.agent = "claude";
  l.session = session;
  l.state = state;
  l.title = title;
  return l;
};

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-home-sessions-"));
  const store = join(root, "store");
  const records = join(root, "records");
  mkdirSync(store);
  mkdirSync(records);
  const sleeper = (): { pid: number; kill(): void } => {
    const c = spawn("sleep", ["30"], { stdio: "ignore" });
    return { pid: typeof c.pid === "number" ? c.pid : 0, kill: () => c.kill() };
  };
  const alphaProcess = sleeper();
  const betaProcess = sleeper();

  const options = new HubOptions();
  options.recordsRoot = records;
  const hub = await startHub(store, options);
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(store);
  ok("a session in Alpha registers", await client.register(live(alphaProcess.pid, "Alpha", "s1", "waiting", "Waiting one")));
  ok("a session in Beta registers", await client.register(live(betaProcess.pid, "Beta", "s2", "idle", "Idle two")));

  const folder = mkdtempSync(join(root, "app-"));
  process.env.LIGHTCODE_IN_HOME = "1";
  const w = await openLightcode({ folder, hubRoot: store, recordsRoot: records });
  ok("the Sessions menu appears in the bar", await waitForMenu(w));
  const entries = sessionsMenu(w);
  const labels = entries.map((e: MenuEntry) => e.label);
  ok("a waiting session has its mark under its project", labels.includes(" ! Alpha · Waiting one"));
  ok("another project's session follows a separator", labels.includes("   Beta · Idle two") && labels.includes("-"));
  ok("each row runs an action", entries.filter((e: MenuEntry) => e.label !== "-").every((e: MenuEntry) => w.host.kernel.actions.find(e.action) !== null));

  let written = "";
  w.host.screen.clipboard.onWrite = (text: string): void => {
    written += text;
  };
  const chosen = entries.find((e: MenuEntry) => e.label.includes("Waiting one"));
  const action = chosen !== undefined ? w.host.kernel.actions.find(chosen.action) : null;
  ok("the waiting row's action is there", action !== null);
  if (action !== null) action.onRun(new KeyEvent("none", "", false, false, false), 1);
  eq("choosing it writes home's private OSC for that session", written, "\x1b]7737;show;claude-s1\x07");
  closeLightcode(w);

  const offFolder = mkdtempSync(join(root, "off-"));
  const off = await openLightcode({ folder: offFolder, hubRoot: store, recordsRoot: records, plugins: JSON.parse('{"home-sessions": false}') });
  await wait(100);
  ok("switched off, the plugin adds no Sessions menu", !off.host.kernel.has("home-sessions") && sessionsMenu(off).length === 0);
  closeLightcode(off);

  delete process.env.LIGHTCODE_IN_HOME;
  alphaProcess.kill();
  betaProcess.kill();
  ok("the hub stops", await client.stop());
  await wait(100);
  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
