// A lightcode's side of the hub (ASSISTANT.md, The hub): the state file says where it listens and
// with which token; a typed call goes to its API; `ensure` starts it detached when none answers (the
// peers client's recipe: setsid where there is one, a subshell elsewhere, every stream closed), a
// bounded number of times, and only when given the program to start. A call to a hub that is not
// there answers null (or a SendAnswer with why), never throws.
import { spawnCapped, SpawnOptions } from "@lightstart/lib/process.ts";
import { listOf, num, parseJson, recordOf } from "@lightstart/lib/json.ts";
import { TaskRecord } from "../conversation/journal-types.ts";
import { hubAnswers, readHubState } from "./daemon.ts";
import { HubPaths, HubState, LiveLightcode, SendAnswer, SendRequest, TaskChange } from "./protocol.ts";
import { taskOf } from "./tasks.ts";

export class HubAnswer {
  readonly status: number;
  readonly text: string;

  constructor(status: number, text: string) {
    this.status = status;
    this.text = text;
  }

  get ok(): boolean {
    return this.status === 200;
  }
}

/** What `GET /api/state` answers: this hub and the lightcodes it knows. */
export class HubStatus {
  pid = 0;
  startedMs = 0;
  lightcodes: LiveLightcode[] = [];

  static of(value: unknown): HubStatus {
    const r = recordOf(value);
    const s = new HubStatus();
    if (r === null) return s;
    s.pid = num(r["pid"], 0);
    s.startedMs = num(r["startedMs"], 0);
    for (const v of listOf(r["lightcodes"])) {
      const l = LiveLightcode.of(v);
      if (l !== null) s.lightcodes.push(l);
    }
    return s;
  }
}

