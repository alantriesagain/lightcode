// ffi: @lightstart/plugins/native/ffi.json
// A panel whose tree the core owns: the plugin answers a folder's children lazily, the core moves
// the cursor and folds, a plugin key in the scope keeps precedence, refresh keeps the cursor, reveal
// opens the path to a node, and a plugin switched off leaves neither panel nor key.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import type { Lightcode } from "../src/compose.ts";
import { KeyEvent } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const W = 120;
const H = 20;

const source = `lightcode.plugin({
  id: "tree",
  activate(api) {
    const calls = [];
    const acts = [];
    const toggles = [];
    let highlighted = "";
    const kids = {
      "": [
        { id: "a", label: "alpha", folder: true },
        { id: "b", label: "beta" },
        { id: "x", label: "xylophone" },
      ],
      a: [{ id: "a1", label: "one", folder: true }, { id: "a2", label: "two", mark: "M", bold: true }],
      a1: [{ id: "a1x", label: "deep" }],
    };
    const panel = api.ui.panel({
      id: "tree",
      title: "Tree",
      order: 1,
      guides: true,
      nodes: (parent) => { calls.push(parent); return kids[parent] ?? []; },
      activate: (id) => {
        acts.push(id);
        if (id === "a1") api.code.open("a.txt");
        if (id === "b") api.tell("activated beta");
      },
      toggle: (id, open) => { toggles.push(id + ":" + String(open)); },
      highlight: (id) => { highlighted = id; },
      info: () => [{ text: "calls=" + calls.join(",") + " acts=" + acts.join(",") + " toggles=" + toggles.join(",") + " hl=" + highlighted, fg: "gray" }],
    });
    api.keys.action({ id: "tree.mark", scope: "tree", key: "char:x", run: () => { api.tell("plugin x"); return true; } });
    api.commands.add({ name: "/treeinfo", run: () => { api.tell("calls=" + calls.join(",") + " acts=" + acts.join(",") + " toggles=" + toggles.join(",") + " hl=" + highlighted + " exp=" + panel.expanded().join(",") + " cur=" + panel.cursor()); } });
    api.commands.add({ name: "/treerefresh", run: () => { panel.refresh(); } });
    api.commands.add({ name: "/treereveal", run: () => { panel.reveal("a2", ["a"]); } });
    api.commands.add({ name: "/treereveal2", run: () => { panel.reveal("a1x", ["a", "a1"]); } });
    api.commands.add({ name: "/treeindent", run: () => { panel.setGuides(false); } });
  },
});`;

const key = (name: string, text = ""): KeyEvent => new KeyEvent(name, text, false, false, false);

const main = async (): Promise<void> => {
  const repo = mkdtempSync(join(tmpdir(), "lightcode-tree-panel-"));
  writeFileSync(join(repo, "a.txt"), "one\n");
  let headless: Headless | null = null;
  const open = async (plugins: unknown): Promise<Lightcode> =>
    openLightcode({
      folder: repo,
      load: true,
      plugins,
      before: (w: Lightcode) => {
        w.js.extra = [new PluginSource("tree.js", source)];
        w.shell.resize(W);
        headless = new Headless(w.shell, W, H);
      },
    });
  const lines = (): string[] => (headless !== null ? headless.screen() : []);
  const has = (text: string): boolean => lines().some((l) => l.includes(text));
  let app = await open(null);
  const info = (): string => {
    app.host.kernel.commands.run("/treeinfo");
    return app.host.screen.message.peek();
  };
  const calls = (): string[] => {
    const text = info();
    const from = text.indexOf("calls=") + 6;
    const to = text.indexOf(" acts=", from);
    return text.slice(from, to).split(",").filter((x) => x.length > 0);
  };
  app.host.screen.focus("side");
  app.host.screen.showPanel("tree");
  ok("the panel draws the roots", has("alpha") && has("beta") && has("xylophone"));
  ok("a closed folder's children are not read", !calls().includes("a"));
  eq("the cursor starts on the first row", String(info().includes("cur=a")), "true");

  app.shell.handleKey(key("right"));
  ok("Right opens the folder and reads only its children", calls().includes("a") && has("one") && has("two"));
  ok("a tree panel with guides draws its branches", has("├─▸ one") && has("└─  two"));
  ok("a root has no guide", !lines().some((l) => l.includes("├─ alpha") || l.includes("└─ alpha")));
  ok("the plugin heard the toggle", info().includes("toggles=a:true"));
  app.shell.handleKey(key("right"));
  eq("Right again moves to the first child", String(info().includes("cur=a1")), "true");
  app.shell.handleKey(key("enter"));
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  eq("Enter activates the node", String(info().includes("acts=a1")) + " " + app.code.path(), "true a.txt");
  app.shell.handleKey(key("left"));
  app.shell.handleKey(key("left"));
  const folded = info();
  ok("Left closes the folder", folded.includes("a:false") && !folded.includes("exp=a"));

  app.host.kernel.commands.run("/treereveal");
  ok("reveal opens the path and moves the cursor", has("two") && info().includes("cur=a2") && info().includes("exp=a"));
  app.host.kernel.commands.run("/treerefresh");
  ok("a refresh keeps the cursor", info().includes("cur=a2"));
  app.host.kernel.commands.run("/treereveal2");
  ok("a deep row carries its ancestors' pass guide", has("│ └─"));
  app.host.kernel.commands.run("/treeindent");
  ok("setGuides(false) goes back to the plain indent", !has("├─ ") && !has("└─ ") && !has("│ └─") && has("deep"));
  app.host.kernel.commands.run("/treereveal");
  app.shell.handleKey(key("char", "x"));
  eq("a plugin key in the scope runs before the tree's type-ahead", app.host.screen.message.peek(), "plugin x");
  ok("and the cursor did not jump to the typed label", info().includes("cur=a2"));
  app.shell.handleKey(key("down"));
  app.shell.handleKey(key("enter"));
  ok("the next root activates", has("activated beta"));
  closeLightcode(app);
  const first = headless as Headless | null;
  if (first !== null) first.unmount();

  app = await open(JSON.parse('{"tree": false}'));
  ok("switched off, the plugin's panel is not there", app.host.screen.findPanel("tree") === null);
  app.host.screen.focus("side");
  app.shell.handleKey(key("right"));
  ok("and its keys are gone", !has("one"));
  closeLightcode(app);
  const second = headless as Headless | null;
  if (second !== null) second.unmount();
  rmSync(repo, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message + " " + (err.stack ?? "") : "error"));
  process.exit(1);
});
