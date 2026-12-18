// lightcode --container-login (src/modes/container-login.ts, PLAN-docker-agents.md phase 2b): the
// login argv for claude, opencode, --login-home, a project's image and home, env, and an unlisted built-in;
// the copy of host state into a home (copied with modes, an existing target skipped and named, a
// missing source skipped and named); and the image prepare step through test/fake-podman.mjs (image
// exists, pull, a failed prepare, and a second run with the image present).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Container, copyHostState } from "@lightstart/harness/services/container.ts";
import { ContainerAgent, ContainerProject, ContainersConfig, Store, homeNameOf } from "@lightstart/harness/services/store.ts";
import { runContainerLogin, type ContainerLoginRunner } from "../src/modes/container-login.ts";

const valueAfter = (argv: string[], flag: string): string => {
  for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === flag) return argv[i + 1];
  return "";
};

const allAfter = (argv: string[], flag: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === flag) out.push(argv[i + 1]);
  return out;
};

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

const main = async (): Promise<void> => {
  const roots: string[] = [];
  const temp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };
  const oldLog = process.env["FAKE_PODMAN_LOG"];
  const oldImages = process.env["FAKE_PODMAN_IMAGES"];
  const oldFail = process.env["FAKE_PODMAN_FAIL_PREPARE"];
  const oldPath = process.env["PATH"] ?? "";
  const oldKey = process.env["OPENAI_API_KEY"];
  try {
    const folder = temp("lightcode-login-folder-");

    // An unlisted built-in resolves with its defaults: claude's login argv carries its image,
    // home, keep-id, home mount and workdir, and the program without arguments.
    const emptyRoot = temp("lightcode-login-empty-");
    const empty = new Container(new ContainersConfig(), emptyRoot);
    const claudeArgv = empty.loginArgv("claude", folder);
    const claudeHome = realpathSync(join(emptyRoot, "containers", "homes", "default"));
    eq("claude runs through podman, interactive, removed and init", claudeArgv.slice(0, 6).join(" "), "podman run -it --rm --init --userns=keep-id");
    eq("claude's HOME is the home folder", allAfter(claudeArgv, "-e").includes("HOME=" + claudeHome) ? "yes" : "no", "yes");
    eq("the home is mounted at its own path", allAfter(claudeArgv, "-v").includes(claudeHome + ":" + claudeHome) ? "yes" : "no", "yes");
    eq("the workdir is the home", valueAfter(claudeArgv, "-w"), claudeHome);
    const claudeAt = claudeArgv.indexOf("--entrypoint");
    ok(
      "claude's entrypoint is claude with no arguments, on the built-in image",
      claudeAt >= 0 && claudeArgv.slice(claudeAt).join(" ") === "--entrypoint claude localhost/lightcode/claude:2.1.282",
    );
    ok("the unlisted built-in is not listed for spawns", !empty.listed("claude", folder));

    // opencode resolves unlisted too, with its official image and `auth login`.
    const opencodeArgv = empty.loginArgv("opencode", folder);
    const openAt = opencodeArgv.indexOf("--entrypoint");
    ok(
      "opencode's entrypoint is opencode auth login on the official image",
      openAt >= 0 && opencodeArgv.slice(openAt).join(" ") === "--entrypoint opencode ghcr.io/anomalyco/opencode:1.19.5 auth login",
    );
    eq("an unlisted unknown agent does not resolve", String(empty.loginImage("nope", folder)), "null");
    eq("and has no login argv", empty.loginArgv("nope", folder).join(" "), "");

    // Codex resolves unlisted with its built-in image, device-auth login, and the --api-key pipe.
    const codexArgv = empty.loginArgv("codex", folder);
    const codexAt = codexArgv.indexOf("--entrypoint");
    ok(
      "codex's entrypoint is codex login --device-auth on the built-in image",
      codexAt >= 0 && codexArgv.slice(codexAt).join(" ") === "--entrypoint codex localhost/lightcode/codex:0.178.0 login --device-auth",
    );
    eq("codex loginImage is the built-in tag", empty.loginImage("codex", folder)?.tag ?? "", "localhost/lightcode/codex:0.178.0");
    const apiArgv = empty.loginArgv("codex", folder, "", true);
    const apiAt = apiArgv.indexOf("--entrypoint");
    ok(
      "codex --api-key runs sh without a tty, passing OPENAI_API_KEY and piping it to codex login",
      apiArgv.includes("-i") &&
        !apiArgv.includes("-it") &&
        allAfter(apiArgv, "-e").includes("OPENAI_API_KEY") &&
        apiAt >= 0 &&
        apiArgv.slice(apiAt).join(" ") === '--entrypoint sh localhost/lightcode/codex:0.178.0 -c printf %s "$OPENAI_API_KEY" | codex login --with-api-key',
    );

    // A configured agent: engine, env through, an image override, and `--login-home` overrides the home name.
    const cfgRoot = temp("lightcode-login-cfg-");
    const cfg = new ContainersConfig();
    cfg.engine = "my-engine";
    cfg.home = "global-home";
    cfg.env = ["ANTHROPIC_API_KEY", "FOO"];
    cfg.agents = [new ContainerAgent("claude", "my/claude:1", "", "", [], "")];
    const cfgSvc = new Container(cfg, cfgRoot);
    const overrideArgv = cfgSvc.loginArgv("claude", folder, "work");
    const overrideHome = realpathSync(join(cfgRoot, "containers", "homes", "work"));
    eq("the configured engine runs the login", overrideArgv[0], "my-engine");
    eq("--login-home picks the home folder", valueAfter(overrideArgv, "-w"), overrideHome);
    eq("the home mount follows --login-home", allAfter(overrideArgv, "-v").includes(overrideHome + ":" + overrideHome) ? "yes" : "no", "yes");
    ok("HOME follows --login-home", allAfter(overrideArgv, "-e").includes("HOME=" + overrideHome));
    ok("the setting's env names pass through", allAfter(overrideArgv, "-e").includes("ANTHROPIC_API_KEY") && allAfter(overrideArgv, "-e").includes("FOO"));
    const overrideAt = overrideArgv.indexOf("--entrypoint");
    ok("the configured image is used", overrideAt >= 0 && overrideArgv.slice(overrideAt).join(" ") === "--entrypoint claude my/claude:1");
    cfgSvc.loginArgv("claude", folder);
    eq("without --login-home the global home is used", cfgSvc.loginInfo("claude", folder)?.home ?? "", realpathSync(join(cfgRoot, "containers", "homes", "global-home")));
    eq("home names are validated as the setting validates them", homeNameOf("work") + "|" + homeNameOf("bad/name") + "|" + homeNameOf(""), "work||");

    // A project section applies its image and home to the login (and to the info the mode prints).
    const workspace = temp("lightcode-login-workspace-");
    const inside = join(workspace, "inside");
    mkdirSync(inside);
    const containerfile = join(temp("lightcode-login-build-"), "Containerfile");
    writeFileSync(containerfile, "FROM scratch\n");
    const projCfg = new ContainersConfig();
    projCfg.agents = [new ContainerAgent("claude", "global/claude:1", "", "", [], "global-home")];
    projCfg.projects = [
      new ContainerProject(workspace, "project-home", [], [
        new ContainerAgent("claude", "", containerfile, "", [], "project-agent-home"),
        new ContainerAgent("opencode", "project/open:2", "", "", [], ""),
      ]),
    ];
    const projSvc = new Container(projCfg, cfgRoot);
    const projArgv = projSvc.loginArgv("claude", inside);
    const projInfo = projSvc.loginInfo("claude", inside);
    ok(
      "a project's build image and agent home apply inside its folder",
      projInfo !== null &&
        /^localhost\/lightcode\/claude-build:[0-9a-f]+$/.test(projInfo.image) &&
        projInfo.home === realpathSync(join(cfgRoot, "containers", "homes", "project-agent-home")),
    );
    const projAt = projArgv.indexOf("--entrypoint");
    ok(
      "the project's image is the login image",
      projAt >= 0 && projArgv.slice(projAt + 2, projAt + 3).join("") === (projInfo !== null ? projInfo.image : ""),
    );
    projSvc.loginArgv("opencode", inside);
    const projOpenHome = projSvc.loginInfo("opencode", inside)?.home ?? "";
    eq("a project's home applies when the agent sets none", projOpenHome, realpathSync(join(cfgRoot, "containers", "homes", "project-home")));
    projSvc.loginArgv("claude", folder);
    const outsideInfo = projSvc.loginInfo("claude", folder);
    ok(
      "outside the project the global image and home apply",
      outsideInfo !== null &&
        outsideInfo.image === "global/claude:1" &&
        outsideInfo.home === realpathSync(join(cfgRoot, "containers", "homes", "global-home")),
    );

    // --copy-host copies claude's state preserving modes, skips what exists and names what is missing.
    const hostSource = temp("lightcode-login-host-");
    mkdirSync(join(hostSource, ".claude", "projects"), { recursive: true });
    writeFileSync(join(hostSource, ".claude", "projects", "note.txt"), "alpha\n");
    writeFileSync(join(hostSource, ".claude", "settings.json"), "{}\n");
    chmodSync(join(hostSource, ".claude", "settings.json"), 0o640);
    writeFileSync(join(hostSource, ".claude.json"), "{\"logged\":true}\n");
    chmodSync(join(hostSource, ".claude.json"), 0o600);
    const copyHome = temp("lightcode-login-copy-home-");
    const lines: string[] = [];
    copyHostState("claude", copyHome, hostSource, (line: string): void => {
      lines.push(line);
    });
    eq("the claude folder is copied", readFileSync(join(copyHome, ".claude", "projects", "note.txt"), "utf8"), "alpha\n");
    eq("claude.json is copied", readFileSync(join(copyHome, ".claude.json"), "utf8"), "{\"logged\":true}\n");
    eq("the folder's file mode is preserved", String(statSync(join(copyHome, ".claude", "settings.json")).mode & 0o777), String(0o640));
    eq("the file's mode is preserved", String(statSync(join(copyHome, ".claude.json")).mode & 0o777), String(0o600));
    const copyNamed = lines.some((l: string) => l.startsWith("copy ") && l.includes(join(hostSource, ".claude") + " ("));
    const targetNamed = lines.some((l: string) => l.includes(join(copyHome, ".claude")) && !l.startsWith("skip"));
    ok("each copied source is named with its size before copying", copyNamed && targetNamed);

    const existingHome = temp("lightcode-login-existing-home-");
    mkdirSync(join(existingHome, ".claude"), { recursive: true });
    writeFileSync(join(existingHome, ".claude", "settings.json"), "keep-folder\n");
    writeFileSync(join(existingHome, ".claude.json"), "keep-file\n");
    const skipped: string[] = [];
    copyHostState("claude", existingHome, hostSource, (line: string): void => {
      skipped.push(line);
    });
    eq("an existing folder is not overwritten", readFileSync(join(existingHome, ".claude", "settings.json"), "utf8"), "keep-folder\n");
    eq("an existing file is not overwritten", readFileSync(join(existingHome, ".claude.json"), "utf8"), "keep-file\n");
    ok(
      "existing targets are skipped and named",
      skipped.some((l: string) => l.startsWith("skip ") && l.includes(join(existingHome, ".claude")) && l.includes("already exists")) &&
        skipped.some((l: string) => l.startsWith("skip ") && l.includes(join(existingHome, ".claude.json")) && l.includes("already exists")),
    );

    const missingHome = temp("lightcode-login-missing-home-");
    const emptySource = temp("lightcode-login-empty-source-");
    const missing: string[] = [];
    copyHostState("claude", missingHome, emptySource, (line: string): void => {
      missing.push(line);
    });
    ok(
      "missing sources are skipped and named",
      missing.some((l: string) => l.startsWith("skip ") && l.includes(join(emptySource, ".claude")) && l.includes("not found")) &&
        missing.some((l: string) => l.startsWith("skip ") && l.includes(join(emptySource, ".claude.json")) && l.includes("not found")),
    );

    // opencode's three folders copy to the same relative places, a missing one is skipped.
    const openSource = temp("lightcode-login-open-source-");
    mkdirSync(join(openSource, ".local", "share", "opencode"), { recursive: true });
    mkdirSync(join(openSource, ".config", "opencode"), { recursive: true });
    writeFileSync(join(openSource, ".local", "share", "opencode", "auth.json"), "{\"key\":\"v\"}\n");
    writeFileSync(join(openSource, ".config", "opencode", "opencode.json"), "{}\n");
    const openHome = temp("lightcode-login-open-home-");
    const openLines: string[] = [];
    copyHostState("opencode", openHome, openSource, (line: string): void => {
      openLines.push(line);
    });
    eq("opencode's data folder is copied", readFileSync(join(openHome, ".local", "share", "opencode", "auth.json"), "utf8"), "{\"key\":\"v\"}\n");
    eq("opencode's config folder is copied", readFileSync(join(openHome, ".config", "opencode", "opencode.json"), "utf8"), "{}\n");
    ok(
      "opencode's missing state folder is skipped and named",
      openLines.some((l: string) => l.startsWith("skip ") && l.includes(join(openSource, ".local", "state", "opencode")) && l.includes("not found")),
    );

    // Codex copies ~/.codex into the container home.
    const codexSource = temp("lightcode-login-codex-source-");
    mkdirSync(join(codexSource, ".codex"), { recursive: true });
    writeFileSync(join(codexSource, ".codex", "auth.json"), "{\"token\":\"v\"}\n");
    chmodSync(join(codexSource, ".codex", "auth.json"), 0o600);
    const codexHome = temp("lightcode-login-codex-home-");
    const codexLines: string[] = [];
    copyHostState("codex", codexHome, codexSource, (line: string): void => {
      codexLines.push(line);
    });
    eq("codex's .codex folder is copied", readFileSync(join(codexHome, ".codex", "auth.json"), "utf8"), "{\"token\":\"v\"}\n");
    eq("codex's copied file mode is preserved", String(statSync(join(codexHome, ".codex", "auth.json")).mode & 0o777), String(0o600));
    ok("the copied codex source is named", codexLines.some((l: string) => l.startsWith("copy ") && l.includes(join(codexSource, ".codex"))));

    // The mode refuses an agent that is not containerized, with why, and runs nothing.
    const noneStoreRoot = temp("lightcode-login-none-");
    const noneStore = new Store(noneStoreRoot);
    const executed: string[][] = [];
    const errs: string[] = [];
    const noneRunner: ContainerLoginRunner = {
      out: (_line: string): void => {},
      err: (line: string): void => {
        errs.push(line);
      },
      cwd: folder,
      hostHome: hostSource,
      store: noneStore,
      exec: (argv: string[]): Promise<number> => {
        executed.push(argv);
        return Promise.resolve(0);
      },
    };
    const noneCode = await runContainerLogin(["--container-login", "nope"], noneRunner);
    eq("an unlisted unknown agent exits 1", String(noneCode), "1");
    ok("it says the agent is not containerized", errs.some((l: string) => l.includes("not containerized")));
    eq("and starts nothing", String(executed.length), "0");
    const badHomeCodes: number[] = [];
    badHomeCodes.push(await runContainerLogin(["--container-login", "claude", "--login-home", "bad/name"], noneRunner));
    eq("an invalid --login-home is refused", String(badHomeCodes[0]), "2");

    // The image prepare step through fake-podman: image exists misses, pull runs first, then the
    // login runs through the engine; a second run does not pull again; a failed prepare exits 1.
    const fakePodman = join(process.cwd(), "test", "fake-podman.mjs");
    chmodSync(fakePodman, 0o755);
    const prepStoreRoot = temp("lightcode-login-prep-store-");
    const prepLog = join(temp("lightcode-login-prep-log-"), "podman.jsonl");
    const prepImages = join(temp("lightcode-login-prep-images-"), "images.txt");
    writeFileSync(prepImages, "");
    process.env["FAKE_PODMAN_LOG"] = prepLog;
    process.env["FAKE_PODMAN_IMAGES"] = prepImages;
    delete process.env["FAKE_PODMAN_FAIL_PREPARE"];
    writeFileSync(
      join(prepStoreRoot, "config.json"),
      JSON.stringify({ containers: { engine: fakePodman, agents: { fake: { image: "localhost/test/fake:1", command: ["true"] } } } }) + "\n",
    );
    const prepStore = new Store(prepStoreRoot);
    const outLines: string[] = [];
    const runLines: string[] = [];
    const prepRunner: ContainerLoginRunner = {
      out: (line: string): void => {
        outLines.push(line);
      },
      err: (line: string): void => {
        outLines.push("err:" + line);
      },
      cwd: folder,
      hostHome: hostSource,
      store: prepStore,
      exec: (argv: string[]): Promise<number> => {
        runLines.push(argv.join(" "));
        const r = spawnSync(argv[0], argv.slice(1), { stdio: "ignore" });
        return Promise.resolve(r.status === null ? 1 : r.status);
      },
    };
    const firstCode = await runContainerLogin(["--container-login", "fake"], prepRunner);
    eq("the login exits with the engine's code", String(firstCode), "0");
    ok("the mode prints the agent, image and home", outLines.some((l: string) => l === "agent: fake") && outLines.some((l: string) => l === "image: localhost/test/fake:1") && outLines.some((l: string) => l.startsWith("home: ")));
    ok("another agent's own login is named", outLines.some((l: string) => l.includes("own login")));
    const firstCalls = calls(prepLog);
    eq("the image was checked first", firstCalls[0]?.args.join(" ") ?? "", "image exists localhost/test/fake:1");
    const pullAt = firstCalls.findIndex((c: Logged) => c.args[0] === "pull" && c.args[1] === "localhost/test/fake:1");
    const runAt = firstCalls.findIndex((c: Logged) => c.args[0] === "run");
    ok("the missing image was pulled before the login ran", pullAt >= 0 && runAt > pullAt);
    ok("the image file now holds the tag", readFileSync(prepImages, "utf8").includes("localhost/test/fake:1"));
    const runArgv = runAt >= 0 ? firstCalls[runAt].args : [];
    ok(
      "the login ran with keep-id, the home mount, the entrypoint and no arguments",
      runArgv.includes("-it") &&
        runArgv.includes("--userns=keep-id") &&
        valueAfter(runArgv, "-w") === realpathSync(join(prepStoreRoot, "containers", "homes", "default")) &&
        runArgv.includes("--entrypoint") &&
        runArgv[runArgv.indexOf("--entrypoint") + 1] === "true" &&
        runArgv.includes("localhost/test/fake:1"),
    );
    const pullsBefore = calls(prepLog).filter((c: Logged) => c.args[0] === "pull").length;
    const secondCode = await runContainerLogin(["--container-login", "fake"], prepRunner);
    eq("a second login with the image present exits 0", String(secondCode), "0");
    eq("and does not pull again", String(calls(prepLog).filter((c: Logged) => c.args[0] === "pull").length), String(pullsBefore));

    const failLog = join(temp("lightcode-login-fail-log-"), "podman.jsonl");
    const failImages = join(temp("lightcode-login-fail-images-"), "images.txt");
    writeFileSync(failImages, "");
    process.env["FAKE_PODMAN_LOG"] = failLog;
    process.env["FAKE_PODMAN_IMAGES"] = failImages;
    process.env["FAKE_PODMAN_FAIL_PREPARE"] = "1";
    const failOut: string[] = [];
    const failRunner: ContainerLoginRunner = {
      out: (line: string): void => {
        failOut.push(line);
      },
      err: (line: string): void => {
        failOut.push("err:" + line);
      },
      cwd: folder,
      hostHome: hostSource,
      store: prepStore,
      exec: (argv: string[]): Promise<number> => {
        const r = spawnSync(argv[0], argv.slice(1), { stdio: "ignore" });
        return Promise.resolve(r.status === null ? 1 : r.status);
      },
    };
    const failCode = await runContainerLogin(["--container-login", "fake"], failRunner);
    eq("a failed prepare exits with its code", String(failCode), "1");
    eq("the login did not run after the failed prepare", String(calls(failLog).filter((c: Logged) => c.args[0] === "run").length), "0");

    // Codex login through fake-podman: device auth prints the URL and code instruction first, and
    // --api-key pipes OPENAI_API_KEY into codex's stdin without it reaching argv or the log.
    const apiBin = temp("lightcode-login-api-bin-");
    const apiOutDir = temp("lightcode-login-api-out-");
    const apiArgsFile = join(apiOutDir, "args.txt");
    const apiStdinFile = join(apiOutDir, "stdin.txt");
    const apiCodex = join(apiBin, "codex");
    writeFileSync(apiCodex, "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + apiArgsFile + "\"\ncat > \"" + apiStdinFile + "\"\n");
    chmodSync(apiCodex, 0o755);
    process.env["PATH"] = apiBin + ":" + oldPath;
    const apiLog = join(temp("lightcode-login-api-log-"), "podman.jsonl");
    const apiImages = join(temp("lightcode-login-api-images-"), "images.txt");
    writeFileSync(apiImages, "localhost/lightcode/codex:0.178.0\n");
    process.env["FAKE_PODMAN_LOG"] = apiLog;
    process.env["FAKE_PODMAN_IMAGES"] = apiImages;
    const apiStoreRoot = temp("lightcode-login-api-store-");
    writeFileSync(join(apiStoreRoot, "config.json"), JSON.stringify({ containers: { engine: fakePodman } }) + "\n");
    const apiStore = new Store(apiStoreRoot);
    const apiKey = "sk-test-fake-key-123";
    process.env["OPENAI_API_KEY"] = apiKey;
    const apiOutLines: string[] = [];
    const apiRunner: ContainerLoginRunner = {
      out: (line: string): void => {
        apiOutLines.push(line);
      },
      err: (line: string): void => {
        apiOutLines.push("err:" + line);
      },
      cwd: folder,
      hostHome: hostSource,
      store: apiStore,
      env: { OPENAI_API_KEY: apiKey },
      exec: (argv: string[]): Promise<number> => {
        const r = spawnSync(argv[0], argv.slice(1), { stdio: "ignore" });
        return Promise.resolve(r.status === null ? 1 : r.status);
      },
    };
    const apiCode = await runContainerLogin(["--container-login", "codex", "--api-key"], apiRunner);
    eq("codex --api-key exits 0", String(apiCode), "0");
    ok("the instruction says OPENAI_API_KEY comes from the environment", apiOutLines.some((l: string) => l.includes("OPENAI_API_KEY")));
    eq("the fake key reached codex's stdin", existsSync(apiStdinFile) ? readFileSync(apiStdinFile, "utf8") : "", apiKey);
    const apiRecordedArgs = existsSync(apiArgsFile) ? readFileSync(apiArgsFile, "utf8") : "";
    eq("fake codex got login --with-api-key", apiRecordedArgs.split("\n").filter((l: string) => l.length > 0).join(" "), "login --with-api-key");
    const apiPodman = calls(apiLog);
    ok(
      "the podman argv passes -e OPENAI_API_KEY and the stdin pipe, never the key",
      apiPodman.some((c: Logged) => c.args.includes("-i") && !c.args.includes("-it") && c.args.includes("-e") && c.args.includes("OPENAI_API_KEY") && c.args.includes("--entrypoint") && c.args[c.args.indexOf("--entrypoint") + 1] === "sh") &&
        !apiPodman.some((c: Logged) => c.args.some((a: string) => a.includes(apiKey))) &&
        !apiOutLines.some((l: string) => l.includes(apiKey)),
    );

    const deviceEvents: string[] = [];
    const deviceRoot = temp("lightcode-login-device-store-");
    writeFileSync(join(deviceRoot, "config.json"), JSON.stringify({ containers: { engine: fakePodman } }) + "\n");
    const deviceStore = new Store(deviceRoot);
    const deviceRunner: ContainerLoginRunner = {
      out: (line: string): void => {
        deviceEvents.push("out:" + line);
      },
      err: (line: string): void => {
        deviceEvents.push("err:" + line);
      },
      cwd: folder,
      hostHome: codexSource,
      store: deviceStore,
      exec: (argv: string[]): Promise<number> => {
        deviceEvents.push("exec:" + argv.join(" "));
        return Promise.resolve(0);
      },
    };
    const deviceCode = await runContainerLogin(["--container-login", "codex", "--copy-host"], deviceRunner);
    eq("codex device login with --copy-host exits 0", String(deviceCode), "0");
    ok(
      "the device login instruction is printed before running codex login --device-auth",
      deviceEvents.some((l: string) => l === "out:Codex prints a URL and a code: open the URL on any device and enter the code.") &&
        deviceEvents.some(
          (l: string) =>
            l.startsWith("exec:") &&
            l.endsWith("--entrypoint codex localhost/lightcode/codex:0.178.0 login --device-auth") &&
            deviceEvents.indexOf(l) > deviceEvents.indexOf("out:Codex prints a URL and a code: open the URL on any device and enter the code."),
        ),
    );
    ok(
      "--copy-host copies .codex and prints the shared refresh token note",
      existsSync(join(deviceRoot, "containers", "homes", "default", ".codex", "auth.json")) &&
        deviceEvents.some((l: string) => l === "out:The host and the container now share one ChatGPT refresh token; one of them may have to log in again."),
    );

    // Another agent cannot use --api-key, and an empty key is refused before anything starts.
    const refusedOut: string[] = [];
    let refusedExec = 0;
    const refusedRunner: ContainerLoginRunner = {
      out: (line: string): void => {
        refusedOut.push(line);
      },
      err: (line: string): void => {
        refusedOut.push("err:" + line);
      },
      cwd: folder,
      hostHome: hostSource,
      store: apiStore,
      env: { OPENAI_API_KEY: apiKey },
      exec: (): Promise<number> => {
        refusedExec++;
        return Promise.resolve(0);
      },
    };
    const otherCode = await runContainerLogin(["--container-login", "claude", "--api-key"], refusedRunner);
    eq("--api-key is refused for another agent", String(otherCode), "2");
    ok("the refusal says --api-key is only for codex", refusedOut.some((l: string) => l.includes("only for codex")));
    const emptyOut: string[] = [];
    let emptyExec = 0;
    const emptyRunner: ContainerLoginRunner = {
      out: (line: string): void => {
        emptyOut.push(line);
      },
      err: (line: string): void => {
        emptyOut.push("err:" + line);
      },
      cwd: folder,
      hostHome: hostSource,
      store: apiStore,
      env: {},
      exec: (): Promise<number> => {
        emptyExec++;
        return Promise.resolve(0);
      },
    };
    const emptyCode = await runContainerLogin(["--container-login", "codex", "--api-key"], emptyRunner);
    eq("an empty OPENAI_API_KEY is refused", String(emptyCode), "1");
    ok(
      "the refusal names OPENAI_API_KEY and nothing starts",
      emptyOut.some((l: string) => l.includes("OPENAI_API_KEY")) && refusedExec === 0 && emptyExec === 0,
    );

    const claudeOut: string[] = [];
    const claudeRunner: ContainerLoginRunner = {
      out: (line: string): void => {
        claudeOut.push(line);
      },
      err: (line: string): void => {
        claudeOut.push("err:" + line);
      },
      cwd: folder,
      hostHome: hostSource,
      store: noneStore,
      exec: (argv: string[]): Promise<number> => {
        claudeOut.push("exec:" + argv[0]);
        return Promise.resolve(0);
      },
    };
    delete process.env["FAKE_PODMAN_FAIL_PREPARE"];
    writeFileSync(join(noneStoreRoot, "config.json"), JSON.stringify({ containers: { engine: fakePodman, agents: { claude: { image: "localhost/test/claude:1" } } } }) + "\n");
    writeFileSync(prepImages, "localhost/test/claude:1\n");
    process.env["FAKE_PODMAN_IMAGES"] = prepImages;
    process.env["FAKE_PODMAN_LOG"] = prepLog;
    const claudeRunnerCode = await runContainerLogin(["--container-login", "claude"], claudeRunner);
    ok(
      "claude's login prints the /login then /exit instruction before running",
      claudeRunnerCode === 0 &&
        claudeOut.some((l: string) => l === "In Claude Code, type /login, then /exit when it says you are logged in.") &&
        claudeOut.indexOf("In Claude Code, type /login, then /exit when it says you are logged in.") < claudeOut.indexOf("exec:" + fakePodman),
    );
  } finally {
    if (oldLog === undefined) delete process.env["FAKE_PODMAN_LOG"];
    else process.env["FAKE_PODMAN_LOG"] = oldLog;
    if (oldImages === undefined) delete process.env["FAKE_PODMAN_IMAGES"];
    else process.env["FAKE_PODMAN_IMAGES"] = oldImages;
    if (oldFail === undefined) delete process.env["FAKE_PODMAN_FAIL_PREPARE"];
    else process.env["FAKE_PODMAN_FAIL_PREPARE"] = oldFail;
    process.env["PATH"] = oldPath;
    if (oldKey === undefined) delete process.env["OPENAI_API_KEY"];
    else process.env["OPENAI_API_KEY"] = oldKey;
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  }
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
