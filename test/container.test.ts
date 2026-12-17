// ffi: @lightstart/plugins/native/ffi.json
// Agents in rootless Podman containers (PLAN-docker-agents.md, phase 1a): config.json's "containers"
// parsed (defaults, invalid values ignored, home names, homes longest match, ~ expansion), the
// Container service's home choice, info, run argv (program basename or an agent's command override,
// --add-dir mounts, MCP port and config folder, env, mounts read-only or rw, dedup), shell lines,
// and the run through the app with test/fake-podman.mjs: a listed agent's spawn and run go through
// the engine, its lines arrive, removal is logged after exit, api.process.container answers; with
// no containers section (or only a project's .lightcode/config.json) nothing goes through the fake.
// The approval mode a containerized agent starts in is the configured one unless a mode was saved.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Container, containersSettingOf } from "@lightstart/harness/services/container.ts";
import { ContainerAgent, ContainerHome, ContainerMount, ContainersConfig, Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import type { Lightcode } from "../src/compose.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

interface Logged {
  args: string[];
}

const calls = (file: string): Logged[] => {
  if (!existsSync(file)) return [];
  const out: Logged[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    out.push({ args: JSON.parse(line) as string[] });
  }
  return out;
};

const valueAfter = (argv: string[], flag: string): string => {
  for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === flag) return argv[i + 1];
  return "";
};

const allAfter = (argv: string[], flag: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === flag) out.push(argv[i + 1]);
  return out;
};

