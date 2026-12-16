// ffi: @lightstart/plugins/native/ffi.json
// The app identity: lightcode's defaults given once, the store root following its storeEnv, and
// api.state.app() answered to a plugin with lightcode's values.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppIdentity, identity } from "@lightstart/harness/identity.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const root = mkdtempSync(join(tmpdir(), "identity-"));
try {
  ok("the exported identity is an AppIdentity", identity instanceof AppIdentity);
  eq(
    "its defaults are lightcode's values",
    [identity.name, identity.storeFolder, identity.storeEnv, identity.projectFolder, identity.mcpServer, identity.pluginGlobal].join("|"),
    "lightcode|.lightcode|LIGHTCODE_HOME|.lightcode|lightcode|lightcode",
  );

  const oldHome = process.env[identity.storeEnv];
  try {
    const moved = join(root, "store");
    process.env[identity.storeEnv] = moved;
    eq("the store root follows storeEnv", Store.defaultRoot(), moved);
  } finally {
    if (oldHome === undefined) delete process.env[identity.storeEnv];
    else process.env[identity.storeEnv] = oldHome;
  }
  eq("without storeEnv it is the home folder's storeFolder", Store.defaultRoot(), join(process.env["HOME"] ?? "", identity.storeFolder));

  const folder = join(root, "app");
  mkdirSync(folder);
  const w = await openLightcode({ folder });
  const answered = JSON.parse(w.js.answer("state.app", "[]").text) as { name: string; mcpServer: string; projectFolder: string };
  eq(
    "a plugin reads the app's identity",
    [answered.name, answered.mcpServer, answered.projectFolder].join("|"),
    "lightcode|lightcode|.lightcode",
  );
  closeLightcode(w);
} finally {
  rmSync(root, { recursive: true, force: true });
}

done();
