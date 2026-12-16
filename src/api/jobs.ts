// The plugin API's `jobs` calls, answered for the runtime (runtime.ts dispatches by namespace):
// the jobs harness's folder read and changed natively. tracker.json can be tens of megabytes, so
// each call checks the file's size and mtime and parses it only when they changed, keeping its
// derived answers (status counts and the pipeline rows as built objects) and not the parsed tree;
// questions.json and today.md are cached the same way. setStatus rewrites tracker.json atomically
// under the rules fs.write applies (only inside the session's folders of a trusted folder).
import { PreludePart } from "@lightstart/plugins/prelude.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeAtomic } from "@lightstart/lib/fs.ts";
import { errorMessage, recordOf } from "@lightstart/lib/json.ts";
import { log } from "@lightstart/lib/log.ts";
import type { JsRuntime } from "@lightstart/harness/runtime/runtime.ts";
import { HostAnswer } from "@lightstart/plugins/engine.ts";
import { checkPath } from "@lightstart/harness/api/fs.ts";
import { answer, answerText, json, listText, objectText, str } from "@lightstart/harness/api/values.ts";

class StatusCount {
  status = "";
  count = 0;
}

class JobRow {
  id = "";
  title = "";
  company = "";
  place = "";
  pay = "";
  status = "";
  seen = "";
  note = "";
  statusNote = "";
  interview = "";
  rejectedAt = "";
  url = "";
  applyUrl = "";
}

class TrackerCache {
  stamp = "";
  valid = false;
  counts: StatusCount[] = [];
  total = 0;
  rows: JobRow[] = [];
}

class QuestionEntry {
  job = "";
  questions: string[] = [];
}

class QuestionsCache {
  stamp = "";
  entries: QuestionEntry[] = [];
}

class TodaySection {
  heading = "";
  items: string[] = [];
}

class TodayCache {
  stamp = "";
  title = "";
  sections: TodaySection[] = [];
}

class FileStat {
  stamp = "";
  mtimeMs = 0;
}

const trackerCaches = new Map<string, TrackerCache>();
const questionCaches = new Map<string, QuestionsCache>();
const todayCaches = new Map<string, TodayCache>();

const fileStat = (path: string): FileStat | null => {
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    const f = new FileStat();
    f.stamp = String(st.mtimeMs) + ":" + String(st.size);
    f.mtimeMs = Math.floor(st.mtimeMs);
    return f;
  } catch {
    return null;
  }
};

const parseTracker = (text: string, cache: TrackerCache): void => {
  cache.counts = [];
  cache.total = 0;
  cache.rows = [];
  let value: unknown = null;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return;
  }
  if (!Array.isArray(value)) return;
  cache.valid = true;
  const postings = value as unknown[];
  const rows: JobRow[] = [];
  for (const item of postings) {
    const r = recordOf(item);
    if (r === null) continue;
    const status = str(r["status"]);
    let count: StatusCount | null = null;
    for (const known of cache.counts) {
      if (known.status === status) {
        count = known;
        break;
      }
    }
    if (count === null) {
      count = new StatusCount();
      count.status = status;
      cache.counts.push(count);
    }
    count.count += 1;
    cache.total += 1;
    if (status === "new" || status === "skip") continue;
    const row = new JobRow();
    row.id = str(r["id"]);
    row.title = str(r["title"]);
    row.company = str(r["company"]);
    row.place = str(r["place"]);
    row.pay = str(r["pay"]);
    row.status = status;
    row.seen = str(r["seen"]);
    row.note = str(r["note"]);
    row.statusNote = str(r["statusNote"]);
    row.interview = str(r["interview"]);
    row.rejectedAt = str(r["rejectedAt"]);
    row.url = str(r["url"]);
    row.applyUrl = str(r["applyUrl"]);
    rows.push(row);
  }
  rows.sort((a: JobRow, b: JobRow): number => (a.seen > b.seen ? -1 : a.seen < b.seen ? 1 : 0));
  cache.rows = rows;
};

const trackerOf = (folder: string, st: FileStat | null): TrackerCache | null => {
  if (st === null) {
    trackerCaches.delete(folder);
    return null;
  }
  const hit = trackerCaches.get(folder);
  if (hit !== undefined && hit.stamp === st.stamp) return hit;
  const cache = new TrackerCache();
  cache.stamp = st.stamp;
  try {
    const text = readFileSync(join(folder, "tracker.json"), "utf8");
    parseTracker(text, cache);
  } catch {
  }
  trackerCaches.set(folder, cache);
  return cache;
};

