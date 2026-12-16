// ffi: @lightstart/plugins/native/ffi.json
// The note plugin and the records namespace: the Note tool over lightcode's MCP server keeps a note
// with by "agent", the user's /note keeps one with by "user" and says so, an empty text or an
// unknown tag is refused, and with the conversation's journal set to null the call answers false and
// /note says the note was not kept. With the plugin switched off there is no Note tool and no /note.
import { mkdtempSync, rmSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import { Journal } from "@lightstart/harness/conversation/journal.ts";
import { JournalSink, SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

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
}

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A JSON-RPC POST to the server with `token`: its body. */
const post = (url: string, token: string, body: string): Promise<string> =>
  new Promise((resolve) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token } }, (res: IncomingMessage) => {
      let text = "";
      res.on("data", (c: Buffer) => {
        text += c.toString("utf8");
      });
      res.on("end", () => resolve(text));
    });
    req.on("error", (e: Error) => resolve("error " + e.message));
    req.end(body);
  });

/** A test plugin's raw call, so the core's answer can be seen apart from the note plugin's checks. */
const raw = `lightcode.plugin({ id: "raw", activate(api) {
  api.tools.add({ name: "raw_note", input: { type: "object", properties: {} }, call: (args) => api.records.note(String(args.tag), String(args.text), String(args.by)) });
} });`;

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-note-"));
  const w = await openLightcode({
    folder,
    load: true,
    before: (w: Lightcode) => {
      w.js.extra = [new PluginSource("raw.js", raw)];
    },
  });
  const c = w.host.conversation;
  const sink = new FakeSink();
  const journal = new Journal(sink, c, "claude", "project-1", [folder]);
  c.receive(JSON.stringify({ type: "system", subtype: "init", session_id: "session-note", cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] }));
  eq("the journal named the agent's session", journal.meta.agentSession, "session-note");

  const url = await w.js.mcp.start();
  const token = w.js.mcp.tokenFor("claude");
  let rpc = 0;
  const call = async (name: string, args: unknown): Promise<{ text: string; error: boolean }> => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name: name, arguments: args } });
    const answer = await post(url, token, body);
    const line = answer.split("\n").find((l) => l.startsWith("data: "));
    if (line === undefined) return { text: answer, error: true };
    const v = JSON.parse(line.slice(6)) as { result?: { content: { text: string }[]; isError: boolean } };
    return { text: (v.result?.content ?? []).map((part) => part.text).join(""), error: v.result?.isError === true };
  };
  const notes = (): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = [];
    for (const e of sink.events) {
      const fields = recordOf(e.fields);
      if (e.kind === "note" && fields !== null) out.push(fields);
    }
    return out;
  };

  const listed = await post(url, token, '{"jsonrpc":"2.0","id":50,"method":"tools/list"}');
  ok("the Note tool is offered to the agent", listed.includes('"name":"Note"'));

  const before = notes().length;
  const noted = await call("Note", { tag: "decision", text: "  Keep the API stable.  " });
  eq("the tool confirms the note", noted.text, "Noted as a decision.");
  const kept = notes()[notes().length - 1];
  eq("the note keeps the tag, the trimmed text and by agent", [str(kept?.tag), str(kept?.text), str(kept?.by)].join(" / "), "decision / Keep the API stable. / agent");
  eq("one note was added", String(notes().length - before), "1");

  w.host.roles.chat.submit("/note remember the journal");
  const users = notes()[notes().length - 1];
  eq("/note keeps the user's note with by user", [str(users?.tag), str(users?.text), str(users?.by)].join(" / "), "user / remember the journal / user");
  ok("and a notice says it was kept", c.model.lastNoticeIs("Note kept."));

  const empty = await call("Note", { tag: "finding", text: "   " });
  ok("an empty text is not kept", empty.text.includes("not kept") && notes().length === 2);
  const unknown = await call("Note", { tag: "bogus", text: "something" });
  ok("an unknown tag is not kept", unknown.text.includes("not kept") && notes().length === 2);

  const rawBy = await call("raw_note", { tag: "finding", text: "raw text", by: "user" });
  eq("the core keeps a raw note and answers true", rawBy.text, "true");
  const rawKept = notes()[notes().length - 1];
  eq("its by is the one it was given", [str(rawKept?.tag), str(rawKept?.text), str(rawKept?.by)].join(" / "), "finding / raw text / user");
  eq("the core refuses an empty text", (await call("raw_note", { tag: "finding", text: "  " })).text, "false");
  eq("the core refuses an unknown tag", (await call("raw_note", { tag: "bogus", text: "x" })).text, "false");

  c.journal = null;
  eq("without a journal the core answers false", (await call("raw_note", { tag: "decision", text: "x" })).text, "false");
  w.host.roles.chat.submit("/note no journal here");
  ok("/note says it was not kept", c.model.lastNoticeIs("The note was not kept: this session has no journal."));

  closeLightcode(w);

  const off = await openLightcode({ folder, plugins: { note: false }, load: true });
  const offUrl = await off.js.mcp.start();
  const offListed = await post(offUrl, off.js.mcp.tokenFor("claude"), '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  ok("with the plugin off there is no Note tool", !offListed.includes('"name":"Note"'));
  eq("and no /note command", String(off.host.kernel.commands.run("/note hi")), "false");
  closeLightcode(off);

  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