const q = (s: string): string => "'" + s.replace(/'/g, "'\\''") + "'";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

/** How long a started hub gets to answer, and how long before another start is tried. */
export const HUB_LAUNCH_POLL_MS = 5000;
export const HUB_LAUNCH_WAIT_MS = 30000;
/** How many times one client starts a hub in its life. */
export const HUB_LAUNCHES_MAX = 3;

export class HubClient {
  readonly paths: HubPaths;
  current: HubState | null = null;
  /** How many hubs this client started, and when the last one was. */
  launches = 0;
  launchedMs = 0;
  /** How long `ensure` waits for a started hub (tests shorten it). */
  pollMs = HUB_LAUNCH_POLL_MS;
  /** Hears a line for the log. */
  onLog: ((line: string) => void) | null = null;

  constructor(storeRoot: string) {
    this.paths = new HubPaths(storeRoot);
  }

  private note(line: string): void {
    const fn = this.onLog;
    if (fn !== null) fn(line);
  }

  /** Read the state file and ask the hub it names; false when none answers. */
  async probe(): Promise<boolean> {
    const s = readHubState(this.paths);
    this.current = s;
    return s !== null && (await hubAnswers(s));
  }

  /** The shell line that starts the hub detached from this process. */
  static launchLine(executable: string, extra: string[]): string {
    const run = [executable, "--hub", ...extra].map(q).join(" ") + " </dev/null >/dev/null 2>&1";
    return "if command -v setsid >/dev/null 2>&1; then setsid -f " + run + "; else (" + run + " &); fi";
  }

  /**
   * A hub answering: the one running, or one started now (`executable --hub`) and waited for. With
   * no `executable` nothing is started. A start is tried at most HUB_LAUNCHES_MAX times in this
   * client's life and never twice within HUB_LAUNCH_WAIT_MS.
   */
  async ensure(executable: string, extra: string[] = []): Promise<boolean> {
    if (await this.probe()) return true;
    if (executable.length === 0) return false;
    const now = Date.now();
    if (this.launches >= HUB_LAUNCHES_MAX) {
      this.note("hub: it was started " + String(this.launches) + " times and never answered; not trying again");
      return false;
    }
    if (now - this.launchedMs < HUB_LAUNCH_WAIT_MS) return false;
    this.launches++;
    this.launchedMs = now;
    const o = new SpawnOptions();
    o.timeoutMs = 5000;
    const run = await spawnCapped("sh", ["-c", HubClient.launchLine(executable, extra)], o);
    if (!run.ok) {
      this.note("hub: could not start it: " + (run.error.length > 0 ? run.error : run.err));
      return false;
    }
    const steps = Math.max(1, Math.round(this.pollMs / 200));
    for (let i = 0; i < steps; i++) {
      await wait(200);
      if (await this.probe()) return true;
    }
    this.note("hub: the one started from " + executable + " did not answer within " + String(this.pollMs) + " ms");
    return false;
  }

  /** `method` `path` on the API, with `body` as JSON when given. */
  async request(method: string, path: string, body: unknown | null): Promise<HubAnswer> {
    const s = this.current;
    if (s === null) return new HubAnswer(0, "no hub");
    try {
      const res = await fetch("http://127.0.0.1:" + String(s.port) + path, {
        method,
        headers: { authorization: "Bearer " + s.token, "content-type": "application/json" },
        body: body === null ? undefined : JSON.stringify(body),
      });
      return new HubAnswer(res.status, await res.text());
    } catch (err) {
      return new HubAnswer(0, err instanceof Error ? err.message : "no answer");
    }
  }

  private async call(method: string, path: string, body: unknown | null): Promise<HubAnswer> {
    if (!(await this.probe())) return new HubAnswer(0, "no hub");
    return this.request(method, path, body);
  }

  /** The hub and its live lightcodes; an empty status when none answers. */
  async state(): Promise<HubStatus> {
    const a = await this.call("GET", "/api/state", null);
    return a.ok ? HubStatus.of(parseJson(a.text)) : new HubStatus();
  }

  /** Add or replace this lightcode's entry; false when it was not registered. */
  async register(l: LiveLightcode): Promise<boolean> {
    const a = await this.call("POST", "/api/register", l.toJson());
    return a.ok;
  }

  /** Remove a lightcode's entry; false when it was not. */
  async unregister(pid: number): Promise<boolean> {
    const v: unknown = { pid };
    const a = await this.call("POST", "/api/unregister", v);
    return a.ok;
  }

  /** Post a message through the hub; its answer, or one with why it was not delivered. */
  async send(req: SendRequest): Promise<SendAnswer> {
    const a = await this.call("POST", "/api/send", req.toJson());
    if (!a.ok) {
      const answer = new SendAnswer();
      answer.why = a.status === 0 ? a.text : "status " + String(a.status);
      return answer;
    }
    return SendAnswer.of(parseJson(a.text));
  }

  /** The project's tasks, latest revision of each, oldest first; empty when none answers. */
  async tasks(project: string): Promise<TaskRecord[]> {
    const a = await this.call("GET", "/api/tasks?project=" + encodeURIComponent(project), null);
    const out: TaskRecord[] = [];
    if (!a.ok) return out;
    const r = recordOf(parseJson(a.text));
    if (r === null) return out;
    for (const v of listOf(r["tasks"])) {
      const t = taskOf(v);
      if (t !== null) out.push(t);
    }
    return out;
  }

  /** A new task; null when the hub refused it. */
  async addTask(change: TaskChange): Promise<TaskRecord | null> {
    return this.taskCall("/api/tasks/add", change);
  }

  /** A task's next revision; null when the hub refused it. */
  async updateTask(change: TaskChange): Promise<TaskRecord | null> {
    return this.taskCall("/api/tasks/update", change);
  }

  private async taskCall(path: string, change: TaskChange): Promise<TaskRecord | null> {
    const a = await this.call("POST", path, change.toJson());
    if (!a.ok) return null;
    return taskOf(parseJson(a.text));
  }

  /** Ask the hub to stop; false when none answered or it could not. */
  async stop(): Promise<boolean> {
    const a = await this.call("POST", "/api/stop", {});
    return a.ok;
  }
}
