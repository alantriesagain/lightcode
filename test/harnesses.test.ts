// ffi: @lightstart/plugins/native/ffi.json
// Harnesses (src/harnesses, PLAN-harness-kit.md): the one a start is, chosen from --harness,
// --assistant, the trusted folder's config.json and the user's; the built-in plugins each loads; the
// brand, the terminal's title word and the prompt's first sentence it gives; api.state.harness().
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseHarness } from "../src/controllers/run.ts";
import { assistant } from "../src/harnesses/assistant.ts";
import { CODING_PLUGINS, coding } from "../src/harnesses/coding.ts";
import { harnessNamed, harnessNames } from "../src/harnesses/index.ts";
import { jobs } from "../src/harnesses/jobs.ts";
import { fixedPrompt } from "@lightstart/harness/services/project-folder.ts";
import { TrustStore } from "@lightstart/harness/services/trust.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const root = mkdtempSync(join(tmpdir(), "harnesses-"));
try {
  const store = join(root, "store");
  const folder = join(root, "work");
  mkdirSync(store);
  mkdirSync(join(folder, ".lightcode"), { recursive: true });
  const own = join(folder, ".lightcode", "config.json");
  const mine = join(store, "config.json");

  eq("nothing names one: coding", chooseHarness("", false, folder, store, false), "coding");
  writeFileSync(mine, JSON.stringify({ harness: "assistant" }));
  eq("the user's config.json names one", chooseHarness("", false, folder, store, false), "assistant");
  writeFileSync(own, JSON.stringify({ harness: "jobs" }));
  eq("an untrusted folder's config.json is not read", chooseHarness("", false, folder, store, false), "assistant");
  eq("--trust reads it", chooseHarness("", false, folder, store, true), "jobs");
  new TrustStore(store).trust(folder);
  eq("a trusted folder's config.json comes before the user's", chooseHarness("", false, folder, store, false), "jobs");
  eq("--assistant comes before both", chooseHarness("", true, folder, store, false), "assistant");
  eq("--harness comes first", chooseHarness("coding", true, folder, store, false), "coding");
  writeFileSync(own, JSON.stringify({ harness: { model: "anthropic/claude-sonnet-5" } }));
  writeFileSync(mine, JSON.stringify({ harness: { model: "anthropic/claude-sonnet-5" } }));
  eq("an object under \"harness\" is the light agent's old settings, not a name", chooseHarness("", false, folder, store, false), "coding");

  eq("the harnesses, by name", harnessNames().join(","), "coding,assistant,jobs");
  ok("an unknown name is none", harnessNamed("nope") === null && harnessNamed("assistant") === assistant);

  // Every built-in plugin folder loads in some harness, so none is left out by accident.
  const builtins = ["node_modules/@lightstart/harness/plugins", "plugins"].flatMap((dir) =>
    readdirSync(dir)
      .filter((name) => statSync(join(dir, name)).isDirectory())
      .map((name) => name),
  );
  const loose = builtins.filter((id) => !coding.loads(id) && !assistant.loads(id) && !jobs.loads(id));
  eq("every built-in plugin is some harness's", loose.join(","), "");
  ok("coding loads every built-in but the jobs harness's own and fleet", builtins.every((id) => coding.loads(id) || id === "jobs" || id === "fleet"));
  ok("coding does not load fleet, the assistant and jobs harnesses do", !coding.loads("fleet") && assistant.loads("fleet") && jobs.loads("fleet"));
  ok("the jobs harness loads its plugin and the code column, not git or the files", jobs.loads("jobs") && jobs.loads("code") && !jobs.loads("git") && !jobs.loads("files"));
  eq("its columns: the chat, what needs you, the pipeline, the code", jobs.layout.map((c) => c.id).join(","), "chat,now,pipeline,code");
  ok("the assistant loads none of the coding ones", CODING_PLUGINS.every((id) => !assistant.loads(id)) && assistant.loads("chat") && assistant.loads("assistant"));

  ok("the prompt opens with the harness's sentence", fixedPrompt([], true, coding.role).startsWith(coding.role) && fixedPrompt([], true, assistant.role).startsWith(assistant.role));

  const app = join(root, "app");
  mkdirSync(app);
  const w = await openLightcode({ folder: app });
  ok("a start is coding by default, with the code, files and git plugins and no fleet", w.host.harness === coding && w.host.kernel.has("code") && w.host.kernel.has("files") && w.host.kernel.has("git") && !w.host.kernel.has("fleet"));
  eq("its brand", w.shell.menuBar.brand.value, "◆ lightcode");
  eq("a plugin reads it, with the light agent's defaults", w.js.answer("state.harness", "[]").text, '{"name":"coding","title":"lightcode","lightAgent":{"prompt":"","tools":[],"context":[]}}');
  ok("coding keeps light agent's default prompt, tools and context", coding.lightAgent.prompt === "" && coding.lightAgent.tools.length === 0 && coding.lightAgent.context.length === 0);
  closeLightcode(w);

  const w2 = await openLightcode({ folder: app, harness: "assistant" });
  ok("the assistant harness loads no code, files or git plugin", w2.host.harness === assistant && !w2.host.kernel.has("code") && !w2.host.kernel.has("files") && !w2.host.kernel.has("git"));
  ok("and the chat and the assistant's plugins, with fleet", w2.host.kernel.has("chat") && w2.host.kernel.has("sessions") && w2.host.kernel.has("fleet"));
  eq("its brand", w2.shell.menuBar.brand.value, "◆ assistant");
  const hs = JSON.parse(w2.js.answer("state.harness", "[]").text) as { name: string; title: string; lightAgent: { prompt: string; tools: string[]; context: string[] } };
  eq("a plugin reads it, with the assistant's light agent prompt and default tools and context", hs.name + "|" + hs.title + "|" + hs.lightAgent.prompt + "|" + String(hs.lightAgent.tools.length) + "|" + String(hs.lightAgent.context.length), "assistant|lightcode assistant|" + assistant.lightAgent.prompt + "|0|0");
  ok("the assistant's prompt says it is the user's assistant over their sessions", hs.lightAgent.prompt.includes("assistant over their lightcode sessions") && hs.lightAgent.prompt.length > 0);
  closeLightcode(w2);
} finally {
  rmSync(root, { recursive: true, force: true });
}

done();
