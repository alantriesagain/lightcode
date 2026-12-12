// ffi: @lightstart/plugins/native/ffi.json
// The toolset plugin: with its section's serve on, lightcode's tool set (Read, Write, Edit, Bash,
// BashOutput, BashStop, Grep, Glob, LS) is on the MCP server for an ACP agent and kept from Claude
// Code, which has its own. A Read runs without a request; an Edit opens a permission request, and
// allowing it edits the file and answers with the change's path, texts and patch as a JSON block;
// denying answers an error and leaves the file; an "allow for this session" lets the next Edit of
// the tool through without a request; a path outside the session's folders is refused. With serve
// off (or the plugin switched off) none of the tools is listed.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lightcode } from "../src/compose.ts";
import { KeyEvent } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

/** A JSON-RPC POST to the server with `token`: the body's text. */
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

interface Rpc {
  result?: { tools?: { name: string }[]; content?: { type: string; text: string }[]; isError?: boolean };
  error?: { message: string };
}

/** The JSON-RPC message of a plain or event-stream answer. */
const rpc = (answer: string): Rpc => {
  const data = answer.indexOf("data: ");
  const text = data >= 0 ? answer.slice(data + "data: ".length) : answer.slice(answer.indexOf("{"));
  return JSON.parse(text) as Rpc;
};

const listed = async (url: string, token: string): Promise<string[]> => {
  const r = rpc(await post(url, token, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'));
  return (r.result?.tools ?? []).map((t) => t.name);
};

/** Call tool `name` with `input`: its text and whether it failed. */
const call = async (url: string, token: string, name: string, input: unknown): Promise<{ text: string; isError: boolean }> => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: name, arguments: input } });
  const r = rpc(await post(url, token, body));
  const content = r.result?.content ?? [];
  return { text: content.length > 0 ? content[0].text : (r.error?.message ?? ""), isError: r.result?.isError === true || r.error !== undefined };
};

