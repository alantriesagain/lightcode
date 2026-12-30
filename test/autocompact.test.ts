// ffi: @lightstart/plugins/native/ffi.json
// When Claude Code compacts: a press on the status bar's context lists the sizes with the one in
// force marked (asked of the running CLI, a stand-in here), choosing one sends its /autocompact, and
// the CLI's answer, which makes no request, leaves the context and the cache as they were.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsBand } from "@lightstart/harness/runtime/views.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { until } from "@lightstart/test/headless.ts";
import type { Line } from "@lightstart/light/native/tui/lines.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const CLAUDE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const out = (o) => console.log(JSON.stringify(o));
const log = process.argv[process.argv.indexOf("--said") + 1];
let size = "auto";
let n = 0;
const say = (model, text, usage) => {
  n++;
  out({ type: "system", subtype: "init", cwd: process.cwd(), session_id: "11111111-2222-3333-4444-555555555555", tools: [], model: "claude-opus-5-6[1m]", permissionMode: "default" });
  out({ type: "assistant", message: { id: "msg_" + n, type: "message", role: "assistant", model, content: [{ type: "text", text }], usage }, parent_tool_use_id: null });
  out({ type: "result", subtype: "success", is_error: false, result: text, session_id: "11111111-2222-3333-4444-555555555555", total_cost_usd: 0.01, usage, modelUsage: model.startsWith("<") ? {} : { "claude-opus-5-6[1m]": { contextWindow: 1000000 } } });
};
const zero = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    const window = size === "auto" ? 400000 : size === "1m" ? 1000000 : parseInt(size, 10) * 1000;
    const response = m.request.subtype === "get_context_usage" ? { maxTokens: window, autoCompactThreshold: window - 33000, autocompactSource: size === "auto" ? "model-default" : "settings" } : {};
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
  } else if (m.type === "user") {
    const content = m.message.content;
    const text = typeof content === "string" ? content : content[0].text;
    appendFileSync(log, text + "\\n");
    if (text.startsWith("/autocompact ")) {
      size = text.slice(13);
      say("<synthetic>", "Auto-compact window for Opus 5.6 set to " + size + " tokens", zero);
    } else say("claude-opus-5-6", "hello", { input_tokens: 10, cache_read_input_tokens: 299990, cache_creation_input_tokens: 0, output_tokens: 5 });
  }
}).on("close", () => process.exit(0));
`;

const textOf = (l: Line): string => l.runs.map((r) => r.text).join("").replace(/\s+$/, "");

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-autocompact-"));
  const claude = join(folder, "claude.mjs");
  const log = join(folder, "said.txt");
  writeFileSync(claude, CLAUDE);
  chmodSync(claude, 0o755);
  const w = await openLightcode({
    folder,
    before: (w: Lightcode) => {
      w.host.conversation.executable = claude;
      w.host.conversation.extraArgs.push("--said", log);
    },
  });
  const c = w.host.conversation;
  await w.host.session.load(w.host.folder, w.host.hooks);
  const rows = (): string[] => {
    for (const b of w.host.screen.band) if (b.id === "status" && b.view instanceof JsBand) return b.view.lines(200).map(textOf);
    return [];
  };
  const pressContext = (): void => {
    const at = rows().findIndex((r) => r.includes("ctx "));
    for (const b of w.host.screen.band) if (at >= 0 && b.id === "status" && b.view instanceof JsBand) b.view.pressAt(at, rows()[at].indexOf("ctx ") + 1);
  };
  const labels = (): string => (w.host.screen.chooser !== null ? w.host.screen.chooser.labels().join(" | ") : "");
  const said = (): string => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").join(" | ") : "");

  c.send("go", []);
  ok("a turn fills the context", await until(() => rows().join("|").includes("300k/1M") && !c.running, 10000));

  pressContext();
  ok("a press on the context opens the list", await until(() => w.host.screen.chooser !== null, 3000));
  eq("the size in force is marked with where it compacts", labels(), "auto now, at about 367k tokens | 600k at about 567k tokens | 800k at about 767k tokens | 1m at about 967k tokens, the whole window | Compact now");
  w.host.screen.chooser?.pick("800k");
  ok("choosing one sends Claude Code's own command", await until(() => said() === "go | /autocompact 800k" && !c.running, 5000));
  await until(() => !c.running, 3000);
  ok("the answer leaves the context as it was", rows().join("|").includes("300k/1M"));
  ok("and counts no cache miss", !rows().join("|").includes("miss"));

  pressContext();
  ok("the list opens again", await until(() => w.host.screen.chooser !== null, 3000));
  ok("the new size is the one marked", labels().includes("800k now, at about 767k tokens") && labels().startsWith("auto Claude Code's choice for the model"));
  w.host.screen.chooser?.pick("Compact now");
  ok("compacting now is in the same list", await until(() => said().endsWith("| /compact"), 5000));

  w.host.kernel.commands.run("/autocompact 450k");
  ok("a size typed goes as it is", await until(() => said().endsWith("| /autocompact 450k") && !c.running, 5000));
  w.host.kernel.commands.run("/autocompact");
  ok("the list opens without a press", await until(() => w.host.screen.chooser !== null, 3000));
  ok("a size of the user's own is listed and marked", labels().includes("450k now, at about 417k tokens"));

  c.stop();
  await until(() => !c.started, 5000);
  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
