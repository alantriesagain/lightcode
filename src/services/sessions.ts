// The folder's session records (the conversation's SessionStore), answered from the records store
// (src/services/records.ts) when there is one: one meta per session, the journal's fields and the
// session store's merged into it. With no records root (a test, --ephemeral) they are this run's
// memory. The session rows a view follows are refreshed from the metas as they land. The skill runs
// of the folder's sessions stay the folder's model (`.lightcode/skills.jsonl`), summed per skill.
import { LiveRows, modelQuery } from "@lightstart/light/model/binder";
import { effect } from "@lightstart/light/signals";
import { realPath } from "@lightstart/lib/fs.ts";
import { Limits, SessionMeta, SessionStore } from "../conversation/session-store.ts";
import { IDLE, SessionRecordMeta } from "../conversation/journal-types.ts";
import { SessionsRow, SkillsRow } from "../../.light/models.ts";
import { skills } from "../models/skills.ts";
import { Records } from "./records.ts";
import { Store } from "./store.ts";

/** A skill's runs across the folder's sessions. */
export class SkillUsage {
  readonly name: string;
  runs = 0;
  typed = 0;
  failed = 0;
  lastMs = 0;

  constructor(name: string) {
    this.name = name;
  }
}

/** A signal the records write their rows into (the session controller's). */
export interface RowSignal<T> {
  value: readonly T[];
}

const sessionOf = (m: SessionRecordMeta): SessionMeta => {
  const s = new SessionMeta();
  s.id = m.id;
  s.folder = m.folder;
  s.title = m.title;
  s.titleBy = m.titleBy;
  s.createdMs = m.startedMs;
  s.updatedMs = m.updatedMs;
  s.costUsd = m.costUsd;
  s.thinkingTokens = m.thinking;
  s.model = m.model;
  s.effort = m.effort;
  s.contextWindow = m.contextWindow;
  s.baseCommit = m.baseCommit;
  s.file = m.file;
  s.agent = m.agent;
  return s;
};

const rowOf = (m: SessionMeta): SessionsRow => new SessionsRow(m.id, m.title, m.titleBy, m.createdMs, m.updatedMs, m.costUsd, m.thinkingTokens, m.model, m.effort, m.contextWindow, m.baseCommit, m.file, m.agent);

export class SessionRecords extends SessionStore {
  readonly store: Store;
  /** The records store (null: this run's memory only). */
  readonly records: Records | null;
  /** The folder whose records these are ("" before one opens). */
  folder = "";
  onNote: ((text: string) => void) | null = null;
  private skillRows: LiveRows<SkillsRow> | null = null;
  private readonly skillPending = new Map<string, SkillsRow>();
  private following: (() => void) | null = null;
  /** Records written and not yet landed in the store's last meta (answered from here meanwhile). */
  private readonly pending = new Map<string, SessionMeta>();
  /** With no records store: this run's session records. */
  private readonly memory = new Map<string, SessionMeta>();
  private chain: Promise<void> = Promise.resolve();
  private readonly rowSink: RowSignal<SessionsRow>;
  private readonly skillRowSink: RowSignal<SkillsRow>;

  constructor(store: Store, records: Records | null, sessions: RowSignal<SessionsRow>, skills: RowSignal<SkillsRow>) {
    super();
    this.store = store;
    this.records = records;
    this.rowSink = sessions;
    this.skillRowSink = skills;
  }

  /** The records of `folder`: this run's, or the records store's (its project and old files imported before). */
  async open(folder: string): Promise<void> {
    await this.close();
    this.folder = folder;
    const kept = new LiveRows(SkillsRow.of, "skills");
    kept.use(modelQuery<Record<string, unknown>>(skills, {}));
    this.skillRows = kept;
    const keptRun = effect(() => {
      this.skillRowSink.value = kept.value;
    });
    const records = this.records;
    if (records !== null) records.onChange = () => this.refreshRows();
    this.following = () => {
      keptRun.dispose();
      if (records !== null) records.onChange = null;
    };
    await kept.loaded();
    this.refreshRows();
  }

  /** Keep run `r` of a skill (written over when its id is kept already). */
  saveSkillRun(r: SkillsRow): void {
    const row: Record<string, unknown> = { id: r.id, session: r.session, agent: r.agent, skill: r.skill, typed: r.typed, state: r.state, startedMs: r.startedMs, endedMs: r.endedMs, calls: r.calls };
    const id = r.id;
    this.skillPending.set(id, r);
    this.chain = this.chain
      .then(async () => {
        if ((await skills.get(id)) === null) await skills.add(row);
        else await skills.edit(id, row);
      })
      .then(
        () => {
          if (this.skillPending.get(id) === r) this.skillPending.delete(id);
        },
        (err: unknown) => {
          if (this.skillPending.get(id) === r) this.skillPending.delete(id);
          const fn = this.onNote;
          if (fn !== null) fn("skill run " + id + ": " + (err instanceof Error ? err.message : String(err)));
        },
      );
  }

