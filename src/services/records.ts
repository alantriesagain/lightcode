// The records store (ASSISTANT.md, Records): what a session did, under ~/.lightcode/records/ by
// default, as a whole meta.json per session, an appended events.jsonl timeline and a project.json
// per project. Each session's files have one writer and every read comes from disk, so two
// lightcodes may share a root. Natively class instances do not stringify, so a meta is written as
// the literal its toJson builds, an event line as JSON text assembled from its fields, and a read
// parses short-lived values into classes.
import { appendFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { errorMessage, num, objectText, parseJson, recordOf, str, strs } from "@lightstart/lib/json.ts";
import { readTextOr, writeAtomic } from "@lightstart/lib/fs.ts";
import { JOURNAL_VERSION, JournalSink, SessionRecordMeta } from "../conversation/journal-types.ts";
import { ProjectRecord, projectOf } from "./projects.ts";
import { Store } from "./store.ts";

/** A part of a file or folder name: every character outside [A-Za-z0-9._-] becomes "_". */
const namePart = (text: string): string => text.replace(/[^A-Za-z0-9._-]/g, "_");

/** A session's folder name: the agent and the id, sanitized as one. */
const sessionPart = (agent: string, id: string): string => namePart(agent + "-" + id);

const metaOf = (value: unknown): SessionRecordMeta | null => {
  const r = recordOf(value);
  if (r === null) return null;
  const m = new SessionRecordMeta();
  m.id = str(r["id"]);
  m.agent = str(r["agent"]);
  m.project = str(r["project"]);
  m.folder = str(r["folder"]);
  m.folders = strs(r["folders"]);
  m.title = str(r["title"]);
  m.state = str(r["state"]);
  m.task = str(r["task"]);
  m.startedMs = num(r["startedMs"], 0);
  m.updatedMs = num(r["updatedMs"], 0);
  m.turns = num(r["turns"], 0);
  m.costUsd = num(r["costUsd"], 0);
  m.tokensIn = num(r["tokensIn"], 0);
  m.tokensOut = num(r["tokensOut"], 0);
  m.cacheRead = num(r["cacheRead"], 0);
  m.cacheWrite = num(r["cacheWrite"], 0);
  m.thinking = num(r["thinking"], 0);
  m.outcome = str(r["outcome"]);
  m.reason = str(r["reason"]);
  m.model = str(r["model"]);
  m.pid = num(r["pid"], 0);
  m.transcript = str(r["transcript"]);
  m.titleBy = str(r["titleBy"]);
  m.effort = str(r["effort"]);
  m.contextWindow = num(r["contextWindow"], 0);
  m.baseCommit = str(r["baseCommit"]);
  m.file = str(r["file"]);
  return m;
};

const projectOfText = (text: string): ProjectRecord | null => {
  const r = recordOf(parseJson(text));
  if (r === null) return null;
  const p = new ProjectRecord();
  p.id = str(r["id"]);
  p.name = str(r["name"]);
  p.rootCommit = str(r["rootCommit"]);
  p.folders = strs(r["folders"]);
  p.createdMs = num(r["createdMs"], 0);
  return p;
};

const hasFolder = (p: ProjectRecord, folder: string): boolean => {
  for (const f of p.folders) if (f === folder) return true;
  return false;
};

/** The records store: sessions/<agent>-<id>/meta.json and events.jsonl, projects/<id>/project.json. */
export class Records extends JournalSink {
  readonly root: string;
  /** Where a write that fails is reported (the file and the error); a failure never throws. */
  onNote: ((text: string) => void) | null = null;

  constructor(root: string) {
    super();
    this.root = root;
  }

  static defaultRoot(): string {
    return join(Store.defaultRoot(), "records");
  }

  private sessionDir(agent: string, id: string): string {
    return join(this.root, "sessions", sessionPart(agent, id));
  }

  private metaPath(agent: string, id: string): string {
    return join(this.sessionDir(agent, id), "meta.json");
  }

  private eventsPath(agent: string, id: string): string {
    return join(this.sessionDir(agent, id), "events.jsonl");
  }

  private projectPath(id: string): string {
    return join(this.root, "projects", namePart(id), "project.json");
  }

  private note(text: string): void {
    if (this.onNote !== null) this.onNote(text);
  }

  /** Append one event line, `{"v":1,"at":at,"kind":kind, ...fields}` (a field named v, at or kind is left out), making the folder when missing. */
  event(agent: string, session: string, kind: string, at: number, fields: unknown): void {
    const keys: string[] = ["v", "at", "kind"];
    const values: string[] = [JSON.stringify(JOURNAL_VERSION), JSON.stringify(at), JSON.stringify(kind)];
    const f = recordOf(fields);
    if (f !== null)
      for (const key of Object.keys(f)) {
        // The line's own keys come first and stay its own.
        if (key === "v" || key === "at" || key === "kind") continue;
        const written = JSON.stringify(f[key]);
        keys.push(key);
        values.push(written === undefined ? "null" : written);
      }
    const line = objectText(keys, values) + "\n";
    const path = this.eventsPath(agent, session);
    try {
      mkdirSync(this.sessionDir(agent, session), { recursive: true });
      appendFileSync(path, line);
    } catch (err) {
      this.note("cannot append " + path + ": " + errorMessage(err, "error"));
    }
  }

  /** Write a session's meta whole. */
  meta(m: SessionRecordMeta): void {
    const path = this.metaPath(m.agent, m.id);
    try {
      writeAtomic(path, JSON.stringify(m.toJson(), null, 2) + "\n");
    } catch (err) {
      this.note("cannot write " + path + ": " + errorMessage(err, "error"));
    }
  }

  /**
   * The project `folder` belongs to, written when its project.json is missing or does not know the
   * folder yet. The written record keeps its createdMs and gains the folder; the answer has every
   * folder known.
   */
  project(folder: string): ProjectRecord {
    const fresh = projectOf(folder);
    const path = this.projectPath(fresh.id);
    let kept: ProjectRecord | null = null;
    if (existsSync(path)) kept = projectOfText(readTextOr(path, ""));
    if (kept === null) {
      try {
        writeAtomic(path, JSON.stringify(fresh.toJson(), null, 2) + "\n");
      } catch (err) {
        this.note("cannot write " + path + ": " + errorMessage(err, "error"));
      }
      return fresh;
    }
    if (hasFolder(kept, fresh.folders[0])) return kept;
    kept.folders.push(fresh.folders[0]);
    try {
      writeAtomic(path, JSON.stringify(kept.toJson(), null, 2) + "\n");
    } catch (err) {
      this.note("cannot write " + path + ": " + errorMessage(err, "error"));
    }
    return kept;
  }

  /** A session's meta, or null when it is not written or does not parse. */
  readMeta(agent: string, id: string): SessionRecordMeta | null {
    return metaOf(parseJson(readTextOr(this.metaPath(agent, id), "")));
  }

  /** Every session's meta, newest updatedMs first; a meta that does not parse is skipped. */
  sessions(): SessionRecordMeta[] {
    const out: SessionRecordMeta[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(join(this.root, "sessions"));
    } catch {
      names = [];
    }
    for (const name of names) {
      const m = metaOf(parseJson(readTextOr(join(this.root, "sessions", name, "meta.json"), "")));
      if (m !== null) out.push(m);
    }
    out.sort((a: SessionRecordMeta, b: SessionRecordMeta): number => {
      if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
      if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      return 0;
    });
    return out;
  }

  /** The sessions whose project is `project`, newest updatedMs first. */
  sessionsOf(project: string): SessionRecordMeta[] {
    const out: SessionRecordMeta[] = [];
    for (const m of this.sessions()) if (m.project === project) out.push(m);
    return out;
  }

  /** The raw event lines at or after `sinceMs`, in order. */
  events(agent: string, id: string, sinceMs: number): string[] {
    const out: string[] = [];
    const text = readTextOr(this.eventsPath(agent, id), "");
    for (const line of text.split("\n")) {
      if (line.length === 0) continue;
      const r = recordOf(parseJson(line));
      if (r === null) continue;
      if (num(r["at"], 0) >= sinceMs) out.push(line);
    }
    return out;
  }
}
