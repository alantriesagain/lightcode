// The home's workers: a fake hub over a small HTTP server answers two workers, one stale, and a live
// lightcode whose session runs on a worker. The model lists the workers in a group after the
// projects with their state, load, agents and session count, marks the session with @<worker>, and
// refuses to show a worker row while saying what it is.
import { createServer } from "node:http";
import type { Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { HomeGroup, HomeModel, HomeOptions, HomeRow } from "../src/home/model.ts";
import { BUILD_ID } from "../src/build.ts";

const groupOf = (model: HomeModel, name: string): HomeGroup | null => {
  for (const g of model.groups.peek()) if (g.name === name) return g;
  return null;
};

const rowWith = (model: HomeModel, title: string): HomeRow | null => {
  for (const g of model.groups.peek()) for (const r of g.rows) if (r.title === title) return r;
  return null;
};

const worker = (id: string, name: string, stale: boolean, cpus: number, load: number[], agents: unknown[], providers: string[], sessions: number): unknown => {
  const v: unknown = {
    id,
    name,
    kind: "ssh",
    online: !stale,
    stale,
    lastSeenMs: 1,
    lightcode: "1.2.3",
    os: "linux",
    arch: "x86_64",
    host: name.toLowerCase() + "-host",
    cpus,
    memoryMb: 16384,
    load,
    agents,
    providers,
    box: true,
    hubSessions: sessions,
  };
  return v;
};

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-home-workers-"));
  const store = join(root, "store");
  const records = join(root, "records");
  const devFolder = join(root, "dev");
  mkdirSync(store);
  mkdirSync(records);
  mkdirSync(devFolder);
  mkdirSync(join(store, "hub"), { recursive: true });

  const options = new HomeOptions();
  options.storeRoot = store;
  options.recordsRoot = records;
  const model = new HomeModel(options);
  const assistantFolder = model.assistantFolder;

  const alpha = worker(
    "alpha",
    "Alpha",
    false,
    8,
    [0.5, 0.4, 0.3],
    [{ id: "claude", version: "2.0.0", login: true }, { id: "light-agent", providers: ["anthropic", "openai"] }],
    ["anthropic", "openai"],
    3,
  );
  const beta = worker("beta", "Beta", true, 4, [1.25], [{ id: "opencode", version: "1.0.0", login: true }], [], 0);
  const lightcodes: unknown[] = [
    { pid: 131, port: 1, token: "a", folder: assistantFolder, project: "", agent: "claude", session: "assistant", state: "idle", title: "Assistant", task: "", turns: 0, outcome: "", registeredMs: 1, assistant: true },
    { pid: 132, port: 1, token: "d", folder: devFolder, project: "dev", agent: "claude", session: "dev", state: "idle", title: "Dev session", task: "", turns: 0, outcome: "", registeredMs: 1, assistant: false, device: "alpha" },
  ];
  const workers: unknown[] = [alpha, beta];
  const state = (): unknown => {
    const v: unknown = { pid: process.pid, startedMs: 1, build: BUILD_ID, lightcodes };
    return v;
  };

  const server: Server = createServer((req, res) => {
    const path = req.url ?? "";
    let body = "{}";
    if (path.startsWith("/api/state")) body = JSON.stringify(state());
    else if (path.startsWith("/api/workers")) body = JSON.stringify({ workers });
    else if (path.startsWith("/api/children")) body = JSON.stringify({ children: [] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = address !== null && typeof address === "object" ? address.port : 0;
  writeFileSync(join(store, "hub", "hub.json"), JSON.stringify({ pid: process.pid, port, token: "test-token", startedMs: 1, build: BUILD_ID }, null, 2) + "\n");

  await model.start();

  const workersGroup = groupOf(model, "Workers");
  ok("the Workers group is listed", workersGroup !== null);
  ok("it comes after the projects", model.groups.peek().length > 1 && model.groups.peek()[model.groups.peek().length - 1].name === "Workers");
  ok("the assistant stays first", model.groups.peek()[0].name === "Assistant");
  eqn("it holds one row per worker", workersGroup !== null ? workersGroup.rows.length : -1, 2);

  const alphaRow = workersGroup !== null ? workersGroup.rows[0] : null;
  const betaRow = workersGroup !== null ? workersGroup.rows[1] : null;
  eq("the online worker is named and marked online", alphaRow !== null ? alphaRow.title + " " + alphaRow.state : "", "Alpha online");
  eq(
    "its load, agents and session count",
    alphaRow !== null ? alphaRow.detail : "",
    "online · load 0.5/8 · claude, light agent(anthropic, openai) · 3 sessions",
  );
  eq("the stale worker is marked stale", betaRow !== null ? betaRow.title + " " + betaRow.state : "", "Beta stale");
  eq("it lists the agent it can run and no sessions", betaRow !== null ? betaRow.detail : "", "stale · load 1.25/4 · opencode · 0 sessions");
  ok("worker rows are not showable", alphaRow !== null && !alphaRow.started && alphaRow.worker);

  const dev = rowWith(model, "Dev session @Alpha");
  ok("a session on a worker shows @<worker> after its title", dev !== null);
  const plain = rowWith(model, "Assistant");
  ok("a session without a device has no marker", plain !== null);

  ok("showing a worker is refused", !(await model.show(alphaRow !== null ? alphaRow.key : "")));
  ok("and home says what it is", model.message.value.includes("Alpha is a worker") && model.message.value.includes("3 sessions"));

  model.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
