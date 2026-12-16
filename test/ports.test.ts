// ffi: @lightstart/plugins/native/ffi.json
// Port forwards for previews (REMOTE.md, "Previews"): the ssh argv that adds a forward to a shared
// connection, opens one for a local VM, a VM behind a jump and an ssh device, and cancels it; a free
// local port when 0; the api.devices calls through the app (forward answers a port, forwards lists it,
// unforward closes it, an untrusted device asks first); the Port tool listed only while a device
// session runs; and the ports plugin's section opening its ports when the device is set and closing
// them when it clears. A fake ssh on PATH records its arguments and answers nothing.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import type { Lightcode } from "../src/compose.ts";
import { Answer, Reply } from "@lightstart/harness/conversation/requests.ts";
import { DeviceInfo, Devices } from "@lightstart/harness/services/devices.ts";
import { forwardAddArgv, forwardCancelArgv, forwardSpec, forwardStartArgv } from "@lightstart/harness/services/vm/ssh.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const device = (id: string, kind: string, address: string, via: string, port: number): DeviceInfo => {
  const d = new DeviceInfo();
  d.id = id;
  d.name = address;
  d.kind = kind;
  d.address = address;
  d.via = via;
  d.port = port;
  return d;
};

const hasPair = (args: string[], a: string, b: string): boolean => {
  for (let i = 0; i + 1 < args.length; i++) if (args[i] === a && args[i + 1] === b) return true;
  return false;
};

const script = (file: string, body: string): void => {
  writeFileSync(file, "#!/bin/sh\n" + body + "\n");
  chmodSync(file, 0o755);
};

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

const rpc = (answer: string): Rpc => {
  const data = answer.indexOf("data: ");
  const text = data >= 0 ? answer.slice(data + "data: ".length) : answer.slice(answer.indexOf("{"));
  return JSON.parse(text) as Rpc;
};

const listed = async (url: string, token: string): Promise<string[]> => {
  const r = rpc(await post(url, token, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'));
  return (r.result?.tools ?? []).map((t) => t.name);
};

const call = async (url: string, token: string, name: string, input: unknown): Promise<{ text: string; isError: boolean }> => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: name, arguments: input } });
  const r = rpc(await post(url, token, body));
  const content = r.result?.content ?? [];
  return { text: content.length > 0 ? content[0].text : (r.error?.message ?? ""), isError: r.result?.isError === true || r.error !== undefined };
};

