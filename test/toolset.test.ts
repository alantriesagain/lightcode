// ffi: @lightstart/plugins/native/ffi.json
// The `toolset` namespace through the app: a plugin lists the harness's nine file and shell tools,
// then runs them in the session's folder: a Read then an Edit (the read kept across calls, the
// change answering its old and new text and a patch), an Edit of a file it did not read refused by
// the tool's own rule, a Write, Bash, Grep and Glob. A path outside the folder is not refused: the
// tools resolve relative paths under the folder and take absolute paths as they are.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { until } from "@lightstart/test/headless.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const plugin = `lightcode.plugin({
  id: "toolset-test",
  activate(api) {
    api.commands.add({ name: "/tlist", help: "list the tools", run: () => api.tell(api.toolset.list().map((t) => t.name).join(",")) });
    api.commands.add({ name: "/trun", help: "run a tool", run: (arg) => {
      const v = JSON.parse(arg);
      api.toolset.run(v[0], v[1]).then((r) => api.tell(JSON.stringify(r)), (e) => api.tell("ERR " + (e && e.message ? e.message : String(e))));
    } });
  },
});`;

interface Result {
  text: string;
  isError: boolean;
  path?: string;
  oldText?: string;
  newText?: string;
  patch?: string;
}

/** Run `name` with `input` through a plugin's command; the result the answer settles with. */
const run = async (w: Lightcode, name: string, input: unknown): Promise<Result> => {
  w.host.screen.message.value = "";
  w.host.roles.chat.submit("/trun " + JSON.stringify([name, input]));
  await until(() => w.host.screen.message.peek() !== "");
  const text = w.host.screen.message.peek();
  if (text.startsWith("ERR ")) throw new Error(text);
  return JSON.parse(text) as Result;
};

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-toolset-"));
  const outside = mkdtempSync(join(tmpdir(), "lightcode-toolset-outside-"));
  const doc = join(folder, "doc.txt");
  const multi = join(folder, "multi.txt");
  const made = join(folder, "made.txt");
  const away = join(outside, "away.txt");
  writeFileSync(doc, "one\ntwo\nthree\n");
  writeFileSync(multi, "x\nx\n");
  writeFileSync(away, "elsewhere\n");
  const w = await openLightcode({
    folder,
    plugins: {},
    before: (w: Lightcode) => {
      w.js.extra = [new PluginSource("toolset-test.js", plugin)];
    },
  });

  const listed = JSON.parse(w.js.answer("toolset.list", "[]").text) as { name: string; description: string; input: unknown }[];
  eq("the namespace lists the light agent's nine tools", listed.map((t) => t.name).join(","), "Read,Write,Edit,Bash,BashOutput,BashStop,Grep,Glob,LS");
  ok("each tool carries a description and an input schema", listed.every((t) => t.description.length > 0 && t.input !== null));

  w.host.screen.message.value = "";
  w.host.roles.chat.submit("/tlist");
  await until(() => w.host.screen.message.peek() !== "");
  eq("a plugin reads the same list through the prelude", w.host.screen.message.peek(), "Read,Write,Edit,Bash,BashOutput,BashStop,Grep,Glob,LS");

  const read = await run(w, "Read", { file_path: "doc.txt" });
  ok("Read answers the file's lines", !read.isError && read.text.includes("one") && read.text.includes("three"));

  const edit = await run(w, "Edit", { file_path: "doc.txt", old_string: "two", new_string: "TWO" });
  ok("Edit answers its change and a patch", !edit.isError && edit.path === doc && (edit.oldText ?? "").includes("two") && (edit.newText ?? "").includes("TWO") && (edit.patch ?? "").includes("TWO"));
  eq("the file changed", readFileSync(doc, "utf8"), "one\nTWO\nthree\n");

  const refused = await run(w, "Edit", { file_path: "multi.txt", old_string: "x", new_string: "y" });
  ok("Edit without a Read of a file with several matches is refused", refused.isError && refused.text.includes("was not read"));
  eq("and the file is untouched", readFileSync(multi, "utf8"), "x\nx\n");

  const write = await run(w, "Write", { file_path: "made.txt", content: "hello\n" });
  ok("Write makes a new file", !write.isError && existsSync(made) && readFileSync(made, "utf8") === "hello\n");

  const bash = await run(w, "Bash", { command: "echo hi" });
  ok("Bash runs in the folder", !bash.isError && bash.text === "hi");

  const grep = await run(w, "Grep", { pattern: "TWO" });
  ok("Grep finds the file", !grep.isError && grep.text.includes("doc.txt") && grep.text.includes("TWO"));

  const glob = await run(w, "Glob", { pattern: "*.txt" });
  ok("Glob finds the file", !glob.isError && glob.text.includes("doc.txt"));

  const aside = await run(w, "Read", { file_path: away });
  ok("an absolute path outside the folder is read, as the tool does today", !aside.isError && aside.text.includes("elsewhere"));

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  done();
};

void main();