const TOOLS = ["Read", "Write", "Edit", "Bash", "BashOutput", "BashStop", "Grep", "Glob", "LS"];

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-toolset-plugin-"));
  const outside = mkdtempSync(join(tmpdir(), "lightcode-toolset-plugin-outside-"));
  const doc = join(folder, "doc.txt");
  const denyFile = join(folder, "deny.txt");
  const keep = join(folder, "keep.txt");
  const aside = join(outside, "away.txt");
  writeFileSync(doc, "one\ntwo\nthree\n");
  writeFileSync(denyFile, "no\n");
  writeFileSync(keep, "a\n");
  writeFileSync(aside, "elsewhere\n");

  const w: Lightcode = await openLightcode({ folder, plugins: { toolset: { serve: "on" } }, load: true });
  const c = w.host.conversation;
  const panel = w.chat.pane.panel;
  const mcp = w.js.mcp;
  const url = await mcp.start();
  const acp = mcp.tokenFor("acp");
  const claude = mcp.tokenFor("claude");

  const forAcp = await listed(url, acp);
  ok("the tools are listed for an ACP agent", TOOLS.every((name) => forAcp.includes(name)));
  const forClaude = await listed(url, claude);
  ok("and kept from Claude Code", TOOLS.every((name) => !forClaude.includes(name)));

  const read = await call(url, acp, "Read", { file_path: "doc.txt" });
  ok("a Read runs without a request", !read.isError && read.text.includes("one") && read.text.includes("three") && c.model.openRequests().length === 0);

  // An Edit asks; allowing it edits the file and answers with the diff.
  const editing = call(url, acp, "Edit", { file_path: "doc.txt", old_string: "two", new_string: "TWO" });
  ok("an Edit opens a request", await until(() => c.model.openRequests().length > 0 && panel.active, 3000));
  const ask = c.model.openRequests()[0];
  eq("the request says what it edits", ask.questions[0].question, "Edit doc.txt");
  eq("with allow once, allow for the session and deny", ask.questions[0].options.map((o) => o.label).join(","), "Allow once,Allow for this session,Deny");
  panel.key(new KeyEvent("char", "1", false, false, false), true);
  const edited = await editing;
  ok("allowing it edits the file", !edited.isError && readFileSync(doc, "utf8") === "one\nTWO\nthree\n");
  ok("and answers with the diff fields", edited.text.includes('"path"') && edited.text.includes('"oldText"') && edited.text.includes('"newText"') && edited.text.includes('"patch"') && edited.text.includes("TWO"));

  // Denying answers an error and leaves the file.
  const reading = await call(url, acp, "Read", { file_path: "deny.txt" });
  ok("the second file is read", !reading.isError);
  const denying = call(url, acp, "Edit", { file_path: "deny.txt", old_string: "no", new_string: "yes" });
  ok("a second Edit opens a request", await until(() => c.model.openRequests().length > 0 && panel.active, 3000));
  panel.key(new KeyEvent("char", "3", false, false, false), true);
  const denied = await denying;
  ok("denying answers an error saying so", denied.isError && denied.text.includes("denied"));
  eq("and leaves the file", readFileSync(denyFile, "utf8"), "no\n");

  // Allow for the session lets the next Edit of the tool through without a request.
  const readingKeep = await call(url, acp, "Read", { file_path: "keep.txt" });
  ok("the third file is read", !readingKeep.isError);
  const first = call(url, acp, "Edit", { file_path: "keep.txt", old_string: "a", new_string: "b" });
  ok("an Edit asks once", await until(() => c.model.openRequests().length > 0 && panel.active, 3000));
  panel.key(new KeyEvent("char", "2", false, false, false), true);
  const allowed = await first;
  ok("allow for the session lets it run", !allowed.isError && readFileSync(keep, "utf8") === "b\n");
  await until(() => c.model.openRequests().length === 0);
  const second = call(url, acp, "Edit", { file_path: "keep.txt", old_string: "b", new_string: "c" });
  await wait(200);
  ok("and the next Edit of the tool asks nothing", c.model.openRequests().length === 0);
  const again = await second;
  ok("and edits", !again.isError && readFileSync(keep, "utf8") === "c\n");

  // A path outside the session's folders is refused.
  const outsideRead = await call(url, acp, "Read", { file_path: aside });
  ok("a path outside the folder is refused", outsideRead.isError && outsideRead.text.includes("outside"));
  ok("and the file is not read", !outsideRead.text.includes("elsewhere"));

  closeLightcode(w);

  // With serve off, nothing is listed.
  const off = await openLightcode({ folder, plugins: { toolset: { serve: "off" } } });
  const offUrl = await off.js.mcp.start();
  const offNames = await listed(offUrl, off.js.mcp.tokenFor("acp"));
  ok("with serve off nothing is listed", TOOLS.every((name) => !offNames.includes(name)));
  closeLightcode(off);

  // The plugin switched off lists nothing either.
  const switched = await openLightcode({ folder, plugins: { toolset: false } });
  const switchedUrl = await switched.js.mcp.start();
  const switchedNames = await listed(switchedUrl, switched.js.mcp.tokenFor("acp"));
  ok("switched off, nothing is listed", TOOLS.every((name) => !switchedNames.includes(name)));
  closeLightcode(switched);

  // With serve "auto" (the default), the tools are on the server while the session's agent runs on a
  // device and gone while it runs here. The ACP device entry sets the session's device in an info
  // event before it asks for lightcode's MCP server, so the tools are listed by the time the agent
  // lists them after session/new.
  const devBase = mkdtempSync(join(tmpdir(), "lightcode-toolset-auto-"));
  const devHome = join(devBase, "home");
  const devStore = join(devBase, "store");
  const devBin = join(devBase, "bin");
  const devSshLog = join(devBase, "ssh.log");
  const devRemoteLog = join(devBase, "remote.log");
  const devLocalLog = join(devBase, "local.log");
  mkdirSync(join(devHome, ".ssh"), { recursive: true });
  mkdirSync(devStore);
  mkdirSync(devBin);
  writeFileSync(join(devStore, "devices.json"), JSON.stringify({ devices: [{ id: "worker", name: "Worker", kind: "ssh", address: "worker", via: "", role: "", trusted: true }], grants: [] }, null, 2) + "\n");
  writeFileSync(join(devBin, "ssh"), ["#!/bin/sh", 'for a in "$@"; do printf "arg:%s\\n" "$a" >> "$SSH_LOG"; done', 'prev=""', 'cmd=""', 'for a in "$@"; do', '  if [ "$prev" = "-R" ]; then', '    case "$a" in', '      0:*) port="${a##*:}"; printf "Allocated port 41235 for remote forward to 127.0.0.1:%s\\n" "$port" >&2 ;;', '    esac', '  fi', '  prev="$a"', '  cmd="$a"', 'done', 'exec sh -c "$cmd"', ""].join("\n"));
  chmodSync(join(devBin, "ssh"), 0o755);
  process.env["HOME"] = devHome;
  process.env["LIGHTCODE_HOME"] = devStore;
  process.env["SSH_LOG"] = devSshLog;
  process.env["PATH"] = devBin + ":" + (process.env["PATH"] ?? "");
  const fake = join(process.cwd(), "test/fake-acp.mjs");
  const auto = await openLightcode({
    folder: realpathSync(folder),
    hubRoot: devStore,
    load: true,
    plugins: {
      acp: {
        agents: {
          local: { name: "Local", command: ["node", fake, "--log", devLocalLog] },
          remote: { name: "Remote", device: "worker", command: ["node", fake, "--log", devRemoteLog] },
        },
      },
      toolset: { serve: "auto" },
    },
    before: (w: Lightcode) => {
      w.host.session.agentId.value = "local";
    },
  });
  const autoConv = auto.host.conversation;
  autoConv.prepare();
  ok("the local entry starts", await until(() => autoConv.started && autoConv.sessionId.length > 0));
  const autoUrl = await auto.js.mcp.start();
  const autoToken = auto.js.mcp.tokenFor("acp");
  const localNames = await listed(autoUrl, autoToken);
  ok("with auto a local agent gets no tools", !localNames.includes("Read") && !localNames.includes("Bash"));

  auto.host.session.useAgent("remote");
  autoConv.prepare();
  ok("the device entry starts", await until(() => autoConv.started && autoConv.info.device === "worker"));
  const deviceNames = await listed(autoUrl, autoToken);
  ok("the tools are listed once a device session starts", TOOLS.every((name) => deviceNames.includes(name)));

  autoConv.stop();
  ok("the device state clears when the agent stops", await until(() => autoConv.info.device === "", 5000));
  const stoppedNames = await listed(autoUrl, autoToken);
  ok("and the tools are gone", TOOLS.every((name) => !stoppedNames.includes(name)));
  closeLightcode(auto);
  rmSync(devBase, { recursive: true, force: true });

  rmSync(folder, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
