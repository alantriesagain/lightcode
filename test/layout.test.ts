// ffi: @lightstart/plugins/native/ffi.json
// A harness's layout (src/harnesses/layout.ts): coding's columns as they have always been, the
// assistant's without the tools and files columns, and a plugin's own tab column (api.ui.column),
// shown while a panel names it and gone with the plugin.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyEvent } from "@lightstart/light/native/tui";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const plugin = `lightcode.plugin({
  id: "board",
  activate(api) {
    api.ui.column({ id: "board", title: "Board", order: 1.5 });
    api.ui.panel({ id: "lanes", title: "Lanes", column: "board", count: () => 1, rows: () => ["a lane"] });
    api.ui.panel({ id: "dates", title: "Dates", column: "board", count: () => 1, rows: () => ["a date"] });
  },
});`;

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-layout-"));
  try {
    const ids = (w: Lightcode): string => {
      w.shell.render();
      return w.host.screen.columns.map((c) => c.id).join(",");
    };
    const w = await openLightcode({ folder });
    eq("coding: the chat, the tools, the files and the code", ids(w), "chat,tools,side,code");
    eq("its tab columns are declared", w.host.screen.tabColumns.map((d) => d.id).join(","), "tools,side");
    closeLightcode(w);

    const w2 = await openLightcode({ folder, harness: "assistant" });
    eq("the assistant declares no tools or files column", String(w2.host.screen.tabColumns.length), "0");
    ok("and shows neither", !ids(w2).includes("side") && !ids(w2).includes("tools"));
    closeLightcode(w2);

    const w3 = await openLightcode({
      folder,
      before: (w: Lightcode) => {
        w.js.extra = [new PluginSource("board.js", plugin)];
      },
    });
    eq("a plugin's column goes where its order says", ids(w3), "chat,tools,side,board,code");
    eq("its tabs are the panels naming it", w3.host.screen.panelsIn("board").map((p) => p.id).join(","), "lanes,dates");
    w3.host.screen.focus("board");
    w3.shell.handleKey(new KeyEvent("tab", "", false, false, false));
    eq("Tab goes through its tabs", w3.host.screen.shownIn("board"), "dates");
    w3.host.removeOwner("board");
    eq("gone with the plugin", ids(w3), "chat,tools,side,code");
    closeLightcode(w3);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  done();
};

void main();
