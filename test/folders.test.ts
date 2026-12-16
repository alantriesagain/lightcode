// ffi: @lightstart/plugins/native/ffi.json
// The session's folders (ASSISTANT.md, Folders and access): api.folders lists the folder the
// session started in, adds another (through a link, keeping its real path), records a folder.add
// event and the meta's folders, refuses one already there or a file, /add-folder lists them with no
// path, Claude Code gets the other ones as --add-dir at its next start, and a resumed session gets
// its folders back from its record.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { Journal } from "@lightstart/harness/conversation/journal.ts";
import { IDLE, JournalSink, SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

const fixtures = join(process.cwd(), "test", "fixtures");
const fake = join(process.cwd(), "test", "fake-claude.mjs");

class Captured {
  agent = "";
  session = "";
  kind = "";
  at = 0;
  fields: unknown = null;
}

class FakeSink extends JournalSink {
  events: Captured[] = [];
  metas: unknown[] = [];

  event(agent: string, session: string, kind: string, at: number, fields: unknown): void {
    const e = new Captured();
    e.agent = agent;
    e.session = session;
    e.kind = kind;
    e.at = at;
    e.fields = fields;
    this.events.push(e);
  }

  meta(m: SessionRecordMeta): void {
    this.metas.push(m.toJson());
  }

  lastMeta(): Record<string, unknown> | null {
    return recordOf(this.metas[this.metas.length - 1]);
  }
}

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The folders api, callable from a test's own plugin. */
const probe = `lightcode.plugin({ id: "folders-probe", activate(api) {
  api.commands.add({ name: "/flist", run: () => api.tell(api.folders.list().join("|")) });
  api.commands.add({ name: "/fadd", run: (path) => api.tell(api.folders.add(path) ? "yes" : "no") });
} });`;

/** The CLI's recorded argv as text, one argument per line. */
const argvOf = (path: string): string => readFileSync(path, "utf8");
/** The values after every `name` flag. */
const allFlags = (argv: string, name: string): string[] => {
  const out: string[] = [];
  let at = argv.indexOf("\n" + name + "\n");
  while (at >= 0) {
    const rest = argv.slice(at + name.length + 2);
    const end = rest.search(/\n--/);
    out.push((end < 0 ? rest : rest.slice(0, end)).trim());
    at = argv.indexOf("\n" + name + "\n", at + 1);
  }
  return out;
};

const main = async (): Promise<void> => {
  const root = realPath(mkdtempSync(join(tmpdir(), "lightcode-folders-")));
  const folder = join(root, "start");
  const second = join(root, "second");
  const third = join(root, "third");
  const link = join(root, "second-link");
  const projects = join(root, "projects");
  const file = join(root, "file.txt");
  writeFileSync(file, "not a folder");
  mkdirSync(folder);
  mkdirSync(second);
  mkdirSync(third);
  mkdirSync(projects);
  symlinkSync(second, link);
  const args = join(root, "args.txt");
  const fixture = join(fixtures, "turn.ndjson");

  const w = await openLightcode({
    folder,
    load: true,
    plugins: { claude: { projects } },
    before: async (w: Lightcode) => {
      w.host.conversation.executable = fake;
      w.host.conversation.extraArgs.push("--fixture", fixture, "--record-args", args);
      await w.host.session.useStore(null);
      w.js.extra = [new PluginSource("folders-probe.js", probe)];
    },
  });
  const c = w.host.conversation;
  const sink = new FakeSink();
  new Journal(sink, c, "claude", "project-1", [realPath(folder)]);
  const tell = (text: string): string => {
    w.host.kernel.commands.run(text);
    return w.host.screen.message.peek();
  };

  // The session's first folder, and an id so the journal writes at once.
  c.receive(JSON.stringify({ type: "system", subtype: "init", session_id: "session-folders", cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] }));
  eq("list answers the folder the session started in, by its real path", tell("/flist"), realPath(folder));

  // A second folder, given through a link: its real path is kept.
  eq("the second folder is added through its link", tell("/fadd " + link), "yes");
  eq("list has both, the first first", tell("/flist"), realPath(folder) + "|" + realPath(second));
  const add = sink.events[sink.events.length - 1];
  const fields = recordOf(add.fields);
  eq("a folder.add event records the path and mode", add.kind + " " + str(fields?.path) + " " + str(fields?.mode), "folder.add " + realPath(second) + " write");
  eq("and the meta keeps the folders", strs(sink.lastMeta()?.folders).join("|"), realPath(folder) + "|" + realPath(second));

  // Already there, or not a folder.
  eq("adding the same folder again is refused", tell("/fadd " + link), "no");
  eq("adding a file is refused", tell("/fadd " + file), "no");

  // /add-folder with no path lists them, and says so when one is added.
  ok("/add-folder with no path lists the folders", tell("/add-folder").startsWith("folders: ") && tell("/add-folder").includes(realPath(second)));
  ok("/add-folder adds a path and says the agent gets it at the turn's end", tell("/add-folder " + third) === realPath(third) + " added; the agent gets it when its turn ends");

  // Claude Code's next start has the other folders as --add-dir.
  rmSync(args, { force: true });
  c.send("go", []);
  ok("the next start carries --add-dir for each folder after the first", await until(() => c.started && readFileSafe(args).length > 0, 10000) && allFlags(argvOf(args), "--add-dir").join("|") === realPath(second) + "|" + realPath(third));
  ok("Claude Code's process is started scoped", readFileSync(join(process.cwd(), "node_modules", "@lightstart", "harness", "plugins", "claude", "index.ts"), "utf8").includes("scoped: true"));
  ok("an ACP agent's process is started scoped too", readFileSync(join(process.cwd(), "node_modules", "@lightstart", "harness", "plugins", "acp", "acp-agent.ts"), "utf8").includes("scoped: true"));

  // A resumed session gets its folders back from its record.
  const record = new SessionRecordMeta();
  record.id = "session-folders";
  record.agent = "claude";
  record.project = "project-1";
  record.folder = realPath(folder);
  record.folders.push(realPath(folder));
  record.folders.push(realPath(second));
  record.state = IDLE;
  record.model = "claude-test";
  const records = w.host.session.records;
  if (records !== null) records.records.writeStore(record);
  c.reset();
  eq("a new session starts with the first folder alone", c.folders.join("|"), folder);
  c.resume("session-folders", "");
  eq("a resumed session restores its folders", c.folders.join("|"), realPath(folder) + "|" + realPath(second));

  closeLightcode(w);
  rmSync(root, { recursive: true, force: true });
  done();
};

const readFileSafe = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

main();
