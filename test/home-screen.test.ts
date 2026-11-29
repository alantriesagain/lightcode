// The home screen without a real terminal: the shown session's pane filling the window, the model's
// message centered when nothing is shown, a private OSC switching sessions, and the input filter's
// decisions on keys, mouse reports over the pane, a report split across two chunks, and a clipboard
// write reaching the pane's writer.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTR_INVERSE } from "@lightstart/light/native/tui";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { HomeGroup, HomeModel, HomeOptions, HomeRow } from "../src/home/model.ts";
import { HomeInput, HomeScreen, VtPane } from "../src/home/screen.ts";
import type { HomeActions, PaneOutput } from "../src/home/screen.ts";

class FakeOutput implements PaneOutput {
  text = "";

  write(text: string): void {
    this.text += text;
  }
}

class FakeActions implements HomeActions {
  inputs: string[] = [];
  nexts = 0;
  previouss = 0;

  next(): Promise<void> {
    this.nexts++;
    return Promise.resolve();
  }

  previous(): Promise<void> {
    this.previouss++;
    return Promise.resolve();
  }

  input(text: string): Promise<boolean> {
    this.inputs.push(text);
    return Promise.resolve(true);
  }
}

const row = (key: string, title: string, state: string, started: boolean, assistant: boolean): HomeRow => {
  const r = new HomeRow();
  r.key = key;
  r.title = title;
  r.state = state;
  r.waiting = state === "waiting";
  r.started = started;
  r.assistant = assistant;
  return r;
};

const group = (key: string, name: string, assistant: boolean, rows: HomeRow[]): HomeGroup => {
  const g = new HomeGroup();
  g.key = key;
  g.name = name;
  g.assistant = assistant;
  g.rows = rows;
  return g;
};

