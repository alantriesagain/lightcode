// ffi: @lightstart/plugins/native/ffi.json
// A plugin's process on a device (REMOTE.md, "What crosses a link"): api.process.spawn with
// `device` runs the command over the device's shared SSH connection, a fake ssh recording its argv
// and running the remote command locally. The plugin reads its stdout and exit, hears the port ssh
// allocated for a `remotePort: 0` forward, does not see ssh's own stderr as the agent's, and stops
// the process by closing stdin. An unknown device fails the spawn through its error callback.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import { done, ok } from "@lightstart/test/assert.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const source = `lightcode.plugin({
  id: "proc-device",
  activate(api) {
    const log = [];
    const rec = (s) => { log.push(s); };
    let a = null;
    let b = null;
    api.commands.add({ name: "/spawn1", run: () => {
      a = api.process.spawn(["sh", "-c", "echo hello; echo agenterr >&2; sleep 0.15"], { device: "worker", forwards: [{ remotePort: 0, localPort: 5555 }] }, {
        lines: (ls) => { for (const l of ls) rec("out:" + l); },
        exit: (c) => rec("exit1:" + c),
        error: (t) => rec("err:" + t.trim()),
        forward: (rp, lp) => rec("forward:" + rp + ":" + lp),
      });
      rec("started1:" + a.started);
    }});
    api.commands.add({ name: "/spawn2", run: () => {
      b = api.process.spawn(["sh", "-c", "cat"], { device: "worker" }, {
        lines: (ls) => { for (const l of ls) rec("out2:" + l); },
        exit: (c) => rec("exit2:" + c),
        error: (t) => rec("err2:" + t.trim()),
      });
      rec("started2:" + b.started);
    }});
    api.commands.add({ name: "/write2", run: () => { b.write("ping"); } });
    api.commands.add({ name: "/stop2", run: () => { b.stop(150); } });
    api.commands.add({ name: "/unknown", run: () => {
      const p = api.process.spawn(["sh", "-c", "true"], { device: "nowhere" }, { error: (t) => rec("errU:" + t.trim()) });
      rec("startedU:" + p.started);
    }});
    api.commands.add({ name: "/dump", run: () => api.tell(log.join("|")) });
  },
});`;

const script = (file: string, body: string): void => {
  writeFileSync(file, "#!/bin/sh\n" + body + "\n");
  chmodSync(file, 0o755);
};

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-process-device-"));
  const home = join(base, "home");
  const store = join(base, "store");
  const bin = join(base, "bin");
  const folder = join(base, "project");
  const log = join(base, "ssh.log");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(store);
  mkdirSync(bin);
  mkdirSync(folder);
  process.env["HOME"] = home;
  process.env["LIGHTCODE_HOME"] = store;
  process.env["SSH_LOG"] = log;
  process.env["PATH"] = bin + ":" + (process.env["PATH"] ?? "");
  const registry: unknown = {
    devices: [{ id: "worker", name: "Worker", kind: "ssh", address: "worker", via: "", role: "", trusted: true }],
    grants: [],
  };
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry, null, 2) + "\n");
  script(
    join(bin, "ssh"),
    [
      'for a in "$@"; do printf "arg:%s\\n" "$a" >> "$SSH_LOG"; done',
      'prev=""',
      'cmd=""',
      'for a in "$@"; do',
      '  if [ "$prev" = "-R" ]; then',
      '    case "$a" in',
      '      0:*) port="${a##*:}"; printf "Allocated port 41234 for remote forward to 127.0.0.1:%s\\n" "$port" >&2 ;;',
      "    esac",
      "  fi",
      '  prev="$a"',
      '  cmd="$a"',
      "done",
      'exec sh -c "$cmd"',
    ].join("\n"),
  );

  const w = await openLightcode({
    folder,
    recordsRoot: join(base, "records"),
    hubRoot: store,
    before: (w) => {
      w.js.extra = [new PluginSource("proc-device.js", source)];
    },
  });
  const chat = w.host.roles.chat;
  const message = (): string => w.host.screen.message.peek();
  const dump = async (need: string): Promise<string> => {
    for (let i = 0; i < 20; i++) {
      chat.submit("/dump");
      await wait(25);
      if (message().includes(need)) return message();
    }
    return message();
  };

  chat.submit("/spawn1");
  const first = await dump("exit1:");
  ok("the process started", first.includes("started1:true"));
  ok("its stdout reaches the plugin", first.includes("out:hello"));
  ok("its exit reaches the plugin", first.includes("exit1:0"));
  ok("the port ssh allocated reaches the plugin", first.includes("forward:41234:5555"));
  ok("the agent's stderr reaches the plugin", first.includes("err:agenterr"));
  ok("ssh's own stderr line does not", !first.includes("Allocated port"));

  const argv = readFileSync(log, "utf8").split("\n").filter((l: string) => l.startsWith("arg:")).map((l: string) => l.slice(4));
  ok("ssh runs without a pty", argv[0] === "-T");
  // With a forward it takes a connection of its own: through a shared one, only the master would hear the port ssh picked.
  ok("ssh with a forward takes its own connection", argv.includes("ControlMaster=no") && argv.includes("ControlPath=none") && !argv.includes("ControlMaster=auto"));
  let forwarded = false;
  for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === "-R" && argv[i + 1] === "0:127.0.0.1:5555") forwarded = true;
  ok("ssh carries the reverse forward", forwarded);
  ok("the command is quoted for the worker shell", argv[argv.length - 1] === "'sh' '-c' 'echo hello; echo agenterr >&2; sleep 0.15'");
  ok("the destination is the device", argv.includes("worker"));

  writeFileSync(log, "");
  chat.submit("/spawn2");
  ok("the second process starts", (await dump("started2:true")).includes("started2:true"));
  chat.submit("/write2");
  ok("a written line comes back", (await dump("out2:ping")).includes("out2:ping"));
  const before = await dump("out2:ping");
  ok("it has not ended before stop", !before.includes("exit2:"));
  chat.submit("/stop2");
  ok("stop closes stdin and it ends", (await dump("exit2:")).includes("exit2:0"));

  chat.submit("/unknown");
  const unknown = await dump("errU:");
  ok("an unknown device fails the spawn with a reason", unknown.includes("startedU:false") && unknown.includes("unknown device: nowhere"));

  closeLightcode(w);
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
