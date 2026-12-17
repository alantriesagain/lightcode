// ffi: @lightstart/pty/native/ffi.json
// The hub's children over a temp store: a small sh script in a pty, dispatched into a temp folder;
// children() lists it; a client attaches, gives it a size and reads its stty size back; a line is
// echoed through the stream; a resize is seen (the node pty stand-in cannot resize, so it keeps the
// old size and the same check line); "quit" ends the stream and the child is listed exited with its
// code; a folder that is not there is refused; a call without the hub's token is 401.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { DispatchRequest } from "@lightstart/harness/hub/protocol.ts";
import { BUILD_ID } from "../src/build.ts";

const standIn = (globalThis as unknown as { ptyNodeStandIn?: boolean }).ptyNodeStandIn === true;

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const lastSize = (text: string): string => {
  const found = [...text.matchAll(/(\d+) (\d+)\r?\n/g)];
  const last = found[found.length - 1];
  return last === undefined ? "none" : last[1] + " " + last[2];
};

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-hub-children-"));
  const store = join(root, "store");
  const records = join(root, "records");
  const folder = join(root, "project");
  mkdirSync(store);
  mkdirSync(folder);
  const script = join(root, "child.sh");
  writeFileSync(
    script,
    "stty size\n" +
      "while IFS= read -r line; do\n" +
      "  if [ \"$line\" = \"quit\" ]; then exit 7; fi\n" +
      "  if [ \"$line\" = \"args\" ]; then printf 'args:%s\\n' \"$*\"; continue; fi\n" +
      "  stty size\n" +
      "  printf 'got:%s\\n' \"$line\"\n" +
      "done\n",
  );

  const options = new HubOptions();
  options.recordsRoot = records;
  options.childCommand = ["sh", script];
  const hub = await startHub(store, options);
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(store);

  const missing = new DispatchRequest();
  missing.folder = join(root, "not-there");
  const refused = await client.dispatch(missing);
  ok("a folder that does not exist is refused, with a reason", !refused.ok && refused.why.length > 0);

  const request = new DispatchRequest();
  request.folder = folder;
  request.task = "t-abc";
  request.cols = 100;
  request.rows = 40;
  const answer = await client.dispatch(request);
  ok("the child starts in its pty", answer.ok && answer.pid > 0);
  const pid = answer.pid;

  const listed = await client.children();
  eq("children() lists it", String(listed.length), "1");
  ok("in its folder, not exited", listed.length > 0 && listed[0].folder === folder && !listed[0].exited);
  eq("a child records the hub's build", listed.length > 0 ? listed[0].build : "none", BUILD_ID);
  eqn("with the pid dispatch answered", listed.length > 0 ? listed[0].pid : 0, pid);

  let transcript = "";
  let ended = false;
  const stream = client.attach(String(pid), 100, 40, (text: string) => {
    transcript += text;
  }, () => {
    ended = true;
  });

  let attached = 0;
  const attachUntil = Date.now() + 3000;
  while (Date.now() < attachUntil && attached === 0) {
    const now = await client.children();
    attached = now.length > 0 ? now[0].attached : 0;
    if (attached === 0) await wait(10);
  }
  ok("a client attaches to the child", attached > 0);

  const extra = client.attach(String(pid), 100, 40, () => {}, () => {});
  let two = 0;
  const twoUntil = Date.now() + 3000;
  while (Date.now() < twoUntil && two < 2) {
    const now = await client.children();
    two = now.length > 0 ? now[0].attached : 0;
    if (two < 2) await wait(10);
  }
  eqn("a second client attaches", two, 2);
  extra.close();
  let remaining = -1;
  const leaveUntil = Date.now() + 3000;
  while (Date.now() < leaveUntil && remaining !== 1) {
    const now = await client.children();
    remaining = now.length > 0 ? now[0].attached : 0;
    if (remaining !== 1) await wait(10);
  }
  eqn("a client that leaves is no longer attached", remaining, 1);

  ok("input is taken", await client.input(String(pid), "size\n"));
  const echoUntil = Date.now() + 4000;
  while (Date.now() < echoUntil && !transcript.includes("got:size")) await wait(10);
  ok("the line is echoed through the stream", transcript.includes("got:size"));
  eq("the child has the attach's size", lastSize(transcript), "40 100");

  ok("input is taken for the arguments", await client.input(String(pid), "args\n"));
  const argsUntil = Date.now() + 4000;
  while (Date.now() < argsUntil && !transcript.includes("args:")) await wait(10);
  ok("a dispatched task reaches the child as --task", transcript.includes("--task t-abc"));
  ok("a request with no harness passes no --harness", transcript.includes("args:") && !transcript.includes("--harness"));

  ok("a resize is taken", await client.resize(String(pid), 120, 50));
  await client.input(String(pid), "again\n");
  const againUntil = Date.now() + 4000;
  while (Date.now() < againUntil && !transcript.includes("got:again")) await wait(10);
  ok("the second line is echoed too", transcript.includes("got:again"));
  eq("the resize is seen", lastSize(transcript), standIn ? "40 100" : "50 120");

  await client.input(String(pid), "quit\n");
  const endUntil = Date.now() + 4000;
  while (Date.now() < endUntil && !ended) await wait(10);
  ok("the stream ends when the child exits", ended);

  let exited = false;
  let code = -1;
  const exitUntil = Date.now() + 4000;
  while (Date.now() < exitUntil && !exited) {
    const now = await client.children();
    if (now.length > 0) {
      exited = now[0].exited;
      code = now[0].exitCode;
    }
    if (!exited) await wait(10);
  }
  ok("the child is listed exited", exited);
  eqn("with its exit code", code, 7);
  stream.close();

  // The assistant: started with --assistant instead of --dir, whatever folder the request names.
  const assistant = new DispatchRequest();
  assistant.assistant = true;
  assistant.folder = join(root, "not-there");
  const started = await client.dispatch(assistant);
  ok("the assistant starts without a folder of its own", started.ok && started.pid > 0);
  let said = "";
  const watch = client.attach(String(started.pid), 100, 40, (text: string) => {
    said += text;
  }, () => {});
  // Output reaches a client from the moment it attaches: ask for the arguments once attached.
  const askUntil = Date.now() + 4000;
  while (Date.now() < askUntil && !said.includes("args:")) {
    await client.input(String(started.pid), "args\n");
    await wait(100);
  }
  ok("it is started with --assistant, not --dir", said.includes("args:--assistant") && !said.includes("--dir"));
  await client.input(String(started.pid), "quit\n");
  watch.close();

  // A harness given reaches the child as --harness.
  const harnessed = new DispatchRequest();
  harnessed.folder = folder;
  harnessed.harness = "jobs";
  const startedHarness = await client.dispatch(harnessed);
  ok("a request with a harness starts", startedHarness.ok && startedHarness.pid > 0);
  let harnessSaid = "";
  const harnessWatch = client.attach(String(startedHarness.pid), 100, 40, (text: string) => {
    harnessSaid += text;
  }, () => {});
  const harnessUntil = Date.now() + 4000;
  while (Date.now() < harnessUntil && !harnessSaid.includes("args:")) {
    await client.input(String(startedHarness.pid), "args\n");
    await wait(100);
  }
  ok("it is started with --harness jobs", harnessSaid.includes("args:--dir " + folder + " --harness jobs"));
  await client.input(String(startedHarness.pid), "quit\n");
  harnessWatch.close();

  const unauthorized = await fetch("http://127.0.0.1:" + String(hub.port) + "/api/children");
  eq("a call without the token is refused", String(unauthorized.status), "401");

  ok("stop is answered", await client.stop());
  await wait(100);
  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
