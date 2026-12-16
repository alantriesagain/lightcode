// The project's message history: appended to <records root>/projects/<id>/history.jsonl, never
// rewritten in place, walked newest first with a repeat in a row walked once, a message added after
// the walk began leading it, only the file's tail parsed; another run reads the same; without a
// records root this run's messages only.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptHistory } from "@lightstart/harness/conversation/history.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const walk = (h: PromptHistory): string => {
  const out: string[] = [];
  for (let i = 0; ; i++) {
    const t = h.at(i);
    if (t === null) break;
    out.push(t);
  }
  return out.join(",");
};

const folder = mkdtempSync(join(tmpdir(), "lightcode-history-"));
const dir = join(folder, "projects", "path-test");
const h = new PromptHistory(dir);
for (const t of ["a", "b", "b", "c"]) h.add(t, "s1", 1000);
h.add("   ", "s1", 1000);
eq("walked newest first, a repeat in a row once", walk(h), "c,b,a");
h.add("d", "s2", 2000);
eq("a message added meanwhile leads", walk(h), "d,c,b,a");
eq("another run reads the same", walk(new PromptHistory(dir)), "d,c,b,a");

// The file is only appended to, and only its tail is read.
const many = new PromptHistory(dir);
for (let i = 0; i < 6000; i++) many.add("m" + String(i), "s", i);
const tail = walk(new PromptHistory(dir)).split(",");
ok("the walk is bounded to the file's newest lines", tail.length === 5000 && tail[0] === "m5999" && tail[tail.length - 1] === "m1000");
ok("nothing was rotated away", !existsSync(join(dir, "history.1.jsonl")));

const memory = new PromptHistory("");
memory.add("x", "", 0);
memory.add("y", "", 0);
eq("without a records root: this run's only", walk(memory) + " " + String(existsSync(join(folder, "x"))), "y,x false");
rmSync(folder, { recursive: true, force: true });
done();
