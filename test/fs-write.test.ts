// ffi: @lightstart/plugins/native/ffi.json
// api.fs writes and removes files only inside a trusted session folder, never outside the folders, in
// .git or through .., and a watch calls its listener once on a change until it is stopped.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import type { Lightcode } from "../src/compose.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until, wait } from "@lightstart/test/headless.ts";

const files = `lightcode.plugin({
  id: "files",
  activate(api) {
    const root = () => api.folders.list()[0] ?? "";
    const split = (rest) => {
      const text = String(rest ?? "");
      const at = text.indexOf(" ");
      return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at + 1)];
    };
    api.commands.add({ name: "/write", run: (rest) => {
      const pair = split(rest);
      api.tell("write " + pair[0] + " " + String(api.fs.write(root() + "/" + pair[0], pair[1])));
    } });
    api.commands.add({ name: "/read", run: (rel) => {
      const value = api.fs.text(root() + "/" + String(rel ?? ""));
      api.tell("read " + (value === null ? "null" : value));
    } });
    api.commands.add({ name: "/remove", run: (rel) => {
      const name = String(rel ?? "");
      api.tell("remove " + name + " " + String(api.fs.remove(root() + "/" + name)));
    } });
    api.commands.add({ name: "/watch", run: (rel) => {
      if (globalThis.__w) globalThis.__w.stop();
      globalThis.__watchCount = 0;
      globalThis.__w = api.fs.watch(root() + "/" + String(rel ?? ""), () => {
        globalThis.__watchCount = (globalThis.__watchCount ?? 0) + 1;
        api.tell("watch fired");
      });
      api.tell("watching");
    } });
    api.commands.add({ name: "/stopwatch", run: () => {
      if (globalThis.__w) globalThis.__w.stop();
      api.tell("stopped");
    } });
    api.commands.add({ name: "/count", run: () => { api.tell("count " + String(globalThis.__watchCount ?? 0)); } });
  },
});`;

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-fs-write-"));
  const home = mkdtempSync(join(tmpdir(), "lightcode-fs-write-home-"));
  const outsideName = basename(folder) + "-out.txt";
  const outside = join(folder, "..", outsideName);
  const open = (trusted: boolean): Promise<Lightcode> =>
    openLightcode({
      folder,
      before: async (w: Lightcode) => {
        const store = new Store(home);
        if (trusted) store.trust(folder);
        await w.host.session.useStore(store);
        w.js.extra = [new PluginSource("files.js", files)];
      },
    });
  const submit = (w: Lightcode, line: string): string => {
    w.host.roles.chat.submit(line);
    return w.host.screen.message.peek();
  };

  let w = await open(false);
  eq("a write inside an untrusted folder is refused", submit(w, "/write nope.txt x"), "write nope.txt false");
  ok("and nothing was written there", !existsSync(join(folder, "nope.txt")));

  w = await open(true);
  eq("a write inside the trusted folder lands", submit(w, "/write note.txt hello world"), "write note.txt true");
  eq("the file has the whole text", readFileSync(join(folder, "note.txt"), "utf8"), "hello world");
  eq("and api.fs.text reads it back", submit(w, "/read note.txt"), "read hello world");
  eq("a write makes its folders", submit(w, "/write sub/dir/deep.txt deep"), "write sub/dir/deep.txt true");
  eq("the nested file reads back", submit(w, "/read sub/dir/deep.txt"), "read deep");
  eq("outside the folders is refused", submit(w, "/write ../" + outsideName + " x"), "write ../" + outsideName + " false");
  ok("nothing outside was written", !existsSync(outside));
  eq("through .. is refused", submit(w, "/write sub/../../" + outsideName + " x"), "write sub/../../" + outsideName + " false");
  eq("inside .git is refused", submit(w, "/write .git/config x"), "write .git/config false");
  ok("and .git was not made", !existsSync(join(folder, ".git")));
  eq("remove takes one file", submit(w, "/remove note.txt"), "remove note.txt true");
  ok("the file is gone", !existsSync(join(folder, "note.txt")));
  eq("and reads as missing", submit(w, "/read note.txt"), "read null");
  eq("removing a missing file is false", submit(w, "/remove note.txt"), "remove note.txt false");

  eq("a file to watch is written", submit(w, "/write watched.txt one"), "write watched.txt true");
  eq("a watch starts", submit(w, "/watch watched.txt"), "watching");
  eq("a later write changes it", submit(w, "/write watched.txt two"), "write watched.txt true");
  ok("the listener runs after the write", await until(() => w.host.screen.message.peek() === "watch fired", 5000));
  eq("one change calls it once", submit(w, "/count"), "count 1");
  eq("the watch stops", submit(w, "/stopwatch"), "stopped");
  submit(w, "/write watched.txt three");
  await wait(1300);
  eq("and the listener does not run after stop", submit(w, "/count"), "count 1");

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(outside, { force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exit(1);
});
