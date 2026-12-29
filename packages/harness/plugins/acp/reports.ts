// What the main agent hears of its background runs: each report goes as a message, one that could not
// be sent waits and goes later, and the last reports stay for TaskStatus to answer.

const RETRY_MS = 5000;
const KEPT = 20;
const REPORT_MAX = 20000;

interface Report {
  id: string;
  session: string;
  text: string;
}

export class Reports {
  private readonly api: harness.Api;
  private waiting: Report[] = [];
  private trying = false;
  private readonly ended = new Map<string, string>();

  constructor(api: harness.Api) {
    this.api = api;
  }

  /** Keep how run `id` ended, for TaskStatus. */
  keep(id: string, text: string): void {
    this.ended.delete(id);
    this.ended.set(id, text.length > REPORT_MAX ? text.slice(0, REPORT_MAX) + "\n[cut]" : text);
    for (const old of this.ended.keys()) {
      if (this.ended.size <= KEPT) break;
      this.ended.delete(old);
    }
  }

  /** How run `id` ended, "" when it is not known. */
  last(id: string): string {
    return this.ended.get(id) ?? "";
  }

  /** Send the main agent `text` about run `id` of `session`; one refused is kept and tried again. */
  send(id: string, session: string, text: string): void {
    const why = this.attempt({ id, session, text });
    if (why.length === 0) return;
    this.api.note("background subagent " + id + ": its message waits: " + why);
    this.api.tell("a subagent's report waits for the agent: " + why);
    this.waiting.push({ id, session, text });
    this.later();
  }

  /** "" once it went, or once its session was left; else why not. */
  private attempt(r: Report): string {
    // A run started before the session had an id belongs to the one that got it.
    if (r.session.length > 0 && this.api.agent.sessionId() !== r.session) {
      this.api.note("background subagent " + r.id + ": its message is dropped, its session was left");
      return "";
    }
    if (!this.api.agent.started()) return "the agent is not running";
    try {
      return this.api.agent.send(r.text, { from: "task" }).error;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  private later(): void {
    if (this.trying) return;
    this.trying = true;
    this.api.after(RETRY_MS, () => {
      this.trying = false;
      const tried = this.waiting;
      this.waiting = [];
      for (const r of tried) {
        // In order: one that fails holds those after it.
        if (this.waiting.length > 0 || this.attempt(r).length > 0) this.waiting.push(r);
        else this.api.note("background subagent " + r.id + ": its message went");
      }
      if (this.waiting.length > 0) this.later();
    });
  }
}
