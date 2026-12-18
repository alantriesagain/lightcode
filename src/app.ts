// lightcode's app config: the name, the terminal host, the flags the interface takes and its stores.
// The host parses the flags strictly before any controller starts, and a controller reads them
// from `app.args`. The `main` store is the folder's: its session and skill records as JSONL files in
// `<folder>/.lightcode/` (a widecode .widecode/ renamed to it first), the assistant's own folder with
// --assistant, or memory with --ephemeral, so such a run leaves nothing behind.
import { join, resolve } from "node:path";
import { defineApp } from "@lightstart/app";
import { projectFolder } from "./services/rename.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { identity } from "@lightstart/harness/identity.ts";

export default defineApp({
  name: "lightcode",
  host: "tui",
  root: "app-root",
  args: {
    dir: { description: "The folder (default: where it was launched)" },
    agent: { description: "The agent to talk to: claude (default, Claude Code), or one a plugin brings" },
    claude: { description: "The CLI (default: `claude` on PATH, then ~/.local/bin/claude)" },
    model: { description: "The model for new sessions (default: the models plugin's first, opus[1m])" },
    effort: { description: "The effort level" },
    resume: { description: "Open a session of this folder" },
    task: { description: "The task this session works on (a task id in the folder's project)" },
    open: { description: "A file to show at start, relative to the folder" },
    prompt: { description: "A message to send as the session's first, once the folder is trusted" },
    log: { description: "The log's file (default: one of this run's own in ~/" + identity.storeFolder + "/logs, as config.json's \"log\" says)" },
    "no-log": { flag: true, description: "Log to no file (stdout is the screen)" },
    selftest: { description: "A scripted check (selftest.ts)" },
    "fake-fixture": { description: "The fixture the fake CLI replays" },
    ephemeral: { flag: true, description: "Sessions are not saved (--no-session-persistence)" },
    trust: { flag: true, description: "Trust the folder for this run" },
    harness: { description: "The kind of work: coding (default), assistant or jobs; else the trusted folder's or the user's config.json \"harness\"" },
    assistant: { flag: true, description: "Open lightcode as the assistant, in its own folder (~/" + identity.storeFolder + "/assistant)" },
    service: { description: "A system service command: list, install <name>, remove <name>" },
    "container-login": { description: "Log an agent's container home in: --container-login <agent> [--login-home <name>] [--copy-host]" },
    "login-home": { description: "The container home name for --container-login" },
    "copy-host": { flag: true, description: "Copy the host's own agent state into the home before logging in (--container-login)" },
    "api-key": { flag: true, description: "Log Codex's container in with OPENAI_API_KEY from the environment (--container-login codex)" },
  },
  stores: {
    main: {
      adapter: (args) => (args.flag("ephemeral") ? "memory" : "jsonl"),
      at: (args) =>
        args.flag("assistant")
          ? join(Store.defaultRoot(), "assistant", identity.projectFolder)
          : projectFolder(resolve(args.string("dir") ?? process.cwd())),
    },
  },
});
