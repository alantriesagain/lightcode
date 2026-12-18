// ffi: @lightstart/plugins/native/ffi.json
// Agents in rootless Podman containers (PLAN-docker-agents.md, phases 1a and 2a): config.json's
// "containers" parsed (defaults, invalid values ignored, home names, projects longest match, ~
// expansion), image defaults (built-in Claude Dockerfile at a version, official opencode, build tag
// from the Containerfile's text), the Container service's home precedence, image choice, info, run
// argv (program basename or an agent's command override, --add-dir mounts, MCP port and config
// folder, env, mounts read-only or rw, project mounts, dedup), shell lines, preparing images (image
// exists, pull or build wrapped in sh -c with a once-per-tag notice, a failed prepare ending the
// process with its stderr, a side command answering "being prepared" and starting one background
// prepare), and the run through the app with test/fake-podman.mjs: a listed agent's spawn and run
// go through the engine, its lines arrive, removal is logged after exit, api.process.container
// answers; with no containers section (or only a project's .lightcode/config.json) nothing goes
// through the fake. The approval mode a containerized agent starts in is the configured one unless
// a mode was saved.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import { NOTICE } from "@lightstart/harness/conversation/model.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Container, containersSettingOf } from "@lightstart/harness/services/container.ts";
import { ContainerAgent, ContainerMount, ContainerProject, ContainersConfig, Store } from "@lightstart/harness/services/store.ts";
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
  const oldImages = process.env["FAKE_PODMAN_IMAGES"];
  const oldFail = process.env["FAKE_PODMAN_FAIL_PREPARE"];
  const oldPass = process.env["TEST_CONTAINER_ENV"];

  try {
    // Config parsing: absent means off, valid values read, invalid values fall back.
    const absent = new Store(temp("lightcode-container-absent-")).readConfig().containers;
    eq(
      "a config with no containers leaves it off with the defaults",
      [absent.engine, absent.home, absent.approval, String(absent.env.length), String(absent.mounts.length), String(absent.agents.length), String(absent.projects.length)].join(" "),
      "podman default full 0 0 0 0",
    );

    const validRoot = temp("lightcode-container-valid-");
    writeFileSync(
      join(validRoot, "config.json"),
      JSON.stringify({
        containers: {
          engine: "my-engine",
          home: "work",
          env: ["ANTHROPIC_API_KEY", "FOO"],
          mounts: ["/ro/path", "/rw/path:rw"],
          approval: "auto",
          agents: {
            claude: {},
            opencode: { version: "1.19.5", home: "work" },
            other: { image: "ghcr.io/x/y:1", command: ["y", "acp"] },
            built: { build: "~/Projects/box/Containerfile" },
          },
          projects: {
            "~/Projects/lightcode": {
              home: "default",
              mounts: ["~/Projects/light:rw", "~/Projects/scriptc:rw"],
              agents: {
                claude: { build: "~/Projects/lightcode/box/Containerfile" },
                opencode: { build: "~/Projects/lightcode/box/Containerfile" },
                other: { home: "proj-home" },
              },
            },
          },
        },
      }) + "\n",
    );
    const valid = new Store(validRoot).readConfig().containers;
    eq("valid engine, home and approval", valid.engine + " " + valid.home + " " + valid.approval, "my-engine work auto");
    eq("valid env", valid.env.join(","), "ANTHROPIC_API_KEY,FOO");
    eq("valid mounts", valid.mounts.map((m: ContainerMount) => m.path + (m.writable ? ":rw" : ":ro")).join(","), "/ro/path:ro,/rw/path:rw");
    const agentText = (a: ContainerAgent): string => [a.id, a.image, a.build, a.version, a.command.join(" "), a.home].join("|");
    eq(
      "valid global agents keep defaults, image, version and build",
      valid.agents.map(agentText).sort().join(","),
      "built||~/Projects/box/Containerfile|||,claude|||||,opencode|||1.19.5||work,other|ghcr.io/x/y:1|||y acp|".split(",").sort().join(","),
    );
    const validProject = valid.projects[0] ?? null;
    eq("valid project folder, home and mounts", validProject !== null ? validProject.folder + " " + validProject.home + " " + validProject.mounts.map((m: ContainerMount) => m.path + (m.writable ? ":rw" : ":ro")).join(",") : "none", "~/Projects/lightcode default ~/Projects/light:rw,~/Projects/scriptc:rw");
    eq(
      "valid project agents are partial overrides",
      validProject !== null ? validProject.agents.map(agentText).sort().join(",") : "",
      "claude||~/Projects/lightcode/box/Containerfile|||,opencode||~/Projects/lightcode/box/Containerfile|||,other|||||proj-home".split(",").sort().join(","),
    );

    const badRoot = temp("lightcode-container-bad-");
    writeFileSync(
      join(badRoot, "config.json"),
      JSON.stringify({
        containers: {
          engine: "",
          home: "bad/name",
          env: ["A", "A", "", 7],
          mounts: ["/ro", "/rw:rw", 9, "   "],
          approval: "yolo",
          agents: {
            noimg: { home: "work" },
            claude: {},
            badhome: { image: "img2", home: "../bad" },
            emptycmd: { image: "", command: ["x"] },
            versiononly: { version: "1.2.3" },
            opencode: { image: "img3", command: ["opencode", "  ", "--flag"], home: "work" },
          },
          projects: {
            "": { home: "x" },
            "/bad": { home: "bad name", mounts: [9, "/ok:rw"], agents: { claude: { build: "" }, weird: { home: "h" } } },
          },
        },
      }) + "\n",
    );
    const bad = new Store(badRoot).readConfig().containers;
    eq("invalid engine, home and approval fall back", bad.engine + " " + bad.home + " " + bad.approval, "podman default full");
    writeFileSync(join(badRoot, "config.json"), JSON.stringify({ containers: { approval: "plan" } }) + "\n");
    eq("plan is never a starting approval", new Store(badRoot).readConfig().containers.approval, "full");
    eq("invalid env entries are ignored and deduped", bad.env.join(","), "A");
    eq("mounts keep only valid entries", bad.mounts.map((m: ContainerMount) => m.path + (m.writable ? ":rw" : ":ro")).join(","), "/ro:ro,/rw:rw");
    eq(
      "unknown agents with no image or build are ignored and an invalid home inherits",
      bad.agents.map(agentText).sort().join(","),
      "badhome|img2||||,claude|||||,opencode|img3|||opencode --flag|work",
    );
    const badProject = bad.projects[0] ?? null;
    eq("invalid project keys are dropped and valid partial entries kept", badProject !== null ? badProject.folder + " " + badProject.mounts.map((m: ContainerMount) => m.path).join(",") + " " + badProject.agents.map((a: ContainerAgent) => a.id).sort().join(",") : "none", "/bad /ok claude,weird");
    eq("invalid project homes fall back to none", badProject !== null ? badProject.home : "x", "");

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

    // Homes and projects: the agent's own, the longest matching project, the default home, created on use.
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
    config.projects = [
      new ContainerProject(workspace, "workspace-home", [], []),
      new ContainerProject(inside, "inside-home", [], []),
      new ContainerProject(deeper, "deeper-home", [], []),
      new ContainerProject("~/work-project", "tilde-home", [], []),
    ];
    config.agents = [
      new ContainerAgent("claude", "img-claude", "", "", [], ""),
      new ContainerAgent("opencode", "img-open", "", "", ["opencode"], "opencode-home"),
    ];
    const svc = new Container(config, storeRoot);
    eq("an unlisted agent is not listed", String(svc.listed("nope", deeper)), "false");
    eq("a listed agent is listed", String(svc.listed("claude", deeper)), "true");
    const homeDir = (name: string): string => join(storeRoot, "containers", "homes", name);
    const deepHome = svc.homeOf("claude", deeper);
    eq("the longest project match wins", deepHome, realpathSync(homeDir("deeper-home")));
    ok("the chosen home is created", existsSync(homeDir("deeper-home")));
    eq("a folder inside a project uses that home", svc.homeOf("claude", inside), realpathSync(homeDir("inside-home")));
    eq("a folder outside every project uses the default home", svc.homeOf("claude", temp("lightcode-container-other-")), realpathSync(homeDir("default-home")));
    eq("a ~ path in a project key matches", svc.homeOf("claude", tildeProject), realpathSync(homeDir("tilde-home")));
    eq("an agent's own home wins over the project homes", svc.homeOf("opencode", deeper), realpathSync(homeDir("opencode-home")));

    const info = svc.info("claude", deeper);
    ok(
      "info names the engine, image and home and creates the home",
      info !== null && info.engine === "podman" && info.image === "img-claude" && info.home === realpathSync(homeDir("deeper-home")) && existsSync(info.home),
    );
    eq("info is null for an unlisted agent", String(svc.info("nope", deeper)), "null");

    // Image defaults, versions, build tags, and the built-in Dockerfile written at prepare.
    const defCfg = new ContainersConfig();
    defCfg.agents = [
      new ContainerAgent("claude", "", "", "", [], ""),
      new ContainerAgent("opencode", "", "", "", [], ""),
    ];
    const defSvc = new Container(defCfg, storeRoot);
    const claudeDefault = defSvc.imageOf("claude", workspace);
    const openDefault = defSvc.imageOf("opencode", workspace);
    eq("claude with nothing set uses the built-in tag at the default version", claudeDefault !== null ? claudeDefault.tag : "", "localhost/lightcode/claude:2.1.282");
    eq("the built-in claude image is built from its Dockerfile", claudeDefault !== null ? claudeDefault.kind + " " + claudeDefault.version : "", "claude 2.1.282");
    eq("opencode with nothing set uses the official tag at the default version", openDefault !== null ? openDefault.tag : "", "ghcr.io/anomalyco/opencode:1.19.5");
    eq("opencode image is pulled", openDefault !== null ? openDefault.kind : "", "pull");
    eq("an unknown agent with nothing set is not listed", String(defSvc.listed("other", workspace)), "false");

    const verCfg = new ContainersConfig();
    verCfg.agents = [
      new ContainerAgent("claude", "", "", "2.2.0", [], ""),
      new ContainerAgent("opencode", "", "", "1.20.0", [], ""),
      new ContainerAgent("other", "", "", "1.0", [], ""),
    ];
    const verSvc = new Container(verCfg, storeRoot);
    eq("claude's version picks its built-in tag", verSvc.imageOf("claude", workspace)?.tag ?? "", "localhost/lightcode/claude:2.2.0");
    eq("opencode's version picks the official tag", verSvc.imageOf("opencode", workspace)?.tag ?? "", "ghcr.io/anomalyco/opencode:1.20.0");
    eq("an unknown agent with only a version is not listed", String(verSvc.listed("other", workspace)), "false");

    // Codex's built-in image: `"codex": {}` is enough, version moves the tag, the Containerfile is
    // written under the store and built with CODEX_VERSION, and info/loginImage answer.
    const codexRoot = temp("lightcode-container-codex-");
    writeFileSync(join(codexRoot, "config.json"), JSON.stringify({ containers: { agents: { codex: {} } } }) + "\n");
    const codexCfg = new Store(codexRoot).readConfig().containers;
    const codexSvc = new Container(codexCfg, codexRoot);
    const codexImg = codexSvc.imageOf("codex", workspace);
    eq("codex with nothing set resolves to its built-in tag at the default version", codexImg !== null ? codexImg.tag + " " + codexImg.kind + " " + codexImg.version : "", "localhost/lightcode/codex:0.178.0 codex 0.178.0");
    const codexPrep = codexImg !== null ? codexSvc.prepareArgv(codexImg) : [];
    const codexFile = join(codexRoot, "containers", "images", "codex", "Containerfile");
    ok(
      "codex prepare builds its Containerfile with the version argument",
      codexPrep[0] === "build" &&
        valueAfter(codexPrep, "-t") === "localhost/lightcode/codex:0.178.0" &&
        valueAfter(codexPrep, "-f") === codexFile &&
        allAfter(codexPrep, "--build-arg").includes("CODEX_VERSION=0.178.0") &&
        codexPrep[codexPrep.length - 1] === dirname(codexFile),
    );
    const codexText = existsSync(codexFile) ? readFileSync(codexFile, "utf8") : "";
    ok(
      "the built-in Codex Containerfile is written under the store",
      codexText.includes("FROM docker.io/library/debian:trixie-slim") &&
        codexText.includes("ca-certificates curl git ripgrep bubblewrap bash procps") &&
        codexText.includes("ARG CODEX_VERSION=0.178.0") &&
        codexText.includes("rust-v${CODEX_VERSION}") &&
        codexText.includes("codex-${triple}-unknown-linux-musl.tar.gz") &&
        codexText.includes("/usr/local/bin/codex") &&
        codexText.includes("codex --version") &&
        codexText.includes("ENV NO_BROWSER=1"),
    );
    ok("codex prepareLine quotes the engine, build and version", codexImg !== null && codexSvc.prepareLine(codexImg).includes("'--build-arg'") && codexSvc.prepareLine(codexImg).includes("'CODEX_VERSION=0.178.0'"));
    const codexInfo = codexSvc.info("codex", workspace);
    ok(
      "codex info answers engine, image and home",
      codexInfo !== null && codexInfo.engine === "podman" && codexInfo.image === "localhost/lightcode/codex:0.178.0" && codexInfo.home === join(codexRoot, "containers", "homes", "default"),
    );
    eq("codex loginImage answers the unlisted built-in too", new Container(new ContainersConfig(), codexRoot).loginImage("codex", workspace)?.tag ?? "", "localhost/lightcode/codex:0.178.0");

    const codexVerRoot = temp("lightcode-container-codex-ver-");
    writeFileSync(join(codexVerRoot, "config.json"), JSON.stringify({ containers: { agents: { codex: { version: "0.179.0" } } } }) + "\n");
    const codexVerSvc = new Container(new Store(codexVerRoot).readConfig().containers, codexVerRoot);
    const codexVerImg = codexVerSvc.imageOf("codex", workspace);
    const codexVerPrep = codexVerImg !== null ? codexVerSvc.prepareArgv(codexVerImg) : [];
    ok(
      "codex's version moves the tag and the build argument",
      codexVerImg !== null &&
        codexVerImg.tag === "localhost/lightcode/codex:0.179.0" &&
        valueAfter(codexVerPrep, "-t") === "localhost/lightcode/codex:0.179.0" &&
        allAfter(codexVerPrep, "--build-arg").includes("CODEX_VERSION=0.179.0"),
    );

    const buildDir = temp("lightcode-container-build-");
    const buildFile = join(buildDir, "Containerfile");
    writeFileSync(buildFile, "FROM a\n");
    const buildCfg = new ContainersConfig();
    buildCfg.agents = [new ContainerAgent("claude", "", buildFile, "", [], "")];
    const buildSvc = new Container(buildCfg, storeRoot);
    const buildImg = buildSvc.imageOf("claude", workspace);
    ok("a build tag is localhost/lightcode/<agent>-build:<hex>", buildImg !== null && /^localhost\/lightcode\/claude-build:[0-9a-f]+$/.test(buildImg.tag));
    ok("a build image keeps its file and context folder", buildImg !== null && buildImg.kind === "build" && buildImg.file === realpathSync(buildFile) && buildImg.context === realpathSync(dirname(buildFile)));
    const tag1 = buildImg !== null ? buildImg.tag : "";
    eq("the same text gives the same tag", buildSvc.imageOf("claude", workspace)?.tag ?? "", tag1);
    writeFileSync(buildFile, "FROM b\n");
    const tag2 = buildSvc.imageOf("claude", workspace)?.tag ?? "";
    ok("changed text gives a new tag", tag1.length > 0 && tag2.length > 0 && tag1 !== tag2);

    const tildeBuild = join(homeFolder, "Boxfile");
    writeFileSync(tildeBuild, "FROM c\n");
    const tildeSvc = new Container(new ContainersConfig(), storeRoot);
    tildeSvc.setting.agents = [new ContainerAgent("claude", "", "~/Boxfile", "", [], "")];
    eq("a ~ build path expands to the home folder", tildeSvc.imageOf("claude", workspace)?.file ?? "", realpathSync(tildeBuild));

    const claudePrep = claudeDefault !== null ? defSvc.prepareArgv(claudeDefault) : [];
    const dockerfilePath = join(storeRoot, "containers", "images", "claude", "Dockerfile");
    ok(
      "the built-in prepare builds its Dockerfile with the version argument",
      claudePrep[0] === "build" && valueAfter(claudePrep, "-t") === "localhost/lightcode/claude:2.1.282" && valueAfter(claudePrep, "-f") === dockerfilePath && allAfter(claudePrep, "--build-arg").includes("CLAUDE_VERSION=2.1.282") && claudePrep[claudePrep.length - 1] === dirname(dockerfilePath),
    );
    ok("the built-in Dockerfile is written under the store", existsSync(dockerfilePath) && readFileSync(dockerfilePath, "utf8").includes("FROM docker.io/library/debian:trixie-slim"));
    const buildPrep = buildImg !== null ? buildSvc.prepareArgv(buildImg) : [];
    ok(
      "a build prepare passes -f the file and the context folder",
      buildPrep[0] === "build" && valueAfter(buildPrep, "-f") === realpathSync(buildFile) && valueAfter(buildPrep, "-t") === tag1 && buildPrep[buildPrep.length - 1] === realpathSync(buildDir),
    );
    const pullPrep = openDefault !== null ? defSvc.prepareArgv(openDefault) : [];
    eq("a pull prepare pulls the tag", pullPrep.join(" "), "pull ghcr.io/anomalyco/opencode:1.19.5");
    ok("prepareLine quotes every word for sh", openDefault !== null && defSvc.prepareLine(openDefault) === "'podman' 'pull' 'ghcr.io/anomalyco/opencode:1.19.5'");

    // Home precedence: project agent home, global agent home, project home, global home, default.
    const precCfg = new ContainersConfig();
    precCfg.home = "global-home";
    precCfg.agents = [
      new ContainerAgent("claude", "img", "", "", [], "global-agent-home"),
      new ContainerAgent("x", "img", "", "", [], "global-agent-home"),
      new ContainerAgent("y", "img", "", "", [], ""),
    ];
    precCfg.projects = [
      new ContainerProject(workspace, "project-home", [], [
        new ContainerAgent("claude", "", "", "", [], "project-agent-home"),
        new ContainerAgent("opencode", "img", "", "", [], "project-agent-home"),
      ]),
    ];
    const precSvc = new Container(precCfg, storeRoot);
    eq("project agent home wins over global agent home", precSvc.homePath("claude", inside), join(storeRoot, "containers", "homes", "project-agent-home"));
    eq("global agent home wins over project home", precSvc.homePath("x", inside), join(storeRoot, "containers", "homes", "global-agent-home"));
    eq("project home is used when the agent has no home", precSvc.homePath("y", inside), join(storeRoot, "containers", "homes", "project-home"));
    eq("global home is used outside a project", precSvc.homePath("y", temp("lightcode-container-outside-")), join(storeRoot, "containers", "homes", "global-home"));
    precCfg.home = "";
    eq("with no home set anywhere the default home is used", precSvc.homePath("y", temp("lightcode-container-outside2-")), join(storeRoot, "containers", "homes", "default"));

    // Project agents override field by field, an agent listed only in a project runs there only,
    // and project mounts add to the global ones.
    const overrideMount = temp("lightcode-container-project-mount-");
    const overrideCfg = new ContainersConfig();
    overrideCfg.engine = "fake-podman";
    overrideCfg.agents = [
      new ContainerAgent("claude", "global/claude:1", "", "", ["gclaude"], "global-home"),
      new ContainerAgent("b", "global/b:1", "", "", ["gb"], ""),
    ];
    overrideCfg.projects = [
      new ContainerProject(inside, "p-home", [new ContainerMount(overrideMount, true)], [
        new ContainerAgent("claude", "", "", "", [], "p-agent-home"),
        new ContainerAgent("b", "local/b:2", "", "", ["pb"], ""),
        new ContainerAgent("opencode", "local/open:3", "", "", [], ""),
      ]),
    ];
    const osvc = new Container(overrideCfg, storeRoot);
    eq("an agent listed only in a project is not listed outside it", String(osvc.listed("opencode", workspace)), "false");
    eq("an agent listed only in a project is listed inside it", String(osvc.listed("opencode", inside)), "true");
    eq("an agent listed only in a project wraps inside it", osvc.wrap("opencode", ["/usr/bin/opencode", "acp"], [inside], inside, 0, "").argv.includes("local/open:3") ? "local/open:3" : "", "local/open:3");
    eq("and runs as on the host outside it", osvc.wrap("opencode", ["/usr/bin/opencode", "acp"], [workspace], workspace, 0, "").argv.join(" "), "/usr/bin/opencode acp");
    const overClaude = osvc.wrap("claude", ["/usr/bin/claude", "-p"], [inside], inside, 0, "");
    const overAt = overClaude.argv.indexOf("--entrypoint");
    ok(
      "a project entry overrides only the fields it sets, inheriting the global image and command",
      overClaude.argv.includes("global/claude:1") && overAt >= 0 && overClaude.argv.slice(overAt).join(" ") === "--entrypoint gclaude global/claude:1 -p" && osvc.homePath("claude", inside) === join(storeRoot, "containers", "homes", "p-agent-home"),
    );
    const overB = osvc.wrap("b", ["/usr/bin/b", "acp"], [inside], inside, 0, "");
    const overBAt = overB.argv.indexOf("--entrypoint");
    ok(
      "a project entry overrides the image and command it sets",
      overB.argv.includes("local/b:2") && overBAt >= 0 && overB.argv.slice(overBAt).join(" ") === "--entrypoint pb local/b:2 acp",
    );
    const outsideB = osvc.wrap("b", ["/usr/bin/b", "acp"], [workspace], workspace, 0, "");
    const outsideBAt = outsideB.argv.indexOf("--entrypoint");
    ok("outside its project the global image and command apply", outsideB.argv.includes("global/b:1") && outsideBAt >= 0 && outsideB.argv.slice(outsideBAt).join(" ") === "--entrypoint gb global/b:1 acp");
    ok("a project mount is added inside the project", allAfter(overClaude.argv, "-v").includes(realpathSync(overrideMount) + ":" + realpathSync(overrideMount)));
    ok("a project mount is not added outside the project", !allAfter(outsideB.argv, "-v").some((m: string) => m.startsWith(realpathSync(overrideMount) + ":")));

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
    wrapConfig.projects = [new ContainerProject(cwd, "cwd-home", [], [])];
    wrapConfig.env = ["ANTHROPIC_API_KEY", "FOO"];
    wrapConfig.mounts = [
      new ContainerMount(mountRo, false),
      new ContainerMount(missingMount, false),
      new ContainerMount(mountRw, true),
      new ContainerMount("~/mounted-tilde", false),
    ];
    wrapConfig.agents = [
      new ContainerAgent("claude", "localhost/lightcode/claude:2.1.282", "", "", [], ""),
      new ContainerAgent("opencode", "ghcr.io/anomalyco/opencode:1.19.5", "", "", ["opencode", "--extra", "--flag"], "work"),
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

    // Through the app: a missing image is built (the built-in Claude image, its Dockerfile written
    // under the store) before the run through sh -c, with a notice once; a second spawn does not
    // prepare again; a side command with a missing image answers at once and starts one background
    // prepare.
    const fakePodman = join(process.cwd(), "test/fake-podman.mjs");
    chmodSync(fakePodman, 0o755);
    const appFolder = temp("lightcode-container-app-");
    const appStore = temp("lightcode-container-app-store-");
    const podmanLog = join(temp("lightcode-container-log-"), "podman.jsonl");
    const imagesFile = join(temp("lightcode-container-images-"), "images.txt");
    writeFileSync(imagesFile, "");
    process.env["FAKE_PODMAN_LOG"] = podmanLog;
    process.env["FAKE_PODMAN_IMAGES"] = imagesFile;
    process.env["TEST_CONTAINER_ENV"] = "kept";
    writeFileSync(
      join(appStore, "config.json"),
      JSON.stringify({
        scope: "off",
        containers: {
          engine: fakePodman,
          env: ["TEST_CONTAINER_ENV"],
          agents: { claude: {}, echo: { image: "localhost/test/echo:1" } },
        },
      }) + "\n",
    );
    const plugin = `lightcode.plugin({
  id: "proc-container",
  activate(api) {
    let log = [];
    const rec = (s) => { log.push(s); };
    const cwd = ${JSON.stringify(appFolder)};
    let proc = null;
    api.commands.add({ name: "/clear", run: () => { log = []; rec("cleared"); } });
    api.commands.add({ name: "/spawn", run: () => {
      proc = api.process.spawn(["sh", "-c", "echo hello-host; printf 'from\\ncontainer\\n'"], { cwd, container: "claude", scoped: true }, {
        lines: (ls) => { for (const l of ls) rec("out:" + l); },
        exit: (c) => rec("exit:" + c),
        error: (t) => rec("err:" + t.trim()),
      });
      rec("started:" + proc.started);
    }});
    api.commands.add({ name: "/side", run: () => {
      api.process.run("printf side-line", "", 10000, { container: "echo", cwd }).then(
        (r) => rec("side:" + r.code + ":" + r.err.trim() + ":" + r.out.trim()),
        (e) => rec("sideerr:" + e.message),
      );
    }});
    api.commands.add({ name: "/run", run: () => {
      api.process.run("printf run-line", "", 10000, { container: "claude", cwd }).then(
        (r) => rec("run:" + r.code + ":" + r.out.trim() + ":" + r.err.trim()),
        (e) => rec("runerr:" + e.message),
      );
    }});
    api.commands.add({ name: "/info", run: () => rec("info:" + JSON.stringify(api.process.container("claude"))) });
    api.commands.add({ name: "/none", run: () => rec("none:" + JSON.stringify(api.process.container("other"))) });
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
      for (let i = 0; i < 160; i++) {
        chat.submit("/dump");
        await wait(25);
        if (message().includes(need)) return message();
      }
      return message();
    };
    const notices = (): string[] => {
      const out: string[] = [];
      for (const turn of w.host.conversation.model.turns) {
        for (const item of turn.after.children) if (item.kind === NOTICE) out.push(item.text);
        for (const item of turn.body.children) if (item.kind === NOTICE) out.push(item.text);
      }
      return out;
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
      "api.process.container answers engine, the resolved image and the home, the home not made before the agent starts",
      infoAnswer !== null &&
        infoAnswer.engine === fakePodman &&
        infoAnswer.image === "localhost/lightcode/claude:2.1.282" &&
        typeof infoAnswer.home === "string" &&
        infoAnswer.home === join(appStore, "containers", "homes", "default") &&
        !existsSync(infoAnswer.home),
    );
    chat.submit("/none");
    ok("api.process.container answers null for an unlisted agent", (await dump("none:")).includes("none:null"));

    const dockerfile = join(appStore, "containers", "images", "claude", "Dockerfile");
    chat.submit("/spawn");
    const spawned = await dump("exit:");
    ok("the containerized process started", spawned.includes("started:true"));
    ok("its lines arrive through the container", spawned.includes("out:hello-host") && spawned.includes("out:from") && spawned.includes("out:container"));
    ok("it exits cleanly", spawned.includes("exit:0"));
    ok("the prepare's output reaches stderr", spawned.includes("err:fake-podman: build localhost/lightcode/claude:2.1.282"));
    ok("the built-in Dockerfile is written under the store on first use", existsSync(dockerfile) && readFileSync(dockerfile, "utf8").includes("FROM docker.io/library/debian:trixie-slim") && readFileSync(dockerfile, "utf8").includes("ARG CLAUDE_VERSION"));
    const afterSpawn = calls(podmanLog);
    const buildIndex = afterSpawn.findIndex((c: Logged) => c.args[0] === "build");
    const runCall = afterSpawn.find((c: Logged) => c.args[0] === "run");
    ok("the missing image was built before the run", buildIndex >= 0 && runCall !== undefined && afterSpawn.indexOf(runCall) > buildIndex);
    if (buildIndex >= 0) {
      const buildArgs = afterSpawn[buildIndex].args;
      ok(
        "the build names the built-in tag, Dockerfile and Claude version",
        valueAfter(buildArgs, "-t") === "localhost/lightcode/claude:2.1.282" && valueAfter(buildArgs, "-f") === dockerfile && allAfter(buildArgs, "--build-arg").includes("CLAUDE_VERSION=2.1.282") && buildArgs[buildArgs.length - 1] === dirname(dockerfile),
      );
    }
    const firstNotices = notices().filter((t: string) => t.includes("building the claude image localhost/lightcode/claude:2.1.282 (its first use; the agent starts when it is done)"));
    eq("the prepare notice is posted once with the built-in tag", String(firstNotices.length), "1");
    let runArgv: string[] = [];
    let containerName = "";
    if (runCall !== undefined) {
      runArgv = runCall.args;
      containerName = valueAfter(runArgv, "--name");
    }
    ok("the run passed the image, network forward and env", runArgv.includes("localhost/lightcode/claude:2.1.282") && valueAfter(runArgv, "--network").startsWith("pasta") && allAfter(runArgv, "-e").includes("TEST_CONTAINER_ENV"));
    ok("it mounted the session folder and the home", allAfter(runArgv, "-v").some((m: string) => m.startsWith(realpathSync(appFolder) + ":")) && allAfter(runArgv, "-v").some((m: string) => m.startsWith(realpathSync(join(appStore, "containers", "homes", "default")) + ":")));
    const entryAt = runArgv.indexOf("--entrypoint");
    ok("the host program's basename is the entrypoint", entryAt >= 0 && runArgv[entryAt + 1] === "sh");
    let removed = false;
    for (let i = 0; i < 80 && !removed; i++) {
      await wait(25);
      removed = calls(podmanLog).some((c: Logged) => c.args[0] === "rm" && c.args[1] === "-f" && c.args[2] === containerName && containerName.length > 0);
    }
    ok("the container is removed after its client exits", removed);

    const buildsBefore = calls(podmanLog).filter((c: Logged) => c.args[0] === "build").length;
    const runsBefore = calls(podmanLog).filter((c: Logged) => c.args[0] === "run").length;
    chat.submit("/clear");
    await dump("cleared");
    chat.submit("/spawn");
    const spawnedAgain = await dump("exit:");
    ok("a second spawn runs without preparing again", spawnedAgain.includes("out:hello-host") && spawnedAgain.includes("exit:0") && !spawnedAgain.includes("err:"));
    eq("no second build happened", String(calls(podmanLog).filter((c: Logged) => c.args[0] === "build").length), String(buildsBefore));
    eq("a second run went through the engine", String(calls(podmanLog).filter((c: Logged) => c.args[0] === "run").length), String(runsBefore + 1));
    eq("the prepare notice was not posted again", String(notices().filter((t: string) => t.includes("building the claude image localhost/lightcode/claude:2.1.282")).length), "1");

    chat.submit("/run");
    const ran = await dump("run:");
    ok("a shell line runs inside the container through the engine", ran.includes("run:0:run-line:"));
    const runCalls = calls(podmanLog).filter((c: Logged) => c.args[0] === "run");
    ok("the shell line's run has sh -c and the image", runCalls.some((c: Logged) => c.args.includes("printf run-line") && c.args.includes("localhost/lightcode/claude:2.1.282") && c.args.some((a: string) => a === "sh")));

    // A side command with a missing image answers at once with "being prepared" and starts one background prepare.
    chat.submit("/clear");
    await dump("cleared");
    chat.submit("/side");
    const side = await dump("side:");
    ok("a side command with a missing image answers as a failed run being prepared", side.includes("side:-1:the echo image is being prepared:") && !side.includes("sideerr:"));
    let pulledEcho = false;
    for (let i = 0; i < 80 && !pulledEcho; i++) {
      await wait(25);
      pulledEcho = readFileSync(imagesFile, "utf8").includes("localhost/test/echo:1");
    }
    ok("one background pull was started", pulledEcho && calls(podmanLog).filter((c: Logged) => c.args[0] === "pull" && c.args[1] === "localhost/test/echo:1").length === 1);
    closeLightcode(w);

    // A failed prepare ends the process with its error on stderr and does not run the agent.
    const failFolder = temp("lightcode-container-fail-folder-");
    const failStore = temp("lightcode-container-fail-store-");
    const failLog = join(temp("lightcode-container-fail-log-"), "podman.jsonl");
    const failImages = join(temp("lightcode-container-fail-images-"), "images.txt");
    writeFileSync(failImages, "");
    process.env["FAKE_PODMAN_LOG"] = failLog;
    process.env["FAKE_PODMAN_IMAGES"] = failImages;
    process.env["FAKE_PODMAN_FAIL_PREPARE"] = "1";
    writeFileSync(
      join(failStore, "config.json"),
      JSON.stringify({ scope: "off", containers: { engine: fakePodman, agents: { fail: { image: "localhost/test/fail:1" } } } }) + "\n",
    );
    const failPlugin = `lightcode.plugin({
  id: "proc-container-fail",
  activate(api) {
    const log = [];
    const rec = (s) => { log.push(s); };
    const cwd = ${JSON.stringify(failFolder)};
    api.commands.add({ name: "/spawn", run: () => {
      api.process.spawn(["sh", "-c", "echo should-not-run"], { cwd, container: "fail", scoped: true }, {
        lines: (ls) => { for (const l of ls) rec("out:" + l); },
        exit: (c) => rec("exit:" + c),
        error: (t) => rec("err:" + t.trim())
      });
    }});
    api.commands.add({ name: "/dump", run: () => api.tell(log.join("|")) });
  },
});`;
    const failStoreObj = new Store(failStore);
    const fail = await openLightcode({
      folder: failFolder,
      state: failStoreObj.stateFile(),
      before: async (opened: Lightcode) => {
        await opened.host.session.useStore(failStoreObj);
        opened.js.extra = [new PluginSource("proc-container-fail.js", failPlugin)];
      },
    });
    const failMessage = (): string => fail.host.screen.message.peek();
    const failDump = async (need: string): Promise<string> => {
      for (let i = 0; i < 160; i++) {
        fail.host.roles.chat.submit("/dump");
        await wait(25);
        if (failMessage().includes(need)) return failMessage();
      }
      return failMessage();
    };
    fail.host.roles.chat.submit("/spawn");
    const failed = await failDump("exit:");
    ok("a failed prepare ends the process with its code", failed.includes("exit:1"));
    ok("its error reaches the plugin's error handler", failed.includes("err:fake-podman: pull localhost/test/fail:1 failed"));
    eq("the agent did not run after the failed prepare", String(calls(failLog).filter((c: Logged) => c.args[0] === "run").length), "0");
    closeLightcode(fail);
    delete process.env["FAKE_PODMAN_FAIL_PREPARE"];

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
    process.env["FAKE_PODMAN_IMAGES"] = failImages;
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
        error: (t) => rec("err:" + t.trim())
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
    if (oldImages === undefined) delete process.env["FAKE_PODMAN_IMAGES"];
    else process.env["FAKE_PODMAN_IMAGES"] = oldImages;
    if (oldFail === undefined) delete process.env["FAKE_PODMAN_FAIL_PREPARE"];
    else process.env["FAKE_PODMAN_FAIL_PREPARE"] = oldFail;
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