const questionsOf = (folder: string): QuestionEntry[] => {
  const path = join(folder, "questions.json");
  const st = fileStat(path);
  if (st === null) {
    questionCaches.delete(folder);
    return [];
  }
  const hit = questionCaches.get(folder);
  if (hit !== undefined && hit.stamp === st.stamp) return hit.entries;
  const cache = new QuestionsCache();
  cache.stamp = st.stamp;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const r = recordOf(value);
    if (r !== null) {
      for (const key of Object.keys(r)) {
        const entry = new QuestionEntry();
        entry.job = key;
        const arr = r[key];
        if (Array.isArray(arr)) for (const q of arr as unknown[]) if (typeof q === "string") entry.questions.push(q);
        cache.entries.push(entry);
      }
    }
  } catch {
  }
  questionCaches.set(folder, cache);
  return cache.entries;
};

const parseToday = (text: string, cache: TodayCache): void => {
  cache.title = "";
  cache.sections = [];
  let titled = false;
  let section: TodaySection | null = null;
  let item: string | null = null;
  const flush = (): void => {
    if (section !== null && item !== null) section.items.push(item);
    item = null;
  };
  for (const raw of text.split("\n")) {
    if (raw.startsWith("# ")) {
      if (titled) break;
      flush();
      cache.title = raw.slice(2).trim();
      titled = true;
      section = null;
      continue;
    }
    if (!titled) continue;
    if (raw.startsWith("## ")) {
      flush();
      section = new TodaySection();
      section.heading = raw.slice(3).trim();
      cache.sections.push(section);
      continue;
    }
    if (section === null) continue;
    if (raw.startsWith("- ")) {
      flush();
      item = raw.slice(2).trim();
      continue;
    }
    if (item !== null && (raw.startsWith(" ") || raw.startsWith("\t"))) {
      const t = raw.trim();
      if (t.length > 0) item = item.length > 0 ? item + " " + t : t;
      continue;
    }
    flush();
  }
  flush();
};

const todayOf = (folder: string): TodayCache => {
  const empty = new TodayCache();
  const path = join(folder, "today.md");
  const st = fileStat(path);
  if (st === null) {
    todayCaches.delete(folder);
    return empty;
  }
  const hit = todayCaches.get(folder);
  if (hit !== undefined && hit.stamp === st.stamp) return hit;
  const cache = new TodayCache();
  cache.stamp = st.stamp;
  try {
    parseToday(readFileSync(path, "utf8"), cache);
  } catch {
  }
  todayCaches.set(folder, cache);
  return cache;
};

const applicationFolders = (folder: string): string[] => {
  const dir = join(folder, "applications");
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    try {
      if (statSync(join(dir, name)).isDirectory()) out.push(name);
    } catch {
    }
  }
  out.sort();
  return out;
};

const folderFor = (folders: string[], id: string): string => {
  if (id.length === 0) return "";
  const prefix = id + "-";
  for (const name of folders) if (name.startsWith(prefix)) return name;
  return "";
};

const jsonStrings = (items: string[]): string => {
  const out: string[] = [];
  for (const item of items) out.push(json(item));
  return listText(out);
};

const rowText = (row: JobRow, folder: string): string =>
  objectText(
    ["id", "title", "company", "place", "pay", "status", "seen", "note", "statusNote", "interview", "rejectedAt", "url", "applyUrl", "folder"],
    [
      json(row.id),
      json(row.title),
      json(row.company),
      json(row.place),
      json(row.pay),
      json(row.status),
      json(row.seen),
      json(row.note),
      json(row.statusNote),
      json(row.interview),
      json(row.rejectedAt),
      json(row.url),
      json(row.applyUrl),
      json(folder),
    ],
  );

const indentOf = (text: string): string => {
  const m = /^([ \t]+)\S/m.exec(text);
  return m === null ? "" : m[1];
};

