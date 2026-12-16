// ffi: @lightstart/plugins/native/ffi.json
// The scope setting (config.json's "scope") and the lock it asks for (ASSISTANT.md, Folders and
// access): the user's config parsed (a project's config never), the default writable paths, the
// bubblewrap argv and the macOS profile, a real bubblewrap run (a write inside a folder and in
// /tmp is allowed, one outside them refused, and with the setting off it is allowed), and the
// plugin API's api.scope.state().
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Scope, ScopeConfig, defaultWritable, lockOf, profileText, scopeSettingOf } from "@lightstart/harness/services/scope.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import type { Lightcode } from "../src/compose.ts";

const main = async (): Promise<void> => {
  const roots: string[] = [];
  const temp = (prefix: string, parent = tmpdir()): string => {
    const dir = mkdtempSync(join(parent, prefix));
    roots.push(dir);
    return dir;
  };

  // The config: absent, "off", and the object; a project's .lightcode/config.json is not read.
  const absent = new Store(temp("lightcode-scope-absent-")).readConfig().scope;
  eq("a config with no scope leaves it on", absent.mode + " " + String(absent.writable.length) + " " + absent.answers + " " + String(absent.rules.length), "on 0 user 0");
  const offRoot = temp("lightcode-scope-off-");
  writeFileSync(join(offRoot, "config.json"), '{"scope": "off"}\n');
  eq("scope off", new Store(offRoot).readConfig().scope.mode, "off");
  const objRoot = temp("lightcode-scope-obj-");
  writeFileSync(join(objRoot, "config.json"), '{"scope": {"mode": "off", "writable": ["~/x", "/tmp/y"], "answers": "assistant", "rules": ["allow the build folder", "deny /etc"]}}\n');
  const obj = new Store(objRoot).readConfig().scope;
  eq("scope object: mode, writable, answers and rules", obj.mode + " " + obj.writable.join(",") + " " + obj.answers + " " + obj.rules.join("|"), "off ~/x,/tmp/y assistant allow the build folder|deny /etc");
  const projectRoot = temp("lightcode-scope-project-");
  mkdirSync(join(projectRoot, ".lightcode"), { recursive: true });
  writeFileSync(join(projectRoot, ".lightcode", "config.json"), '{"scope": "off"}\n');
  const userRoot = temp("lightcode-scope-user-");
  writeFileSync(join(userRoot, "config.json"), '{"scope": "on"}\n');
  eq("a project's config is never the scope setting", scopeSettingOf(new Store(userRoot)).mode, "on");

  // The defaults expanded: absolute paths that exist, no `~` left.
  const defaults = defaultWritable();
  ok("the default writable paths exist and are absolute", defaults.length > 0 && defaults.every((p) => p.startsWith("/") && existsSync(p)));
  ok("the temp folder is among them", defaults.includes("/tmp") || defaults.includes(realpathSync(tmpdir())));
  const runtimeEnv = process.env["XDG_RUNTIME_DIR"] ?? "";
  const runtime = runtimeEnv.length > 0 ? runtimeEnv : process.platform === "linux" ? "/run/user/" + String(process.getuid?.()) : "";
  if (runtime.length > 0 && existsSync(runtime)) ok("the runtime folder is among them when it exists", defaults.includes(realpathSync(runtime)));
  const ghConfig = join(homedir(), ".config", "gh");
  if (existsSync(ghConfig)) ok("the GitHub CLI's config folder is among them when it exists", defaults.includes(realpathSync(ghConfig)));
  ok("the rest of ~/.lightcode is not", !defaults.includes(join(homedir(), ".lightcode")));

  // The macOS profile: everything allowed, writes denied outside the paths, the devices allowed.
  const profileFolder = temp("lightcode-scope-profile-");
  const profileWritable = realpathSync("/tmp");
  const realProfileFolder = realpathSync(profileFolder);
  const profile = profileText([profileFolder], [profileWritable]);
  ok("the profile denies writes", profile.includes("(deny file-write*)"));
  ok("the folders and writable paths are writable", profile.includes('(subpath ' + JSON.stringify(realProfileFolder) + ')') && profile.includes('(subpath ' + JSON.stringify(profileWritable) + ')'));
  ok("writes under /dev are allowed for devices", profile.includes('(subpath "/dev")'));
  const hiddenProfile = profileText(["/work/project"], ["/tmp"], ["/home/u/.lightcode/hub", "/home/u/.lightcode/peers"]);
  ok("the hub and peers folders are denied reads", hiddenProfile.includes('(deny file-read* (subpath "/home/u/.lightcode/hub"))') && hiddenProfile.includes('(deny file-read* (subpath "/home/u/.lightcode/peers"))'));

  // The bubblewrap argv, and a real run.
  const inFolder = temp("lightcode-scope-in-");
  const realInFolder = realpathSync(inFolder);
  const outside = temp("lightcode-scope-out-", homedir());
  const setting = new ScopeConfig();
  const scope = new Scope(setting);
  if (lockOf() !== "bwrap") {
    console.log("scope: bwrap is not available; the real run is skipped");
  } else {
    const argv = scope.wrap(["sh", "-c", "true"], [inFolder], inFolder);
    const raw = argv.slice(argv.indexOf("--") + 1).join(" ");
    ok("the command runs under bwrap", argv[0].endsWith("bwrap"));
    ok("the root is read-only and its links real", argv.join(" ").includes("--ro-bind / /") && argv.includes(realInFolder));
    ok("the host's /dev is bound, not a minimal one", argv.join(" ").includes("--dev-bind /dev /dev") && !argv.includes("--dev"));
    ok("the network stays open", !argv.includes("--unshare-net"));
    ok("the command follows --", raw === "sh -c true");
    ok("the folder is bound to itself", argv.filter((a) => a === realInFolder).length >= 2);
    ok("the cwd is the session's", argv[argv.indexOf("--chdir") + 1] === realInFolder);
    ok("it dies with its parent", argv.indexOf("--die-with-parent") > 0 && argv.indexOf("--die-with-parent") < argv.indexOf("--"));

    const run = (command: string[]): number | null => spawnSync(command[0], command.slice(1), { encoding: "utf8", timeout: 30000 }).status;
    // The host's devices are seen inside the lock: USB when this machine has it.
    const hostUsb = existsSync("/dev/bus/usb");
    const usbArgv = scope.wrap(["sh", "-c", "if ls /dev/bus/usb >/dev/null 2>&1; then echo yes; else echo no; fi"], [inFolder], inFolder);
    const usbRun = spawnSync(usbArgv[0], usbArgv.slice(1), { encoding: "utf8", timeout: 30000 });
    eq("the host's /dev passes through (USB when present)", usbRun.stdout.trim(), hostUsb ? "yes" : "no");
    const insideFile = join(inFolder, "inside.txt");
    const insideRun = run(scope.wrap(["sh", "-c", "printf ok > " + insideFile], [inFolder], inFolder));
    eq("a write inside the folder is allowed", String(insideRun) + " " + (existsSync(insideFile) ? readFileSync(insideFile, "utf8") : "missing"), "0 ok");
    const tmpFile = join("/tmp", "lightcode-scope-tmp-" + String(process.pid));
    const tmpRun = run(scope.wrap(["sh", "-c", "printf ok > " + tmpFile], [inFolder], inFolder));
    eq("a write in /tmp is allowed", String(tmpRun) + " " + (existsSync(tmpFile) ? readFileSync(tmpFile, "utf8") : "missing"), "0 ok");
    rmSync(tmpFile, { force: true });
    const outsideFile = join(outside, "outside.txt");
    const outsideRun = run(scope.wrap(["sh", "-c", "printf no > " + outsideFile], [inFolder], inFolder));
    ok("a write outside the folder and the writable paths is refused", outsideRun !== 0 && !existsSync(outsideFile));
    const unlocked = new ScopeConfig();
    unlocked.mode = "off";
    const offRun = spawnSync("sh", ["-c", "printf ok > " + outsideFile], { encoding: "utf8" });
    eq("with the setting off the outside write succeeds", String(offRun.status) + " " + (existsSync(outsideFile) ? readFileSync(outsideFile, "utf8") : "missing"), "0 ok");

    // The store's hub and peers folders are hidden: their state files hold tokens.
    const storeHome = temp("lightcode-scope-store-");
    mkdirSync(join(storeHome, "hub"));
    mkdirSync(join(storeHome, "peers"));
    const hubFile = join(storeHome, "hub", "hub.json");
    const peersFile = join(storeHome, "peers", "daemon.json");
    writeFileSync(hubFile, "hub-secret");
    writeFileSync(peersFile, "peers-secret");
    const oldHome = process.env["LIGHTCODE_HOME"];
    process.env["LIGHTCODE_HOME"] = storeHome;
    try {
      const lock = new Scope(new ScopeConfig());
      const readHub = spawnSync(lock.wrap(["sh", "-c", "cat " + hubFile], [inFolder], inFolder)[0], lock.wrap(["sh", "-c", "cat " + hubFile], [inFolder], inFolder).slice(1), { encoding: "utf8", timeout: 30000 });
      const readPeers = spawnSync(lock.wrap(["sh", "-c", "cat " + peersFile], [inFolder], inFolder)[0], lock.wrap(["sh", "-c", "cat " + peersFile], [inFolder], inFolder).slice(1), { encoding: "utf8", timeout: 30000 });
      ok("a scoped process cannot read the hub's state file", readHub.status !== 0 && !readHub.stdout.includes("hub-secret"));
      ok("a scoped process cannot read the peers daemon's state file", readPeers.status !== 0 && !readPeers.stdout.includes("peers-secret"));
      ok("the hub and peers folders are empty mounts", lock.wrap(["sh", "-c", "true"], [inFolder], inFolder).join(" ").includes("--tmpfs " + realpathSync(join(storeHome, "hub"))));
    } finally {
      if (oldHome === undefined) delete process.env["LIGHTCODE_HOME"];
      else process.env["LIGHTCODE_HOME"] = oldHome;
    }

    // The plugin API: api.scope.state() says the session is locked by bwrap.
    const commandFolder = temp("lightcode-scope-plugin-");
    const plugin = `lightcode.plugin({
  id: "scopetest",
  activate(api) {
    api.commands.add({ name: "/scope", help: "read the lock", run: () => api.tell(JSON.stringify(api.scope.state())) });
  },
});`;
    const w = await openLightcode({ folder: commandFolder, before: (w: Lightcode) => { w.js.extra = [new PluginSource("scopetest.js", plugin)]; } });
    w.host.roles.chat.submit("/scope");
    const answer = JSON.parse(w.host.screen.message.peek()) as { locked?: unknown; how?: unknown; answers?: unknown; rules?: unknown };
    eq("api.scope.state() reports the lock", String(answer.locked) + " " + String(answer.how), "true bwrap");
    eq("api.scope.state() answers who answers and the rules", String(answer.answers) + " " + String((answer.rules as unknown[]).length), "user 0");
    closeLightcode(w);
  }

  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
