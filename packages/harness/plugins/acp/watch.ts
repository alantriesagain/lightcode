// How a Task run is watched: by when its agent last said anything, not by its length alone. A run
// quiet past the limit is stuck and stops; one still heard from works on past `timeoutMs`, the main
// agent told each time that much has passed, up to LONGEST times it. The clock stops while the run
// waits for the user's permission and while the computer sleeps.

/** How many times `timeoutMs` a run still heard from may take. */
export const LONGEST = 4;
/** The time a command gets past the timeout it asked for, before its silence counts. */
const COMMAND_GRACE_MS = 60000;

export type Verdict = "fine" | "quiet" | "stuck" | "long" | "over";

/** How often a run with this limit is looked at. */
export const watchEvery = (quietMs: number): number => Math.max(100, Math.min(30000, Math.floor(quietMs / 4)));

export class RunWatch {
  private readonly quietMs: number;
  private readonly timeoutMs: number;
  private startedAt: number;
  private heardAt: number;
  private lookedAt: number;
  private warned = false;
  private rounds = 0;

  constructor(quietMs: number, timeoutMs: number, now: number) {
    this.quietMs = quietMs;
    this.timeoutMs = timeoutMs;
    this.startedAt = now;
    this.heardAt = now;
    this.lookedAt = now;
  }

  /** The agent said something; whether that ends a silence `look` told of. */
  heard(now: number): boolean {
    const told = this.warned;
    this.heardAt = now;
    this.warned = false;
    return told;
  }

  /** How long it has run and been quiet, in ms, without the time that does not count. */
  ran(now: number): number {
    return Math.max(0, now - this.startedAt);
  }
  quiet(now: number): number {
    return Math.max(0, now - this.heardAt);
  }

  /**
   * How the run stands: `waiting` for the user's permission, `commandMs` the timeout the command it
   * runs asked for (0 for none). "quiet" comes once per silence, at half the limit; "long" each time
   * `timeoutMs` more has passed.
   */
  look(now: number, waiting: boolean, commandMs: number): Verdict {
    const since = now - this.lookedAt;
    const every = watchEvery(this.quietMs);
    // Looked at late by far: the computer slept, and nothing could be said meanwhile.
    const lost = waiting ? since : since > every * 3 + 5000 ? since - every : 0;
    this.lookedAt = now;
    if (lost > 0) {
      this.startedAt = Math.min(now, this.startedAt + lost);
      this.heardAt = Math.min(now, this.heardAt + lost);
    }
    if (waiting) return "fine";
    const limit = Math.max(this.quietMs, commandMs > 0 ? commandMs + COMMAND_GRACE_MS : 0);
    if (this.quiet(now) >= limit) return "stuck";
    const rounds = Math.floor(this.ran(now) / this.timeoutMs);
    if (rounds >= LONGEST) return "over";
    if (rounds > this.rounds) {
      this.rounds = rounds;
      return "long";
    }
    if (!this.warned && this.quiet(now) >= limit / 2) {
      this.warned = true;
      return "quiet";
    }
    return "fine";
  }
}

/** `ms` as the messages say it: "45 s", "12 min", "1 h 5 min". */
export const spell = (ms: number): string => {
  const s = Math.round(ms / 1000);
  if (s < 90) return String(s) + " s";
  const m = Math.round(s / 60);
  return m < 60 ? String(m) + " min" : String(Math.floor(m / 60)) + " h" + (m % 60 > 0 ? " " + String(m % 60) + " min" : "");
};
