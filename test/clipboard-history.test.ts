// ffi: @lightstart/plugins/native/ffi.json
// The clipboard's history in the core: copies recorded newest first, a repeat moved to the front
// instead of appearing twice, an empty copy left out, at most 50 kept with the oldest dropped, the
// same list through the plugin API, and the clipboardChanged hook fired for each copy.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-clipboard-history-"));
  const w: Lightcode = await openLightcode({ folder });
  const screen = w.host.screen;
  screen.clipboard.mode = "osc52";
  screen.clipboard.onWrite = (_text: string) => {};
  let changed = 0;
  w.host.hook("clipboardChanged")?.on(() => {
    changed++;
  });

  screen.copy("one");
  screen.copy("two");
  screen.copy("one");
  eq("copies recorded newest first, a repeat moved to the front", screen.clipboardHistory().join("|"), "one|two");
  eq("the hook fired for each copy", String(changed), "3");
  eq("the plugin API answers the same list", w.js.answer("clipboard.history", "[]").text, '["one","two"]');

  const before = changed;
  screen.copy("");
  eq("an empty copy is left out, and fires nothing", screen.clipboardHistory().join("|") + " " + String(changed), "one|two " + String(before));

  screen.copySelection("selected", 2);
  eq("a selection's copy is recorded too", screen.clipboardHistory().join("|") + " " + screen.message.peek(), "selected|one|two copied 2 lines");

  for (let i = 0; i < 60; i++) screen.copy("copy " + String(i));
  let history = screen.clipboardHistory();
  eq("at most 50, newest first, the oldest dropped", String(history.length) + " " + history[0] + " " + history[49], "50 copy 59 copy 10");

  screen.copy("copy 30");
  history = screen.clipboardHistory();
  ok("a repeat inside the cap moves to the front without a duplicate", history[0] === "copy 30" && history.filter((t: string) => t === "copy 30").length === 1 && history.length === 50);
  eq("and the oldest stays the same", history[49], "copy 10");

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
