// ffi: @lightstart/plugins/native/ffi.json
// The jobs namespace through the app over a copy of the fixture in a temp folder: the summary of
// the tracker, the pipeline rows with their application folder, one applications folder's notes and
// files (refusing .. and /), the questions, today.md's newest summary, setStatus changing one
// posting and leaving the rest identical atomically, and setStatus refused in an untrusted folder.
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lightcode } from "../src/compose.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";

interface Summary {
  counts: Record<string, number>;
  total: number;
  changed: number;
}

interface JobRow {
  id: string;
  title: string;
  company: string;
  place: string;
  pay: string;
  status: string;
  seen: string;
  note: string;
  statusNote: string;
  interview: string;
  rejectedAt: string;
  url: string;
  applyUrl: string;
  folder: string;
}

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-jobs-api-"));
  const home = mkdtempSync(join(tmpdir(), "lightcode-jobs-api-home-"));
  const homeUntrusted = mkdtempSync(join(tmpdir(), "lightcode-jobs-api-home2-"));
  cpSync(join("test", "fixtures", "jobs"), folder, { recursive: true });
  const open = (trusted: boolean, homeDir: string): Promise<Lightcode> =>
    openLightcode({
      folder,
      before: async (w: Lightcode) => {
        const store = new Store(homeDir);
        if (trusted) store.trust(folder);
        await w.host.session.useStore(store);
      },
    });
  const call = (w: Lightcode, name: string, ...args: unknown[]): unknown => {
    const text = w.js.answer("jobs." + name, JSON.stringify(args)).text;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(name + " answered invalid JSON: " + text.slice(0, 160));
    }
  };

  let w = await open(true, home);

  const sum = call(w, "summary", folder) as Summary;
  const keys = Object.keys(sum.counts).sort();
  eq(
    "summary counts every status, unknown ones kept",
    keys.map((k: string) => k + "=" + String(sum.counts[k])).join(","),
    "applied=1,applied-unconfirmed=1,followup=1,interview=1,new=3,offer=1,rejected=1,screen=1,shortlist=1,skip=1",
  );
  eqn("summary total", sum.total, 12);
  eqn("summary changed is tracker.json's mtime", sum.changed, Math.floor(statSync(join(folder, "tracker.json")).mtimeMs));

  const rows = call(w, "pipeline", folder) as JobRow[];
  eq("pipeline ids newest seen first, without new or skip", rows.map((r: JobRow) => r.id).join(","), "1003,1004,1005,1006,1007,1008,1009,1011");
  eq("pipeline row has every field with defaults", Object.keys(rows[0]).join(","), "id,title,company,place,pay,status,seen,note,statusNote,interview,rejectedAt,url,applyUrl,folder");
  eq("pipeline row 1003 matches its application folder", rows[0].folder + "|" + rows[0].note + "|" + rows[0].statusNote, "1003-acme|Strong fit|Shortlisted by recruiter");
  eq("pipeline row 1007 has its interview", rows[4].interview + "|" + rows[4].statusNote, "2026-12-18T14:00:00Z|Phone screen passed");
  eq("pipeline row 1009 has its rejection", rows[6].rejectedAt + "|" + rows[6].statusNote, "2026-12-07T09:15:00Z|No sponsorship");
  eq("pipeline row 1011 missing fields are empty", [rows[7].note, rows[7].statusNote, rows[7].interview, rows[7].rejectedAt, rows[7].folder].join("|"), "||||");

  const app = JSON.parse(JSON.stringify(call(w, "application", folder, "1003-acme"))) as { name: string; notes: string; files: string[] };
  eq("application name and files sorted", app.name + ":" + app.files.join(","), "1003-acme:notes.md,resume.md");
  eq("application notes are notes.md", app.notes, readFileSync(join(folder, "applications", "1003-acme", "notes.md"), "utf8"));
  eq("application second folder", String(JSON.stringify(call(w, "application", folder, "j-globex-engineer")).includes('"files":["notes.md"]')), "true");
  eq("application refuses ..", String(call(w, "application", folder, "..")), "null");
  eq("application refuses a slash", String(call(w, "application", folder, "../1003-acme")), "null");
  eq("application missing is null", String(call(w, "application", folder, "missing")), "null");

  eq(
    "questions in file order",
    JSON.stringify(call(w, "questions", folder)),
    '[{"job":"1004 Globex","questions":["Are you authorized to work in this country?","What are your salary expectations?"]},{"job":"1007 Initech","questions":["Why do you want this role?"]}]',
  );

  const today = call(w, "today", folder) as { title: string; sections: { heading: string; items: string[] }[] };
  eq("today newest summary", today.title, "Job search: 2026-12-15 (Tuesday evening)");
  eq(
    "today sections and wrapped bullets joined",
    JSON.stringify(today.sections),
    '[{"heading":"Do this first","items":["Send the Acme application before noon","Check Globex replies"]},{"heading":"Questions","items":["Globex asks about salary"]}]',
  );

  const missing = join(folder, "nowhere");
  eq("missing folder summary is empty", JSON.stringify(call(w, "summary", missing)), '{"counts":{},"total":0,"changed":0}');
  eq("missing folder pipeline is empty", JSON.stringify(call(w, "pipeline", missing)), "[]");
  eq("missing folder questions are empty", JSON.stringify(call(w, "questions", missing)), "[]");
  eq("missing folder today is empty", JSON.stringify(call(w, "today", missing)), '{"title":"","sections":[]}');
  const bad = join(folder, "bad");
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(bad, "tracker.json"), "{not json");
  writeFileSync(join(bad, "questions.json"), "[]");
  writeFileSync(join(bad, "today.md"), "not a summary");
  eq("unparsable tracker summary is empty", JSON.stringify(call(w, "summary", bad)), '{"counts":{},"total":0,"changed":0}');
  eq("unparsable questions is empty", JSON.stringify(call(w, "questions", bad)), "[]");
  eq("today without a heading is empty", JSON.stringify(call(w, "today", bad)), '{"title":"","sections":[]}');

  const tracker = join(folder, "tracker.json");
  const beforeText = readFileSync(tracker, "utf8");
  const expected = JSON.parse(beforeText) as { id: string; status: string; statusNote?: string }[];
  for (const posting of expected) if (posting.id === "1001") {
    posting.status = "shortlist";
    posting.statusNote = "moved along";
  }
  eq("setStatus changes a posting", String(call(w, "setStatus", folder, "1001", "shortlist", "moved along")), "true");
  eq("tracker is rewritten with the same formatting and only that posting changed", readFileSync(tracker, "utf8"), JSON.stringify(expected, null, 2) + "\n");
  const afterSum = call(w, "summary", folder) as Summary;
  eq("summary sees the new statuses after setStatus", afterSum.counts["new"] + ":" + afterSum.counts["shortlist"], "2:2");

  eq("setStatus with an empty note keeps statusNote", String(call(w, "setStatus", folder, "1007", "offer", "")), "true");
  const parsedAfter = JSON.parse(readFileSync(tracker, "utf8")) as { id: string; status: string; statusNote?: string }[];
  const row1007 = parsedAfter.find((p: { id: string }) => p.id === "1007");
  eq("status set and old statusNote kept", row1007 === undefined ? "missing" : row1007.status + "|" + String(row1007.statusNote), "offer|Phone screen passed");
  eq("setStatus on an unknown id is false and leaves the file", String(call(w, "setStatus", folder, "9999", "offer", "x")) + ":" + String(readFileSync(tracker, "utf8") === JSON.stringify(parsedAfter, null, 2) + "\n"), "false:true");

  const unchanged = readFileSync(tracker, "utf8");
  closeLightcode(w);
  w = await open(false, homeUntrusted);
  eq("setStatus is refused in an untrusted folder", String(call(w, "setStatus", folder, "1001", "offer", "nope")), "false");
  ok("the tracker is unchanged", readFileSync(tracker, "utf8") === unchanged);

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(homeUntrusted, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
