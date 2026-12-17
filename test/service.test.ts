// The system services: the systemd unit and launchd plist text for a definition (quoting, XML
// escaping, ~/ expansion, run[0] resolution through a PATH), the built-in hub, config.json's
// "services" parsing, and ServiceManager's install, remove and list commands on Linux and macOS
// with a fake runner and folders under a temporary root.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import {
  EnvVar,
  ProcessRunner,
  RunResult,
  ServiceDefinition,
  ServiceManager,
  ServiceManagerOptions,
  ServiceRunner,
  ServiceTextOptions,
  builtInServices,
  expandHome,
  hubDefinition,
  launchdPlist,
  parseServices,
  resolveExecutable,
  systemdUnit,
} from "../src/services/system-service.ts";

class FakeRunner extends ServiceRunner {
  commands: string[][] = [];
  code = 0;
  out = "";

  run(argv: string[]): RunResult {
    this.commands.push(argv.slice());
    const result = new RunResult();
    result.code = this.code;
    result.out = this.out;
    return result;
  }
}

const textOptions = (home: string, path: string, storeRoot: string, executable = ""): ServiceTextOptions => {
  const o = new ServiceTextOptions();
  o.home = home;
  o.path = path;
  o.storeRoot = storeRoot;
  o.executable = executable;
  return o;
};

const managerOptions = (platform: string, root: string): ServiceManagerOptions => {
  const o = new ServiceManagerOptions();
  o.platform = platform;
  o.home = join(root, "home");
  o.storeRoot = join(root, "store");
  o.path = "/usr/local/bin:/usr/bin";
  o.uid = 501;
  o.systemdDir = join(root, "systemd-user");
  o.launchAgentsDir = join(root, "LaunchAgents");
  return o;
};

const schema = (s: ServiceDefinition): string => {
  const env: string[] = [];
  for (const e of s.env) env.push(e.key + "=" + e.value);
  return s.name + " | " + s.run.join(",") + " | " + s.dir + " | " + env.join(",");
};