/** Plugin call `name` with its arguments `a`, answered; null for a call of another namespace. */
export const answerJobs = (rt: JsRuntime, name: string, a: unknown[]): HostAnswer | null => {
  switch (name) {
    case "jobs.summary": {
      const folder = resolve(str(a[0]));
      const st = fileStat(join(folder, "tracker.json"));
      const cache = trackerOf(folder, st);
      const counts: string[] = [];
      let total = 0;
      let changed = 0;
      if (cache !== null && cache.valid) {
        total = cache.total;
        changed = st === null ? 0 : st.mtimeMs;
        for (const count of cache.counts) counts.push(json(count.status) + ":" + String(count.count));
      }
      const countsText = "{" + counts.join(",") + "}";
      return answerText(objectText(["counts", "total", "changed"], [countsText, String(total), String(changed)]));
    }
    case "jobs.pipeline": {
      const folder = resolve(str(a[0]));
      const st = fileStat(join(folder, "tracker.json"));
      const cache = trackerOf(folder, st);
      const out: string[] = [];
      if (cache !== null) {
        const folders = applicationFolders(folder);
        for (const row of cache.rows) out.push(rowText(row, folderFor(folders, row.id)));
      }
      return answerText(listText(out));
    }
    case "jobs.application": {
      const folder = resolve(str(a[0]));
      const name = str(a[1]);
      if (name.length === 0 || name.includes("/") || name.includes("..")) return answer(null);
      const dir = join(folder, "applications", name);
      try {
        if (!statSync(dir).isDirectory()) return answer(null);
      } catch {
        return answer(null);
      }
      let notes = "";
      try {
        notes = readFileSync(join(dir, "notes.md"), "utf8");
      } catch {
      }
      const files: string[] = [];
      try {
        for (const entry of readdirSync(dir)) {
          try {
            if (statSync(join(dir, entry)).isFile()) files.push(entry);
          } catch {
          }
        }
      } catch {
      }
      files.sort();
      const filesText = jsonStrings(files);
      return answerText(objectText(["name", "notes", "files"], [json(name), json(notes), filesText]));
    }
    case "jobs.questions": {
      const folder = resolve(str(a[0]));
      const entries = questionsOf(folder);
      const out: string[] = [];
      for (const entry of entries) out.push(objectText(["job", "questions"], [json(entry.job), jsonStrings(entry.questions)]));
      return answerText(listText(out));
    }
    case "jobs.today": {
      const folder = resolve(str(a[0]));
      const cache = todayOf(folder);
      const sections: string[] = [];
      for (const section of cache.sections) sections.push(objectText(["heading", "items"], [json(section.heading), jsonStrings(section.items)]));
      return answerText(objectText(["title", "sections"], [json(cache.title), listText(sections)]));
    }
    case "jobs.setStatus": {
      const folder = str(a[0]);
      const id = str(a[1]);
      const status = str(a[2]);
      const note = str(a[3]);
      if (folder.length === 0) return answer(false);
      const trackerPath = join(folder, "tracker.json");
      const p = checkPath(rt, trackerPath, "jobs.setStatus");
      if (p.why.length > 0) {
        log("plugins: " + p.why);
        return answer(false);
      }
      let before = "";
      try {
        before = readFileSync(p.path, "utf8");
      } catch {
        return answer(false);
      }
      let value: unknown = null;
      try {
        value = JSON.parse(before) as unknown;
      } catch {
        return answer(false);
      }
      if (!Array.isArray(value)) return answer(false);
      const postings = value as unknown[];
      let target: Record<string, unknown> | null = null;
      for (const item of postings) {
        const r = recordOf(item);
        if (r !== null && str(r["id"]) === id) {
          target = r;
          break;
        }
      }
      if (target === null) return answer(false);
      target["status"] = status;
      if (note.length > 0) target["statusNote"] = note;
      const indent = indentOf(before);
      let text = JSON.stringify(value, null, indent);
      if (before.endsWith("\n")) text += "\n";
      try {
        writeAtomic(p.path, text);
      } catch (err) {
        log("plugins: jobs.setStatus: " + errorMessage(err, "error"));
        return answer(false);
      }
      trackerCaches.delete(resolve(folder));
      return answer(true);
    }
    default:
      return null;
  }
};

/** The `jobs` namespace of the plugin API, its JS side: the calls these answers take. */
export const NAMESPACE_JOBS = new PreludePart("jobs", `        summary: (folder) => call("jobs.summary", String(folder)),
        pipeline: (folder) => call("jobs.pipeline", String(folder)),
        application: (folder, name) => call("jobs.application", String(folder), String(name)),
        questions: (folder) => call("jobs.questions", String(folder)),
        today: (folder) => call("jobs.today", String(folder)),
        setStatus: (folder, id, status, note) => call("jobs.setStatus", String(folder), String(id), String(status), String(note ?? "")),
`);
