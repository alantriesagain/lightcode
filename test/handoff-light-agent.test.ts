// ffi: @lightstart/plugins/native/ffi.json
// /handoff harness: the Claude conversation becomes the harness session's own history. Its first
// session/new carries the transcript in _meta.lightcode.seed, the session file holds the Claude
// prompt and reply as messages, and a later /new session starts without the seed.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@lightstart/harness/services/store.ts";
import settings from "../src/controllers/settings.ts";
import sessionHolder from "../src/controllers/session.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import type { Lightcode } from "../src/compose.ts";

const fixtures = join(process.cwd(), "test", "fixtures");
const fakeClaude = join(process.cwd(), "test", "fake-claude.mjs");

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-handoff-harness-"));
  const folder = join(base, "repo");
  mkdirSync(folder, { recursive: true });
  const root = join(base, "records");
  const home = join(base, "home");
  const hh = join(base, "harness-home");
  const trace = join(base, "harness.log");
  const fixture = join(base, "model.jsonl");
  writeFileSync(fixture, ['{"match":"after","text":"Seeded answer."}'].join("\n") + "\n");
  const mainPath = join(process.cwd(), "node_modules", "@lightstart", "harness", "light-agent", "main.ts");
  const config: unknown = {
    acp: {
      agents: {
        "light-agent": {
          name: "light agent",
          command: ["node", mainPath, "--light-agent", "--light-agent-home", hh, "--log", trace, "--light-agent-fake", fixture],
          own: true,
        },
      },
    },
  };
  const w = await openLightcode({
    folder,
    recordsRoot: root,
    plugins: config,
    load: true,
    before: async (opened: Lightcode) => {
      const store = new Store(home);
      settings.current.store = store;
      opened.host.conversation.executable = fakeClaude;
      opened.host.conversation.extraArgs.push("--fixture", join(fixtures, "turn.ndjson"));
      await opened.host.session.useStore(store);
      opened.host.session.setTrusted(true);
    },
  });
  const session = w.host.session;
  const c = w.host.conversation;
  sessionHolder.registerCommands();
  const idle = (): boolean => !c.model.running && c.model.pending.length === 0;
  const turn = async (text: string): Promise<boolean> => {
    const before = c.model.turns.length;
    c.send(text, []);
    return until(() => c.model.turns.length > before && idle(), 15000);
  };

  ok("a Claude turn", await turn("hello"));
  w.host.roles.chat.submit("/handoff harness");
  ok("the session is handed to the light agent", await until(() => session.agentId.peek() === "light-agent" && c.agent.id() === "light-agent", 10000));
  ok("the light agent answers with the seeded conversation", await turn("after"));
  eq("its reply", c.model.turns[c.model.turns.length - 1].body.children.filter((i) => i.kind === 0).map((i) => i.text).join("|"), "Seeded answer.");

  // The first session/new carried the transcript; the file it wrote holds the Claude exchange.
  const log = readFileSync(trace, "utf8");
  const created = log.split('"method":"session/new"').length - 1;
  ok("the first light agent session/new carried the seed", created === 1 && log.includes('"seed":"{\\"v\\":1') && log.includes("hello"));
  const dir = join(hh, "harness", "sessions", realpathSync(folder).replace(/[^A-Za-z0-9]/g, "-"));
  const file = readdirSync(dir).find((n) => n.endsWith(".jsonl")) ?? "";
  const written = file.length > 0 ? readFileSync(join(dir, file), "utf8") : "";
  ok("its session file holds the Claude prompt and reply", written.includes('"text":"hello"') && written.includes("PONG"));

  // A new session starts without the seed.
  c.reset();
  c.prepare();
  ok("a new light agent session", await until(() => readFileSync(trace, "utf8").split('"method":"session/new"').length - 1 === 2, 10000));
  const second = readFileSync(trace, "utf8").split('"method":"session/new"')[2] ?? "";
  ok("the second session/new carries no seed", !second.slice(0, 400).includes('"seed"'));

  closeLightcode(w);
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
