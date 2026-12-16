// The on-demand hub start for task writes (HubClient.taskOnDemand): with no hub, a program to
// start and a stand-in spawn that starts one, the call starts the hub and is retried once; with
// no program (a test, a selftest, --ephemeral) it answers null and spawns nothing; a spawn that
// fails answers null.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { TaskChange } from "@lightstart/harness/hub/protocol.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-tasks-demand-"));
  const records = join(base, "records");
  const store = join(base, "store");
  const options = new HubOptions();
  options.recordsRoot = records;

  const client = new HubClient(store);
  client.pollMs = 200;
  let spawns = 0;
  let hub: Awaited<ReturnType<typeof startHub>> | null = null;
  client.onSpawn = async (_executable: string, _extra: string[]): Promise<boolean> => {
    spawns++;
    const started = await startHub(store, options);
    if (typeof started === "string") return false;
    hub = started;
    return true;
  };

  const add = new TaskChange();
  add.project = "p1";
  add.title = "Made on demand";
  add.by = "user";
  const made = await client.taskOnDemand(add, true, "/fake/lightcode");
  ok("a task write starts the hub and retries once it answers", made !== null && made.title === "Made on demand" && spawns === 1);
  eq("the started hub wrote the task", String(made !== null ? made.rev : 0), "1");

  const update = new TaskChange();
  update.project = "p1";
  update.id = made !== null ? made.id : "";
  update.state = "doing";
  update.by = "user";
  const moved = await client.taskOnDemand(update, false, "/fake/lightcode");
  ok("a write with the hub up needs no start", moved !== null && moved.state === "doing" && spawns === 1);

  if (hub !== null) (hub as { stop(): void }).stop();

  const none = new HubClient(join(base, "none"));
  let noneSpawns = 0;
  none.onSpawn = async (): Promise<boolean> => {
    noneSpawns++;
    return true;
  };
  const quiet = new TaskChange();
  quiet.project = "p1";
  quiet.title = "Not made";
  quiet.by = "user";
  eq("with no program to start it answers null", String(await none.taskOnDemand(quiet, true, "")), "null");
  eq("and spawns nothing", String(noneSpawns), "0");

  const failing = new HubClient(join(base, "failing"));
  failing.pollMs = 200;
  let tries = 0;
  failing.onSpawn = async (): Promise<boolean> => {
    tries++;
    return false;
  };
  eq("a spawn that fails answers null", String(await failing.taskOnDemand(quiet, true, "/fake/lightcode")), "null");
  eq("after trying once", String(tries), "1");

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