const bytes = (text: string): Uint8Array => Buffer.from(text, "latin1");

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-home-screen-"));
  const store = join(root, "store");
  const output = new FakeOutput();
  const pane = new VtPane(100, 20, output);
  const options = new HomeOptions();
  options.storeRoot = store;
  options.sink = pane;
  options.cols = 100;
  options.rows = 20;
  const model = new HomeModel(options);
  const assistant = group("assistant", "Assistant", true, [row("a", "Alpha session", "waiting", true, true)]);
  const project = group("p1", "Project One", false, [row("b", "Idle session", "idle", true, false), row("c", "Away session", "working", false, false)]);
  model.groups.value = [assistant, project];
  model.shown.value = "a";

  pane.feed("\x1b[31mred\x1b[0m \x1b[32mgreen\x1b[0m 中");
  pane.feed("\x1b[3;3H");
  const screen = new HomeScreen(model, pane, 100, 20);
  const view = new Headless(screen, 100, 20);

  let painted = view.paint();
  ok("the pane is the whole window", painted.rowText(0, 0, 100).startsWith("red green 中"));
  ok("there is no rail", !painted.rowText(0, 0, 100).includes("Assistant"));
  eqn("the pane's first run is red", painted.fg[0 * 100 + 0], 1);
  eqn("the next run is green", painted.fg[0 * 100 + 4], 2);
  eq("the wide character keeps its glyph", painted.rowText(0, 10, 11), "中");
  eqn("its second cell is a continuation", painted.glyph[0 * 100 + 11], 0xffffffff);
  ok("the cursor cell is inverse", (painted.attrs[2 * 100 + 2] & ATTR_INVERSE) !== 0);
  view.unmount();

  const empty = new Headless(screen, 100, 20);
  model.shown.value = "";
  model.message.value = "Waiting for a session";
  painted = empty.paint();
  ok("the model's message is centered when nothing is shown", painted.rowText(9, 0, 100).includes("Waiting for a session"));
  eq("nothing else is drawn", painted.rowText(9, 0, 100).trim(), "Waiting for a session");
  ok("there is no message row at the bottom", !painted.rowText(19, 0, 100).includes("Waiting for a session"));
  empty.unmount();

  model.shown.value = "a";
  const shown = new Headless(screen, 100, 20);
  shown.paint();
  output.text = "";
  pane.feed("\x1b]7737;show;b\x07");
  eq("the shown session's private OSC switches sessions", model.shown.value, "b");
  eq("the private OSC never reaches the terminal", output.text, "");
  let closes = 0;
  screen.onQuit = () => {
    closes++;
  };
  pane.feed("\x1b]7737;quit\x07");
  eqn("the shown session's private OSC closes home", closes, 1);
  eq("and still never reaches the terminal", output.text, "");
  shown.unmount();

  const actions = new FakeActions();
  let quits = 0;
  const input = new HomeInput(actions, pane, () => {
    quits++;
  });
  const prev = input.filter(bytes("\x1b[1;6D"));
  eqn("Ctrl+Shift+Left is the previous session", actions.previouss, 1);
  eqn("it is not forwarded to the session", actions.inputs.length, 0);
  ok("it is not given to the decoder", prev === null);
  input.filter(bytes("\x1b[1;6C"));
  eqn("Ctrl+Shift+Right is the next session", actions.nexts, 1);
  input.filter(bytes("hi"));
  eq("plain keys go to the session", actions.inputs[actions.inputs.length - 1], "hi");
  input.filter(bytes("\x1d"));
  eqn("Ctrl+] quits", quits, 1);

  const pasteActions = new FakeActions();
  let pasteQuits = 0;
  const pasted = new HomeInput(pasteActions, pane, () => {
    pasteQuits++;
  });
  pasted.filter(bytes("\x1b[200~a\x1db\x1b[201~"));
  eqn("a paste does not quit on its bytes", pasteQuits, 0);
  ok("the paste reaches the session whole", pasteActions.inputs.join("") === "\x1b[200~a\x1db\x1b[201~");

  pane.feed("\x1b[?1000h\x1b[?1006h");
  const got = input.filter(bytes("\x1b[<0;31;4M"));
  ok("a report over the pane is held back from the decoder", got === null);
  eq("it is translated into the pane's grid and forwarded", actions.inputs[actions.inputs.length - 1], "\x1b[<0;31;4M");
  const release = input.filter(bytes("\x1b[<0;57;12m"));
  ok("a release is held back from the decoder too", release === null);
  eq("and reaches the session in its grid as a release", actions.inputs[actions.inputs.length - 1], "\x1b[<0;57;12m");

  const split = new HomeInput(actions, pane, () => {});
  const whole = "\x1b[<0;31;4M";
  const before = actions.inputs.length;
  ok("half a report is held", split.filter(bytes(whole.slice(0, 8))) === null);
  split.filter(bytes(whole.slice(8)));
  eqn("the completed report is forwarded once", actions.inputs.length, before + 1);
  eq("with the pane's coordinates", actions.inputs[actions.inputs.length - 1], "\x1b[<0;31;4M");

  const quiet = new VtPane(100, 20, output);
  const off = new HomeInput(actions, quiet, () => {});
  const dropped = off.filter(bytes("\x1b[<0;31;4M"));
  ok("a pane report with mouse reporting off is dropped", dropped === null);
  eq("and sends nothing", actions.inputs[actions.inputs.length - 1], "\x1b[<0;31;4M");

  const clip = new VtPane(20, 5, output);
  output.text = "";
  clip.feed("\x1b]52;c;aGVsbG8=\x07");
  ok("a clipboard write reaches the pane's writer", output.text.includes("aGVsbG8="));
  clip.feed("\x1b]9;notify body\x07");
  ok("a notification reaches the pane's writer", output.text.includes("notify body"));
  clip.feed("\x07");
  ok("the bell reaches the pane's writer", output.text.endsWith("\x07"));

  const sync = new VtPane(20, 5, output);
  sync.feed("\x1b[?2026h");
  eqn("a frame inside synchronized output waits", sync.revision.peek(), 0);
  sync.feed("\x1b[0mX");
  eqn("and still waits", sync.revision.peek(), 0);
  sync.feed("\x1b[?2026l");
  eqn("the frame is drawn when it ends", sync.revision.peek(), 1);

  model.stop();
  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