const main = async (): Promise<void> => {
  const roots: string[] = [];
  const temp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };
  const oldHome = process.env["HOME"] ?? "";
  const oldEnv = process.env["FAKE_PODMAN_LOG"];
  const oldPass = process.env["TEST_CONTAINER_ENV"];

  try {
    // Config parsing: absent means off, valid values read, invalid values fall back.
    const absent = new Store(temp("lightcode-container-absent-")).readConfig().containers;
    eq(
      "a config with no containers leaves it off with the defaults",
      [absent.engine, absent.home, absent.approval, String(absent.homes.length), String(absent.env.length), String(absent.mounts.length), String(absent.agents.length)].join(" "),
      "podman default full 0 0 0 0",
    );

    const validRoot = temp("lightcode-container-valid-");
    writeFileSync(
      join(validRoot, "config.json"),
      JSON.stringify({
        containers: {
          engine: "my-engine",
          home: "work",
          homes: { "/proj": "proj", "~/other": "personal" },
          env: ["ANTHROPIC_API_KEY", "FOO"],
          mounts: ["/ro/path", "/rw/path:rw"],
          approval: "auto",
          agents: {
            claude: { image: "localhost/lightcode/claude:2.1.282" },
            opencode: { image: "ghcr.io/anomalyco/opencode:1.19.5", command: ["opencode"], home: "work" },
          },
        },
      }) + "\n",
    );
    const valid = new Store(validRoot).readConfig().containers;
    eq("valid engine, home and approval", valid.engine + " " + valid.home + " " + valid.approval, "my-engine work auto");
    eq("valid homes", valid.homes.map((h: ContainerHome) => h.folder + "=" + h.home).sort().join(","), "/proj=proj,~/other=personal");
    eq("valid env", valid.env.join(","), "ANTHROPIC_API_KEY,FOO");
    eq("valid mounts", valid.mounts.map((m: ContainerMount) => m.path + (m.writable ? ":rw" : ":ro")).join(","), "/ro/path:ro,/rw/path:rw");
    eq(
      "valid agents",
      valid.agents
        .map((a: ContainerAgent) => a.id + ":" + a.image + ":" + a.command.join(" ") + ":" + a.home)
        .sort()
        .join(","),
      "claude:localhost/lightcode/claude:2.1.282::,opencode:ghcr.io/anomalyco/opencode:1.19.5:opencode:work",
    );

    const badRoot = temp("lightcode-container-bad-");
    writeFileSync(
      join(badRoot, "config.json"),
      JSON.stringify({
        containers: {
          engine: "",
          home: "bad/name",
          homes: { "/good": "good", "/bad": "bad name", "/empty": "" },
          env: ["A", "A", "", 7],
          mounts: ["/ro", "/rw:rw", 9, "   "],
          approval: "yolo",
          agents: {
            noimg: { home: "work" },
            claude: { image: "img" },
            badhome: { image: "img2", home: "../bad" },
            emptycmd: { image: "", command: ["x"] },
            opencode: { image: "img3", command: ["opencode", "  ", "--flag"], home: "work" },
          },
        },
      }) + "\n",
    );
    const bad = new Store(badRoot).readConfig().containers;
    eq("invalid engine, home and approval fall back", bad.engine + " " + bad.home + " " + bad.approval, "podman default full");
    writeFileSync(join(badRoot, "config.json"), JSON.stringify({ containers: { approval: "plan" } }) + "\n");
    eq("plan is never a starting approval", new Store(badRoot).readConfig().containers.approval, "full");
    eq("invalid homes are ignored", bad.homes.map((h: ContainerHome) => h.folder + "=" + h.home).join(","), "/good=good");
    eq("invalid env entries are ignored and deduped", bad.env.join(","), "A");
    eq("mounts keep only valid entries", bad.mounts.map((m: ContainerMount) => m.path + (m.writable ? ":rw" : ":ro")).join(","), "/ro:ro,/rw:rw");
    eq(
      "agents without an image are ignored and an invalid home inherits",
      bad.agents
        .map((a: ContainerAgent) => a.id + ":" + a.image + ":" + a.command.join(" ") + ":" + a.home)
        .sort()
        .join(","),
      "badhome:img2::,claude:img::,opencode:img3:opencode --flag:work",
    );

    // A project's .lightcode/config.json is never the containers setting: only the user's store config counts.
    const userRoot = temp("lightcode-container-user-");
    writeFileSync(join(userRoot, "config.json"), JSON.stringify({ containers: { engine: "user-engine", agents: { claude: { image: "user-image" } } } }) + "\n");
    const projectRoot = temp("lightcode-container-project-");
    mkdirSync(join(projectRoot, ".lightcode"), { recursive: true });
    writeFileSync(
      join(projectRoot, ".lightcode", "config.json"),
      JSON.stringify({ containers: { engine: "project-engine", mounts: ["/project/mount"], agents: { claude: { image: "project-image" } } } }) + "\n",
    );
    const userSetting = containersSettingOf(new Store(userRoot));
    eq("the store's config is the setting", userSetting.engine + " " + (userSetting.agents[0]?.image ?? ""), "user-engine user-image");
    const offRoot = temp("lightcode-container-off-");
    eq("with no containers in the store a project's cannot turn it on", String(containersSettingOf(new Store(offRoot)).agents.length), "0");

    // Homes: the agent's own, the longest matching folder, the default home, created on use.
    const homeFolder = temp("lightcode-container-home-");
    process.env["HOME"] = homeFolder;
    const storeRoot = temp("lightcode-container-store-");
    const workspace = temp("lightcode-container-workspace-");
    const inside = join(workspace, "inside");
    const deeper = join(inside, "deeper");
    const tildeProject = join(homeFolder, "work-project");
    mkdirSync(inside);
    mkdirSync(deeper);
    mkdirSync(tildeProject);
    const config = new ContainersConfig();
    config.home = "default-home";
    config.homes = [
      new ContainerHome(workspace, "workspace-home"),
      new ContainerHome(inside, "inside-home"),
      new ContainerHome(deeper, "deeper-home"),
      new ContainerHome("~/work-project", "tilde-home"),
    ];
    config.agents = [
      new ContainerAgent("claude", "img-claude", [], ""),
      new ContainerAgent("opencode", "img-open", ["opencode"], "opencode-home"),
    ];
    const svc = new Container(config, storeRoot);
    eq("an unlisted agent is not listed", String(svc.listed("nope")), "false");
    eq("a listed agent is listed", String(svc.listed("claude")), "true");
    const homeDir = (name: string): string => join(storeRoot, "containers", "homes", name);
    const deepHome = svc.homeOf("claude", deeper);
    eq("the longest folder match wins", deepHome, realpathSync(homeDir("deeper-home")));
    ok("the chosen home is created", existsSync(homeDir("deeper-home")));
    eq("a folder inside a match uses that home", svc.homeOf("claude", inside), realpathSync(homeDir("inside-home")));
    eq("a folder outside every rule uses the default home", svc.homeOf("claude", temp("lightcode-container-other-")), realpathSync(homeDir("default-home")));
    eq("a ~ path in homes matches", svc.homeOf("claude", tildeProject), realpathSync(homeDir("tilde-home")));
    eq("an agent's own home wins over the folder rules", svc.homeOf("opencode", deeper), realpathSync(homeDir("opencode-home")));

    const info = svc.info("claude", deeper);
    ok(
      "info names the engine, image and home and creates the home",
      info !== null && info.engine === "podman" && info.image === "img-claude" && info.home === realpathSync(homeDir("deeper-home")) && existsSync(info.home),
    );
    eq("info is null for an unlisted agent", String(svc.info("nope", deeper)), "null");

    // wrap: the engine argv with flags, mounts, env, MCP port and folder, and dedup.
    const wrapRoot = temp("lightcode-container-wrap-store-");
    process.env["HOME"] = homeFolder;
    const cwd = temp("lightcode-container-cwd-");
    const folder2 = temp("lightcode-container-folder2-");
    const add1 = temp("lightcode-container-add1-");
    const add2 = temp("lightcode-container-add2-");
    const mcpDir = temp("lightcode-container-mcp-");
    const mountRo = temp("lightcode-container-mount-ro-");
    const mountRw = temp("lightcode-container-mount-rw-");
    const tildeMount = join(homeFolder, "mounted-tilde");
    mkdirSync(tildeMount);
    const missingMount = join(tmpdir(), "lightcode-container-missing-" + String(process.pid));
    const wrapConfig = new ContainersConfig();
    wrapConfig.engine = "fake-podman";
    wrapConfig.home = "work";
    wrapConfig.homes = [new ContainerHome(cwd, "cwd-home")];
    wrapConfig.env = ["ANTHROPIC_API_KEY", "FOO"];
    wrapConfig.mounts = [
      new ContainerMount(mountRo, false),
      new ContainerMount(missingMount, false),
      new ContainerMount(mountRw, true),
      new ContainerMount("~/mounted-tilde", false),
    ];
    wrapConfig.agents = [
      new ContainerAgent("claude", "localhost/lightcode/claude:2.1.282", [], ""),
      new ContainerAgent("opencode", "ghcr.io/anomalyco/opencode:1.19.5", ["opencode", "--extra", "--flag"], "work"),
    ];
    const wrapSvc = new Container(wrapConfig, wrapRoot);
    const run = wrapSvc.wrap(
      "claude",
      ["/home/u/.local/bin/claude", "-p", "go", "--add-dir", add1, "--add-dir=" + add2, "--add-dir", missingMount],
      [cwd, folder2],
      cwd,
      4321,
      mcpDir,
    );
    const expectedHome = realpathSync(join(wrapRoot, "containers", "homes", "cwd-home"));
    ok("the container name is lightcode-<pid>-<n>", new RegExp("^lightcode-" + String(process.pid) + "-[0-9]+$").test(run.name));
    const argv = run.argv;
    eq("the engine is run, interactive without a tty, removed and init", argv.slice(0, 4).join(" "), "fake-podman run -i --rm");
    ok("the engine starts with --init", argv.includes("--init"));
    eq("--name is the container's", valueAfter(argv, "--name"), run.name);
    eq("the label carries lightcode's pid", valueAfter(argv, "--label"), "lightcode.pid=" + String(process.pid));
    ok("the user namespace keeps the uid", argv.includes("--userns=keep-id"));
    eq("the network forwards the MCP port", valueAfter(argv, "--network"), "pasta:-T,4321");
    const envs = allAfter(argv, "-e");
    ok("HOME and the autoupdater are set", envs.includes("HOME=" + expectedHome) && envs.includes("DISABLE_AUTOUPDATER=1"));
    ok("the configured env names pass through", envs.includes("ANTHROPIC_API_KEY") && envs.includes("FOO"));
    const mounts = allAfter(argv, "-v");
    const mountOf = (path: string): string[] => mounts.filter((m: string) => m === path + ":" + path || m === path + ":" + path + ":ro");
    const realCwd = realpathSync(cwd);
    const realFolder2 = realpathSync(folder2);
    const realAdd1 = realpathSync(add1);
    const realAdd2 = realpathSync(add2);
    const realMcp = realpathSync(mcpDir);
    const realMountRo = realpathSync(mountRo);
    const realMountRw = realpathSync(mountRw);
    const realTilde = realpathSync(tildeMount);
    ok("the home is mounted writable", mounts.includes(expectedHome + ":" + expectedHome));
    ok("the cwd, folders and --add-dir paths are mounted writable", [realCwd, realFolder2, realAdd1, realAdd2].every((p: string) => mounts.includes(p + ":" + p)));
    ok("the MCP config folder is mounted read-only", mounts.includes(realMcp + ":" + realMcp + ":ro"));
    ok("config mounts are read-only or rw as configured", mounts.includes(realMountRo + ":" + realMountRo + ":ro") && mounts.includes(realMountRw + ":" + realMountRw));
    ok("~ in mounts expands to the home folder", mounts.includes(realTilde + ":" + realTilde + ":ro"));
    ok("nonexistent mounts are skipped", !mounts.some((m: string) => m.startsWith(realpathSync(tmpdir()) + "/lightcode-container-missing")) && !mounts.some((m: string) => m.includes("lightcode-container-missing")));
    const once: [string, string][] = [
      ["home", expectedHome],
      ["cwd", realCwd],
      ["folder2", realFolder2],
      ["add1", realAdd1],
      ["add2", realAdd2],
      ["mcp", realMcp],
      ["mount-ro", realMountRo],
      ["mount-rw", realMountRw],
      ["tilde", realTilde],
    ];
    for (const [label, p] of once) eq("the path is mounted once: " + label, String(mountOf(p).length), "1");
    eq("the workdir is the cwd", valueAfter(argv, "-w"), realCwd);
    const entry = argv.indexOf("--entrypoint");
    ok("--entrypoint names the program's basename, then the image", entry >= 0 && argv.slice(entry, entry + 3).join(" ") === "--entrypoint claude localhost/lightcode/claude:2.1.282");
    eq("the rest of the command follows the image", argv.slice(entry + 3).join(" "), "-p go --add-dir " + add1 + " --add-dir=" + add2 + " --add-dir " + missingMount);

    const override = wrapSvc.wrap("opencode", ["/home/u/.local/bin/opencode", "acp", "--model", "m"], [cwd], cwd, 0, "");
    ok("with no MCP port the network is plain pasta", valueAfter(override.argv, "--network") === "pasta");
    const open = override.argv.indexOf("--entrypoint");
    ok(
      "an agent's command replaces the program and goes before the rest of the arguments",
      open >= 0 && override.argv.slice(open).join(" ") === "--entrypoint opencode ghcr.io/anomalyco/opencode:1.19.5 --extra --flag acp --model m",
    );
    ok("the sequence counts each run", override.name !== run.name && Number(override.name.slice(override.name.lastIndexOf("-") + 1)) === Number(run.name.slice(run.name.lastIndexOf("-") + 1)) + 1);
    ok("an empty MCP folder mounts nothing", !allAfter(override.argv, "-v").some((m: string) => m.startsWith(realMcp + ":")));

    const shell = wrapSvc.wrapShell("opencode", "printf hi", [cwd], cwd, 0, "");
    const shellAt = shell.argv.indexOf("--entrypoint");
    ok(
      "wrapShell runs the shell line with sh -c",
      shellAt >= 0 && shell.argv.slice(shellAt).join(" ") === "--entrypoint sh ghcr.io/anomalyco/opencode:1.19.5 -c printf hi",
    );
    eq("wrapShell keeps the workdir", valueAfter(shell.argv, "-w"), realCwd);
    eq("removeArgv removes by force", wrapSvc.removeArgv("lightcode-1-2").join(" "), "fake-podman rm -f lightcode-1-2");

    // Through the app: a listed agent's process runs through fake-podman, its lines arrive, and
    // the container is removed after it exits; a shell line runs in a container too.
    const fakePodman = join(process.cwd(), "test/fake-podman.mjs");
    chmodSync(fakePodman, 0o755);
    const appFolder = temp("lightcode-container-app-");
    const appStore = temp("lightcode-container-app-store-");
    const podmanLog = join(temp("lightcode-container-log-"), "podman.jsonl");
    process.env["FAKE_PODMAN_LOG"] = podmanLog;
    process.env["TEST_CONTAINER_ENV"] = "kept";
    writeFileSync(
      join(appStore, "config.json"),
      JSON.stringify({
        scope: "off",
        containers: {
          engine: fakePodman,
          env: ["TEST_CONTAINER_ENV"],
          agents: { echo: { image: "localhost/test/echo:1" } },
        },
      }) + "\n",
    );
    const plugin = `lightcode.plugin({
  id: "proc-container",
  activate(api) {
    const log = [];
    const rec = (s) => { log.push(s); };
    const cwd = ${JSON.stringify(appFolder)};
    let proc = null;
    api.commands.add({ name: "/spawn", run: () => {
      proc = api.process.spawn(["sh", "-c", "echo hello-host; printf 'from\\ncontainer\\n'"], { cwd, container: "echo", scoped: true }, {
        lines: (ls) => { for (const l of ls) rec("out:" + l); },
        exit: (c) => rec("exit:" + c),
        error: (t) => rec("err:" + t.trim()),
      });
      rec("started:" + proc.started);
    }});
    api.commands.add({ name: "/run", run: () => {
      api.process.run("printf run-line", "", 10000, { container: "echo", cwd }).then(
        (r) => rec("run:" + r.code + ":" + r.out.trim()),
        (e) => rec("runerr:" + e.message),
      );
    }});
    api.commands.add({ name: "/info", run: () => rec("info:" + JSON.stringify(api.process.container("echo"))) });
    api.commands.add({ name: "/default", run: () => rec("default:" + JSON.stringify(api.process.container("echo"))) });
    api.commands.add({ name: "/none", run: () => rec("none:" + JSON.stringify(api.process.container("claude"))) });
    api.commands.add({ name: "/dump", run: () => api.tell(log.join("|")) });
  },
});`;
    const store = new Store(appStore);
    const w = await openLightcode({
      folder: appFolder,
      state: store.stateFile(),
      before: async (opened: Lightcode) => {
        await opened.host.session.useStore(store);
        opened.js.extra = [new PluginSource("proc-container.js", plugin)];
      },
    });
    const chat = w.host.roles.chat;
    const message = (): string => w.host.screen.message.peek();
    const dump = async (need: string): Promise<string> => {
      for (let i = 0; i < 80; i++) {
        chat.submit("/dump");
        await wait(25);
        if (message().includes(need)) return message();
      }
      return message();
    };

    chat.submit("/info");
    const infoText = await dump("info:");
    let infoAnswer: { engine?: unknown; image?: unknown; home?: unknown } | null = null;
    try {
      const startAt = infoText.indexOf("info:");
      infoAnswer = JSON.parse(infoText.slice(startAt + 5)) as { engine?: unknown; image?: unknown; home?: unknown };
    } catch {
      infoAnswer = null;
    }
    ok(
      "api.process.container answers engine, image and home, the home not made before the agent starts",
      infoAnswer !== null &&
        infoAnswer.engine === fakePodman &&
        infoAnswer.image === "localhost/test/echo:1" &&
        typeof infoAnswer.home === "string" &&
        infoAnswer.home === join(appStore, "containers", "homes", "default") &&
        !existsSync(infoAnswer.home),
    );
    chat.submit("/none");
    ok("api.process.container answers null for an unlisted agent", (await dump("none:")).includes("none:null"));

    chat.submit("/spawn");
    const spawned = await dump("exit:");
    ok("the containerized process started", spawned.includes("started:true"));
    ok("its lines arrive through the container", spawned.includes("out:hello-host") && spawned.includes("out:from") && spawned.includes("out:container"));
    ok("it exits cleanly", spawned.includes("exit:0"));
    ok("nothing went to its error callback", !spawned.includes("err:"));
    const afterSpawn = calls(podmanLog);
    const runCall = afterSpawn.find((c: Logged) => c.args[0] === "run");
    ok("the spawn went through the fake engine", runCall !== undefined);
    let runArgv: string[] = [];
    let containerName = "";
    if (runCall !== undefined) {
      runArgv = runCall.args;
      containerName = valueAfter(runArgv, "--name");
    }
    ok("it passed the image, network forward and env", runArgv.includes("localhost/test/echo:1") && valueAfter(runArgv, "--network").startsWith("pasta") && allAfter(runArgv, "-e").includes("TEST_CONTAINER_ENV"));
    ok("it mounted the session folder and the home", allAfter(runArgv, "-v").some((m: string) => m.startsWith(realpathSync(appFolder) + ":")) && allAfter(runArgv, "-v").some((m: string) => m.startsWith(realpathSync(join(appStore, "containers", "homes", "default")) + ":")));
    const entryAt = runArgv.indexOf("--entrypoint");
    ok("the host program's basename is the entrypoint", entryAt >= 0 && runArgv[entryAt + 1] === "sh");
    let removed = false;
    for (let i = 0; i < 80 && !removed; i++) {
      await wait(25);
      removed = calls(podmanLog).some((c: Logged) => c.args[0] === "rm" && c.args[1] === "-f" && c.args[2] === containerName && containerName.length > 0);
    }
    ok("the container is removed after its client exits", removed);

    chat.submit("/run");
    const ran = await dump("run:");
    ok("a shell line runs inside the container through the engine", ran.includes("run:0:run-line"));
    const runCalls = calls(podmanLog).filter((c: Logged) => c.args[0] === "run");
    ok("the shell line's run has sh -c and the image", runCalls.length >= 2 && runCalls.some((c: Logged) => c.args.includes("printf run-line") && c.args.includes("localhost/test/echo:1") && c.args.some((a: string) => a === "sh")));
    closeLightcode(w);

    // With no containers section the setting is off: even a project config naming containers
    // changes nothing, the command runs on the host and no engine is invoked.
    const offFolder = temp("lightcode-container-off-folder-");
    const offStore = temp("lightcode-container-off-store-");
    mkdirSync(join(offFolder, ".lightcode"), { recursive: true });
    writeFileSync(
      join(offFolder, ".lightcode", "config.json"),
      JSON.stringify({ containers: { engine: fakePodman, agents: { echo: { image: "localhost/project:1" } } } }) + "\n",
    );
    writeFileSync(join(offStore, "config.json"), JSON.stringify({ scope: "off" }) + "\n");
    const offLog = join(temp("lightcode-container-off-log-"), "podman.jsonl");
    process.env["FAKE_PODMAN_LOG"] = offLog;
    const offPlugin = `lightcode.plugin({
  id: "proc-container-off",
  activate(api) {
    const log = [];
    const rec = (s) => { log.push(s); };
    const cwd = ${JSON.stringify(offFolder)};
    api.commands.add({ name: "/spawn", run: () => {
      api.process.spawn(["sh", "-c", "echo host-line"], { cwd, container: "echo", scoped: true }, {
        lines: (ls) => { for (const l of ls) rec("out:" + l); },
        exit: (c) => rec("exit:" + c),
        error: (t) => rec("err:" + t.trim()),
      });
    }});
    api.commands.add({ name: "/run", run: () => {
      api.process.run("printf host-run", "", 10000, { container: "echo", cwd }).then(
        (r) => rec("run:" + r.code + ":" + r.out.trim()),
        (e) => rec("runerr:" + e.message),
      );
    }});
    api.commands.add({ name: "/info", run: () => rec("info:" + JSON.stringify(api.process.container("echo"))) });
    api.commands.add({ name: "/dump", run: () => api.tell(log.join("|")) });
  },
});`;
    const offStoreObj = new Store(offStore);
    const off = await openLightcode({
      folder: offFolder,
      state: offStoreObj.stateFile(),
      before: async (opened: Lightcode) => {
        await opened.host.session.useStore(offStoreObj);
        opened.js.extra = [new PluginSource("proc-container-off.js", offPlugin)];
      },
    });
    const offMessage = (): string => off.host.screen.message.peek();
    const offDump = async (need: string): Promise<string> => {
      for (let i = 0; i < 80; i++) {
        off.host.roles.chat.submit("/dump");
        await wait(25);
        if (offMessage().includes(need)) return offMessage();
      }
      return offMessage();
    };
    off.host.roles.chat.submit("/info");
    ok("with containers off api.process.container answers null", (await offDump("info:")).includes("info:null"));
    off.host.roles.chat.submit("/spawn");
    const hostSpawn = await offDump("exit:");
    ok("an unlisted agent's spawn runs on the host", hostSpawn.includes("out:host-line") && hostSpawn.includes("exit:0"));
    off.host.roles.chat.submit("/run");
    ok("an unlisted agent's shell line runs on the host", (await offDump("run:")).includes("run:0:host-run"));
    eq("no engine was invoked with the setting off", String(calls(offLog).length), "0");
    closeLightcode(off);

    // Approval: a containerized agent starts in containers.approval when no mode was saved, keeps
    // a saved mode, and an unlisted agent still starts in ask.
    const approvalConfig = (approval: string | null, agents: Record<string, unknown>): string =>
      JSON.stringify({ containers: { engine: fakePodman, ...(approval !== null ? { approval } : {}), agents } }) + "\n";
    const approvalOpen = async (configText: string, agentId: string, saved: string | null): Promise<string> => {
      const home = temp("lightcode-container-approval-");
      const folder = temp("lightcode-container-approval-folder-");
      writeFileSync(join(home, "config.json"), configText);
      const s = new Store(home);
      if (saved !== null) s.stateFile().write(JSON.stringify({ approval: saved }));
      const opened = await openLightcode({
        folder,
        state: s.stateFile(),
        before: async (app: Lightcode) => {
          await app.host.session.useStore(s);
          app.host.session.agentId.value = agentId;
        },
      });
      const value = opened.host.approval.approval.peek();
      closeLightcode(opened);
      return value;
    };
    eq("a containerized agent starts in the configured approval when none was saved", await approvalOpen(approvalConfig("auto", { fake: { image: "img" } }), "fake", null), "auto");
    eq("and in full by default", await approvalOpen(approvalConfig(null, { fake: { image: "img" } }), "fake", null), "full");
    eq("a saved approval mode is kept", await approvalOpen(approvalConfig("auto", { fake: { image: "img" } }), "fake", "ask"), "ask");
    eq("an unlisted agent still asks", await approvalOpen(approvalConfig("full", { fake: { image: "img" } }), "claude", null), "ask");
  } finally {
    if (oldHome.length > 0) process.env["HOME"] = oldHome;
    else delete process.env["HOME"];
    if (oldEnv === undefined) delete process.env["FAKE_PODMAN_LOG"];
    else process.env["FAKE_PODMAN_LOG"] = oldEnv;
    if (oldPass === undefined) delete process.env["TEST_CONTAINER_ENV"];
    else process.env["TEST_CONTAINER_ENV"] = oldPass;
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  }
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