const main = async (): Promise<void> => {
  const home = "/home/alan";
  const path = "/usr/local/bin:/usr/bin";

  // The systemd unit: each argument double quoted, backslash, quote, $ and % escaped, PATH set.
  const def = new ServiceDefinition(
    "ai-host",
    ["/usr/local/bin/node", "main.ts", "--say", "hello world $HOME", "100%"],
    "~/Projects/ai host",
    [new EnvVar("KEY", "value")],
  );
  eq(
    "the systemd unit text",
    systemdUnit(def, textOptions(home, path, "/home/alan/.lightcode")),
    [
      "[Unit]",
      "Description=lightcode service ai-host",
      "",
      "[Service]",
      'WorkingDirectory=/home/alan/Projects/ai host',
      'ExecStart="/usr/local/bin/node" "main.ts" "--say" "hello world $$HOME" "100%%"',
      'Environment="PATH=/usr/local/bin:/usr/bin"',
      'Environment="KEY=value"',
      "Restart=on-failure",
      "RestartSec=5",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
  );

  // The launchd plist: XML escaping of & < > " ', PATH and env, logs under the store.
  const xmlDef = new ServiceDefinition(
    "ai-host",
    ["/usr/local/bin/node", "a&b", "x < y", '"quoted"', "it's"],
    "/home/alan/proj",
    [new EnvVar("KEY", 'a&b<c>"d"\'e')],
  );
  const log = "/home/alan/.lightcode/logs/service-ai-host.log";
  eq(
    "the launchd plist text",
    launchdPlist(xmlDef, textOptions(home, path, "/home/alan/.lightcode")),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key>",
      "  <string>dev.lightcode.ai-host</string>",
      "  <key>ProgramArguments</key>",
      "  <array>",
      "    <string>/usr/local/bin/node</string>",
      "    <string>a&amp;b</string>",
      "    <string>x &lt; y</string>",
      "    <string>&quot;quoted&quot;</string>",
      "    <string>it&apos;s</string>",
      "  </array>",
      "  <key>WorkingDirectory</key>",
      "  <string>/home/alan/proj</string>",
      "  <key>EnvironmentVariables</key>",
      "  <dict>",
      "    <key>PATH</key>",
      "    <string>/usr/local/bin:/usr/bin</string>",
      "    <key>KEY</key>",
      "    <string>a&amp;b&lt;c&gt;&quot;d&quot;&apos;e</string>",
      "  </dict>",
      "  <key>RunAtLoad</key>",
      "  <true/>",
      "  <key>KeepAlive</key>",
      "  <dict>",
      "    <key>SuccessfulExit</key>",
      "    <false/>",
      "  </dict>",
      "  <key>StandardOutPath</key>",
      "  <string>" + log.replace(/&/g, "&amp;") + "</string>",
      "  <key>StandardErrorPath</key>",
      "  <string>" + log.replace(/&/g, "&amp;") + "</string>",
      "</dict>",
      "</plist>",
      "",
    ].join("\n"),
  );

  // ~/ expansion.
  eq("~/ expands against the home folder", expandHome("~/Projects/x", home), "/home/alan/Projects/x");
  eq("~ becomes the home folder", expandHome("~", home), home);
  eq("an absolute folder is left alone", expandHome("/srv/app", home), "/srv/app");

  // run[0] resolution through a given PATH.
  eq(
    "a command is resolved through PATH",
    resolveExecutable("node", "/opt/node/bin:/usr/bin", (p: string) => p === "/opt/node/bin/node"),
    "/opt/node/bin/node",
  );
  eq(
    "an absolute command is kept as it is",
    resolveExecutable("/usr/bin/node", "/opt/node/bin", (p: string) => p === "/opt/node/bin/node"),
    "/usr/bin/node",
  );
  eq("a command missing from PATH resolves to nothing", resolveExecutable("missing", "/usr/bin", () => false), "");

  // The built-in hub.
  eq(
    "the built-in hub runs this binary with --hub and LIGHTCODE_HOME when set",
    schema(hubDefinition("/usr/bin/lightcode", home, "/data/store")),
    "hub | /usr/bin/lightcode,--hub | /home/alan | LIGHTCODE_HOME=/data/store",
  );
  eq(
    "without LIGHTCODE_HOME the hub has no environment",
    schema(hubDefinition("/usr/bin/lightcode", home, "")),
    "hub | /usr/bin/lightcode,--hub | /home/alan | ",
  );
  eq("the built-in services list holds the hub", String(builtInServices("/usr/bin/lightcode", home, "").length), "1");

  // Config parsing.
  const good = parseServices(
    JSON.stringify({
      services: {
        "ai-host": {
          run: ["node", "main.ts", "--lan"],
          dir: "~/Projects/lightos/system/ai/host",
          env: { KEY: "value" },
        },
      },
    }),
    home,
  );
  eq("a good config entry parses", good.errors.length + " " + good.services.length, "0 1");
  eq(
    "with its run, expanded dir and env",
    schema(good.services[0]),
    "ai-host | node,main.ts,--lan | /home/alan/Projects/lightos/system/ai/host | KEY=value",
  );
  const missingRun = parseServices(JSON.stringify({ services: { "no-run": { dir: "/srv/x" } } }), home);
  ok(
    "a missing run is one clear error naming the service",
    missingRun.services.length === 0 && missingRun.errors.length === 1 && missingRun.errors[0].includes("no-run") && missingRun.errors[0].includes("run"),
  );
  const badName = parseServices(JSON.stringify({ services: { "Bad_Name": { run: ["node"] } } }), home);
  ok(
    "a bad name is one clear error",
    badName.services.length === 0 && badName.errors.length === 1 && badName.errors[0].includes("Bad_Name"),
  );
  const noServices = parseServices('{"plugins":{}}', home);
  eq("a config without services has none and no errors", String(noServices.services.length + noServices.errors.length), "0");

  // ServiceManager on Linux: install, state, list, remove.
  const root = mkdtempSync(join(tmpdir(), "lightcode-service-"));
  try {
    const linuxRunner = new FakeRunner();
    const linux = new ServiceManager(linuxRunner, managerOptions("linux", root));
    const app = new ServiceDefinition("ai-host", ["/opt/app/bin/server", "--lan"], "/srv/app");
    eq("before install: not installed", linux.state("ai-host"), "not installed");
    linuxRunner.out = "active\n";
    const installed = linux.install(app);
    ok("Linux install succeeds", installed.ok);
    const unitPath = join(root, "systemd-user", "lightcode-ai-host.service");
    ok("the unit file is written", existsSync(unitPath));
    eq(
      "the unit text is the hub's expected unit text",
      readFileSync(unitPath, "utf8"),
      systemdUnit(app, textOptions(join(root, "home"), "/usr/local/bin:/usr/bin", join(root, "store"), "/opt/app/bin/server")),
    );
    eq(
      "Linux install runs daemon-reload then enable --now",
      linuxRunner.commands.map((c: string[]) => c.join(" ")).join(" | "),
      "systemctl --user daemon-reload | systemctl --user enable --now lightcode-ai-host.service | systemctl --user is-active lightcode-ai-host.service",
    );
    const refusedRunner = new FakeRunner();
    refusedRunner.out = "inactive\n";
    const refused = new ServiceManager(refusedRunner, managerOptions("linux", root)).install(app);
    ok("an install systemd does not start fails", !refused.ok);
    eq("and says so", refused.message, "installed ai-host, but it is inactive (journalctl --user -u lightcode-ai-host.service)");
    linuxRunner.out = "active\n";
    linuxRunner.code = 0;
    eq("active reads running", linux.state("ai-host"), "running");
    eq("list reports the state", linux.list([app])[0].state, "running");
    eq("list asks is-active", linuxRunner.commands[linuxRunner.commands.length - 1].join(" "), "systemctl --user is-active lightcode-ai-host.service");
    linuxRunner.out = "inactive\n";
    linuxRunner.code = 3;
    eq("inactive reads stopped", linux.state("ai-host"), "stopped");
    linuxRunner.commands = [];
    linuxRunner.out = "";
    linuxRunner.code = 0;
    const removed = linux.remove("ai-host");
    ok("Linux remove succeeds", removed.ok);
    ok("the unit file is deleted", !existsSync(unitPath));
    eq(
      "Linux remove disables, deletes and reloads",
      linuxRunner.commands.map((c: string[]) => c.join(" ")).join(" | "),
      "systemctl --user disable --now lightcode-ai-host.service | systemctl --user daemon-reload",
    );
    eq("after remove: not installed", linux.state("ai-host"), "not installed");

    // ServiceManager on macOS: install, state, list, remove.
    const macRunner = new FakeRunner();
    const mac = new ServiceManager(macRunner, managerOptions("darwin", root));
    const appMac = new ServiceDefinition("ai-host", ["/opt/app/bin/server", "--lan"], "/srv/app");
    eq("macOS before install: not installed", mac.state("ai-host"), "not installed");
    const macInstalled = mac.install(appMac);
    ok("macOS install succeeds", macInstalled.ok);
    const plistPath = join(root, "LaunchAgents", "dev.lightcode.ai-host.plist");
    ok("the plist file is written", existsSync(plistPath));
    eq(
      "the plist text is the expected plist",
      readFileSync(plistPath, "utf8"),
      launchdPlist(appMac, textOptions(join(root, "home"), "/usr/local/bin:/usr/bin", join(root, "store"), "/opt/app/bin/server")),
    );
    ok("the log folder is made", existsSync(join(root, "store", "logs")));
    eq(
      "macOS install boots out (ignored) then bootstraps",
      macRunner.commands.map((c: string[]) => c.join(" ")).join(" | "),
      "launchctl bootout gui/501/dev.lightcode.ai-host | launchctl bootstrap gui/501 " + plistPath,
    );
    macRunner.out = "state = running\npid = 123\n";
    eq("a plist with state = running reads running", mac.state("ai-host"), "running");
    eq("macOS list reports the state", mac.list([appMac])[0].state, "running");
    eq("list asks launchctl print", macRunner.commands[macRunner.commands.length - 1].join(" "), "launchctl print gui/501/dev.lightcode.ai-host");
    macRunner.out = "state = waiting\n";
    eq("another state reads stopped", mac.state("ai-host"), "stopped");
    macRunner.commands = [];
    const macRemoved = mac.remove("ai-host");
    ok("macOS remove succeeds", macRemoved.ok);
    ok("the plist is deleted", !existsSync(plistPath));
    eq(
      "macOS remove boots out",
      macRunner.commands.map((c: string[]) => c.join(" ")).join(" | "),
      "launchctl bootout gui/501/dev.lightcode.ai-host",
    );

    // An unsupported platform.
    const other = new ServiceManager(new FakeRunner(), managerOptions("win32", root));
    ok("another platform says services are not supported", other.supportError().includes("not supported") && !other.install(app).ok);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  ok("ProcessRunner exists", new ProcessRunner() instanceof ServiceRunner);
  done();
};

await main();