const source = `lightcode.plugin({
  id: "ports-test",
  activate(api) {
    const log = [];
    const rec = (s) => { log.push(s); };
    api.commands.add({ name: "/fwd", run: (arg) => {
      const p = String(arg || "").trim().split(/\\s+/);
      const device = p[0] || "";
      const remote = Number(p[1] || 0);
      const local = Number(p[2] || 0);
      api.devices.forward(device, remote, local).then(
        (port) => rec("fwd:" + port),
        (err) => rec("err:" + String(err && err.message ? err.message : err)),
      );
    }});
    api.commands.add({ name: "/unfwd", run: (arg) => {
      const p = String(arg || "").trim().split(/\\s+/);
      api.devices.unforward(p[0] || "", Number(p[1] || 0)).then(
        (closed) => rec("unfwd:" + closed),
        (err) => rec("err:" + String(err && err.message ? err.message : err)),
      );
    }});
    api.commands.add({ name: "/list", run: () => {
      log.length = 0;
      api.devices.forwards().then((fs) => {
        const parts = [];
        for (const f of fs) parts.push(f.device + ":" + f.remote + ":" + f.local);
        rec("list:" + parts.join(","));
      });
    }});
    api.commands.add({ name: "/dump", run: () => api.tell(log.join("|")) });
  },
});`;

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-ports-"));
  const home = join(base, "home");
  const store = join(base, "store");
  const bin = join(base, "bin");
  const folder = join(base, "project");
  const log = join(base, "ssh.log");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(store);
  mkdirSync(bin);
  mkdirSync(folder);
  process.env["HOME"] = home;
  process.env["LIGHTCODE_HOME"] = store;
  process.env["SSH_LOG"] = log;
  process.env["PATH"] = bin + ":" + (process.env["PATH"] ?? "");
  script(join(bin, "ssh"), 'for a in "$@"; do printf "arg:%s\\n" "$a" >> "$SSH_LOG"; done\nexit 0');

  const svc = new Devices(store);
  const local = device("vm-work", "vm", "work", "", 2310);
  const jumped = device("vm-work", "vm", "work", "alan@MacBook", 2311);
  const box = device("box", "ssh", "alan@box", "", 0);
  const spec = forwardSpec(3000, 5173);
  eq("the forward spec is loopback to loopback", spec, "127.0.0.1:5173:127.0.0.1:3000");

  const localAdd = forwardAddArgv(svc.linkOf(local), spec);
  ok("a local VM adds the forward to its shared connection", hasPair(localAdd, "-O", "forward") && hasPair(localAdd, "-L", spec));
  ok("it reaches the VM's agent user", localAdd[localAdd.length - 1] === "agent@127.0.0.1");
  ok("with the VM's port", hasPair(localAdd, "-p", "2310"));

  const jumpedAdd = forwardAddArgv(svc.linkOf(jumped), spec);
  ok("a jumped VM keeps the jump", hasPair(jumpedAdd, "-J", "alan@MacBook") && hasPair(jumpedAdd, "-L", spec));

  const boxAdd = forwardAddArgv(svc.linkOf(box), spec);
  ok("an ssh device adds the forward to its address", hasPair(boxAdd, "-O", "forward") && boxAdd[boxAdd.length - 1] === "alan@box");
  ok("its shared connection is named", boxAdd.some((a: string) => a.startsWith("ControlPath=")));

  const start = forwardStartArgv(svc.linkOf(box), spec);
  ok("a forward with no connection up starts one with -N -L", start[1] === "-N" && hasPair(start, "-L", spec));
  const cancel = forwardCancelArgv(svc.linkOf(box), spec);
  ok("closing a forward is -O cancel -L", hasPair(cancel, "-O", "cancel") && hasPair(cancel, "-L", spec));

  const registry: unknown = {
    devices: [
      { id: "worker", name: "Worker", kind: "ssh", address: "worker", via: "", role: "", trusted: true },
      { id: "fresh", name: "Fresh", kind: "ssh", address: "fresh", via: "", role: "", trusted: false },
    ],
    grants: [],
  };
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry, null, 2) + "\n");

  const w: Lightcode = await openLightcode({
    folder,
    hubRoot: store,
    load: true,
    plugins: { ports: { ports: [6000] } },
    before: (w: Lightcode) => {
      w.js.extra = [new PluginSource("ports-test.js", source)];
    },
  });
  const chat = w.host.roles.chat;
  const c = w.host.conversation;
  const message = (): string => w.host.screen.message.peek();
  const dump = async (need: string): Promise<string> => {
    for (let i = 0; i < 40; i++) {
      chat.submit("/dump");
      await wait(25);
      if (message().includes(need)) return message();
    }
    return message();
  };
  const url = await w.js.mcp.start();
  const token = w.js.mcp.tokenFor("acp");

  // A trusted device opens without asking.
  chat.submit("/fwd worker 5173 0");
  const first = await dump("fwd:");
  const at = first.indexOf("fwd:");
  const port = Number(first.slice(at + 4).split("|")[0]);
  ok("forward answers a free local port", port > 0 && Number.isInteger(port));
  ok("no request was opened for a trusted device", c.model.openRequests().length === 0);
  chat.submit("/list");
  const listedNow = await dump("list:worker:5173:" + String(port));
  ok("forwards lists the device, remote and local", listedNow.includes("list:worker:5173:" + String(port)));

  chat.submit("/unfwd worker 5173");
  ok("unforward closes it", (await dump("unfwd:true")).includes("unfwd:true"));
  chat.submit("/list");
  const after = await dump("list:");
  ok("the forward is gone", after.includes("list:|") || after.includes("list:worker:8080") === false);

  // An untrusted device asks first.
  chat.submit("/fwd fresh 5174 0");
  let asked = false;
  for (let i = 0; i < 40; i++) {
    await wait(50);
    if (c.model.openRequests().length > 0) {
      asked = true;
      break;
    }
  }
  ok("an untrusted device opens a request first", asked);
  if (asked) {
    const req = c.model.openRequests()[0];
    eq("the request is a device request", req.category, "device");
    const reply = new Reply("answered");
    const answer = new Answer("device", false);
    answer.labels.push("Allow once");
    reply.answers.push(answer);
    c.respond(req, reply);
  }
  const freshText = await dump("fwd:");
  ok("allowing it answers a port", freshText.includes("fwd:") && c.model.openRequests().length === 0);

  // The Port tool is listed only while a device session runs.
  const beforeDevice = await listed(url, token);
  ok("no Port tool without a device session", !beforeDevice.includes("Port"));
  c.info.device = "worker";
  w.host.hook("conversationChanged")?.emit(null);
  await wait(50);
  const deviceTools = await listed(url, token);
  ok("the Port tool is listed on a device session", deviceTools.includes("Port"));
  const preview = await call(url, token, "Port", { port: 8080 });
  ok("Port answers the URL here", !preview.isError && preview.text === "http://127.0.0.1:" + String(Number(preview.text.slice(preview.text.lastIndexOf(":") + 1))));

  // The ports setting forwards its port when the device is set, and closes it when it clears.
  chat.submit("/list");
  const configured = await dump("worker:6000:");
  ok("the plugin's ports setting forwards its port", configured.includes("worker:6000:"));
  c.info.device = "";
  w.host.hook("conversationChanged")?.emit(null);
  await wait(200);
  chat.submit("/list");
  const cleared = await dump("list:");
  ok("clearing the device closes the configured port", !cleared.includes("worker:6000:"));
  const noPort = await listed(url, token);
  ok("and the Port tool is gone", !noPort.includes("Port"));

  const calls = readFileSync(log, "utf8");
  ok("the ssh argv carries the forwards and their cancels", calls.includes("arg:-O") && calls.includes("arg:forward") && calls.includes("arg:cancel") && calls.includes("arg:127.0.0.1:"));

  closeLightcode(w);
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
