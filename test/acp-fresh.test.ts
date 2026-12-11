// ffi: @lightstart/plugins/native/ffi.json
// ACP's fresh session (plugins/acp/acp-agent.ts): the session made at start is not written to yet,
// and resuming it must not delete it. Resuming that same session (what lightcode does after a
// reset: /resume of the session just made) keeps it, so the prompt after it is answered; resuming
// another one deletes it, as an unused session. The fake (test/fake-acp.mjs) records its forget
// command, which opencode would run as `opencode session delete`.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-acp-fresh-"));
  const log = join(folder, "fake.log");
  const forgottenPath = join(folder, "forgotten.log");
  const fake = join(process.cwd(), "test/fake-acp.mjs");
  const w = await openLightcode({
    folder,
    plugins: {
      models: { agents: { fake: ["fake/small", "fake/large"] } },
      acp: {
        agents: {
          fake: {
            name: "Fake",
            command: ["node", fake, "--log", log],
            forget: ["node", fake, "--forget", "{session}", "--forgotten", forgottenPath],
          },
        },
      },
    },
    load: true,
    before: (w: Lightcode) => {
      w.host.session.agentId.value = "fake";
    },
  });
  const c = w.host.conversation;
  const idle = (): boolean => !c.model.running && c.model.pending.length === 0;
  const turn = async (text: string): Promise<boolean> => {
    const before = c.model.turns.length;
    w.host.roles.chat.submit(text);
    return until(() => c.model.turns.length > before && idle());
  };
  const forgotten = (): string => {
    try {
      return readFileSync(forgottenPath, "utf8");
    } catch {
      return "";
    }
  };

  c.prepare();
  ok("a session is made at start", await until(() => c.started && c.sessionId === "fake-1"));
  const first = c.sessionId;

  // The session lightcode just made is the folder's newest, so /resume opens it: reset, then resume.
  w.host.session.resumeSession(first, "");
  ok("the session it made is resumed", await until(() => c.started && c.sessionId === first && !c.model.running));
  ok("a prompt to it is answered", await turn("hello") && c.model.turns[c.model.turns.length - 1].body.children.some((i) => i.text === "Hello, world."));
  ok("the session resumed was not deleted", !forgotten().includes(first));

  // Another session resumed in its place: the fresh one is now unused and deleted.
  c.reset();
  c.prepare();
  ok("a new session after the reset", await until(() => c.started && c.sessionId === "fake-2"));
  const second = c.sessionId;
  w.host.session.resumeSession("past-1", "");
  ok("another session resumed", await until(() => c.sessionId === "past-1" && !c.model.running));
  ok("the fresh session it replaced was deleted", await until(() => forgotten().includes(second)));
  ok("the session resumed was not deleted", !forgotten().includes("past-1"));

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