  /** Each skill's runs kept in the folder, summed: how many, how many typed and failed, the last. */
  skillUsage(): SkillUsage[] {
    const byId = new Map<string, SkillsRow>();
    const rows = this.skillRows;
    if (rows !== null) for (const r of rows.peek()) byId.set(r.id, r);
    for (const [id, r] of this.skillPending) byId.set(id, r);
    const out = new Map<string, SkillUsage>();
    for (const r of byId.values()) {
      let u = out.get(r.skill);
      if (u === undefined) {
        u = new SkillUsage(r.skill);
        out.set(r.skill, u);
      }
      u.runs++;
      if (r.typed) u.typed++;
      if (r.state === "failed") u.failed++;
      if (r.startedMs > u.lastMs) u.lastMs = r.startedMs;
    }
    return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** The records as a whole, newest first. */
  all(): SessionMeta[] {
    const out: SessionMeta[] = [];
    const records = this.records;
    if (records !== null) {
      for (const m of records.sessionsOfFolder(this.folder)) out.push(sessionOf(m));
      return out;
    }
    for (const m of this.memory.values()) if (m.folder === this.folder) out.push(m);
    out.sort((a, b) => b.updatedMs - a.updatedMs);
    return out;
  }

  override session(id: string, folder: string): SessionMeta | null {
    if (id.length === 0) return null;
    const waiting = this.pending.get(id);
    if (waiting !== undefined) return waiting;
    const records = this.records;
    if (records !== null) {
      const m = records.findSession(id, folder);
      return m !== null ? sessionOf(m) : null;
    }
    const m = this.memory.get(id);
    return m !== undefined && (m.folder === folder || folder.length === 0) ? m : null;
  }

  override sessionOrNew(id: string, folder: string): SessionMeta {
    const found = this.session(id, folder);
    if (found !== null) return found;
    const m = new SessionMeta();
    m.id = id;
    m.folder = folder;
    m.createdMs = Date.now();
    this.pending.set(id, m);
    return m;
  }

  override saveSession(m: SessionMeta): void {
    m.updatedMs = Date.now();
    m.createdMs = m.createdMs > 0 ? m.createdMs : m.updatedMs;
    const id = m.id;
    const records = this.records;
    if (records !== null) {
      const project = records.project(m.folder);
      const real = realPath(m.folder);
      const sm = new SessionRecordMeta();
      sm.id = id;
      sm.agent = m.agent.length > 0 ? m.agent : "claude";
      sm.project = project.id;
      sm.folder = real;
      sm.folders.push(real);
      sm.title = m.title;
      sm.titleBy = m.titleBy;
      sm.model = m.model;
      sm.effort = m.effort;
      sm.contextWindow = m.contextWindow;
      sm.baseCommit = m.baseCommit;
      sm.file = m.file;
      sm.startedMs = m.createdMs;
      sm.updatedMs = m.updatedMs;
      sm.state = IDLE;
      records.writeStore(sm);
    } else {
      this.memory.set(id, m);
    }
    this.pending.delete(id);
    this.refreshRows();
  }

  override limits(agent: string): Limits {
    return this.store.limits(agent);
  }

  /** Every save landed (the store writes metafiles whole as they are asked). */
  settled(): Promise<void> {
    return Promise.resolve();
  }

  async close(): Promise<void> {
    await this.chain;
    const following = this.following;
    if (following !== null) following();
    this.following = null;
    const kept = this.skillRows;
    if (kept !== null) kept.dispose();
    this.skillRows = null;
    this.skillPending.clear();
    this.pending.clear();
    this.memory.clear();
    const none: SessionsRow[] = [];
    this.rowSink.value = none;
    const noSkills: SkillsRow[] = [];
    this.skillRowSink.value = noSkills;
  }

  private refreshRows(): void {
    const out: SessionsRow[] = [];
    const records = this.records;
    if (records !== null) {
      for (const m of records.sessionsOfFolder(this.folder)) out.push(rowOf(sessionOf(m)));
    } else {
      for (const m of this.memory.values()) if (m.folder === this.folder) out.push(rowOf(m));
      out.sort((a, b) => b.updatedMs - a.updatedMs);
    }
    this.rowSink.value = out;
  }
}
