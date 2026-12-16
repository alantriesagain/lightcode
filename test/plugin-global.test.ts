// ffi: @lightstart/plugins/native/ffi.json
// The plugin global: `harness` and `lightcode` are the same object, whatever the app names its
// global. A plugin registered through `harness.plugin(...)` and one through `lightcode.plugin(...)`
// both run, and both see the same `util`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const viaHarness = `harness.plugin({
  id: "via-harness",
  activate(api) {
    api.commands.add({
      name: "/via-harness",
      run: () => api.tell(JSON.stringify([harness === lightcode, harness.util === lightcode.util, harness.util.width("ab中"), harness.version])),
    });
  },
});`;

const viaLightcode = `lightcode.plugin({
  id: "via-lightcode",
  activate(api) {
    api.commands.add({
      name: "/via-lightcode",
      run: () => api.tell(JSON.stringify([lightcode === harness, lightcode.util === harness.util, lightcode.util.width("ab中"), lightcode.version])),
    });
  },
});`;

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-plugin-global-"));
  const w = await openLightcode({
    folder,
    before: (w: Lightcode) => {
      w.js.extra = [new PluginSource("via-harness.js", viaHarness), new PluginSource("via-lightcode.js", viaLightcode)];
    },
  });
  ok("both register and run", w.host.kernel.has("via-harness") && w.host.kernel.has("via-lightcode") && w.js.errors.length === 0);
  w.host.roles.chat.submit("/via-harness");
  eq("harness registers and sees lightcode as the same object", w.host.screen.message.peek(), "[true,true,4,1]");
  w.host.roles.chat.submit("/via-lightcode");
  eq("lightcode registers and sees harness as the same object", w.host.screen.message.peek(), "[true,true,4,1]");
  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
