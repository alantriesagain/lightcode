// Each lightcode's control endpoint (ASSISTANT.md, The hub): a loopback HTTP server on a port the
// system picks, behind a token of its own, as the app's MCP server is (src/agent/mcp.ts). It answers
// this lightcode as a LiveLightcode (GET /control/state) and takes a message from another session
// or the assistant (POST /control/send), which reaches the conversation as a turn of its own, or
// waits in the agent's queue while one runs. It registers with the hub when one runs, again when
// what it reports changes, and leaves on quit. Every hub failure is quiet: a line in the log at most.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { log, trail } from "@lightstart/lib/log.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Conversation } from "../conversation/conversation.ts";
import { AccessAnswer, fromHeader, HubPaths, HubState, LiveLightcode, SendAnswer, SendRequest } from "./protocol.ts";

const MAX_BODY = 1048576;
/** How often a lightcode looks for the hub and reports what changed, and how often it reports anyway. */
const REGISTER_MS = 1000;
const REPORT_MS = 60000;

/** Whether the process a state file names is alive. */
const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Plain text, as the MCP server answers. */
const plain = (res: ServerResponse, status: number, text: string): void => {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(text);
};

/** A JSON body. */
const json = (res: ServerResponse, text: string): void => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(text);
};

/** The hub's state file under `root`, or null when there is none or it cannot be read. */
export const readHubState = (root: string): HubState | null => {
  if (root.length === 0) return null;
  const paths = new HubPaths(root);
  if (!existsSync(paths.state)) return null;
  try {
    return HubState.parse(readFileSync(paths.state, "utf8"));
  } catch {
    return null;
  }
};

/** Whether the hub a state file names is there: its process lives and its API answers with the file's token. */
export const hubAnswers = async (state: HubState): Promise<boolean> => {
  if (!processAlive(state.pid)) return false;
  try {
    const res = await fetch("http://127.0.0.1:" + String(state.port) + "/api/state", { headers: { authorization: "Bearer " + state.token } });
    return res.ok;
  } catch {
    return false;
  }
};

/** Tell the hub about this lightcode; false when it could not be told. */
export const registerLightcode = async (state: HubState, live: LiveLightcode): Promise<boolean> => {
  try {
    const res = await fetch("http://127.0.0.1:" + String(state.port) + "/api/register", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + state.token },
      body: JSON.stringify(live.toJson()),
    });
    return res.ok;
  } catch {
    return false;
  }
};

/** Tell the hub that pid `pid` is gone; false when it could not be told. */
export const unregisterLightcode = async (state: HubState, pid: number): Promise<boolean> => {
  try {
    const res = await fetch("http://127.0.0.1:" + String(state.port) + "/api/unregister", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + state.token },
      body: JSON.stringify({ pid: pid }),
    });
    return res.ok;
  } catch {
    return false;
  }
};

/** This lightcode's control endpoint: what it is as a registered lightcode, and the messages it takes. */
export class ControlServer {
  /** The token every call carries (`Authorization: Bearer <token>`). */
  readonly token = randomBytes(24).toString("hex");
  /** The port it listens on (0 until it does). */
  port = 0;
  private server: Server | null = null;
  private listening: Promise<string> | null = null;
  private readonly conversation: Conversation;
  /** The part of the live lightcode the session knows: folder, project, agent, session, state and title. */
  private readonly stateOf: () => LiveLightcode;

  constructor(conversation: Conversation, stateOf: () => LiveLightcode) {
    this.conversation = conversation;
    this.stateOf = stateOf;
  }

  /** This lightcode now: what the session reports with the endpoint's own pid, port and token. */
  live(): LiveLightcode {
    const base = this.stateOf();
    const l = new LiveLightcode();
    l.pid = process.pid;
    l.port = this.port;
    l.token = this.token;
    l.folder = base.folder;
    l.project = base.project;
    l.agent = base.agent;
    l.session = base.session;
    l.state = base.state;
    l.title = base.title;
    l.registeredMs = Date.now();
    return l;
  }

  /** Listen, once: answers the URL ("" when it cannot). It does not keep the program running. */
  start(): Promise<string> {
    const started = this.listening;
    if (started !== null) return started;
    const p = new Promise<string>((resolve) => {
      const server = createServer((req: IncomingMessage, res: ServerResponse) => this.request(req, res));
      server.on("error", (_e: Error) => resolve(""));
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = address !== null && typeof address === "object" ? address.port : 0;
        this.port = port;
        resolve(port > 0 ? "http://127.0.0.1:" + String(port) : "");
      });
      server.unref();
      this.server = server;
    });
    this.listening = p;
    return p;
  }

  close(): void {
    const server = this.server;
    if (server !== null) server.close();
    this.server = null;
  }

  private request(req: IncomingMessage, res: ServerResponse): void {
    const auth = req.headers["authorization"];
    if (typeof auth !== "string" || !auth.startsWith("Bearer ") || auth.slice(7) !== this.token) return plain(res, 401, "unauthorized");
    const url = req.url ?? "";
    if (url === "/control/state") {
      if (req.method !== "GET") return plain(res, 405, "only GET");
      return json(res, JSON.stringify(this.live().toJson()));
    }
    if (url !== "/control/send" && url !== "/control/access") return plain(res, 404, "not found");
    if (req.method !== "POST") return plain(res, 405, "only POST");
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_BODY) return plain(res, 413, "too large");
      const text = Buffer.concat(chunks).toString("utf8");
      if (url === "/control/access") this.access(text, res);
      else this.message(text, res);
    });
  }

  /** Answer the open access request `text` names: the assistant alone, and only an access request. */
  private access(text: string, res: ServerResponse): void {
    let value: unknown = null;
    try {
      value = JSON.parse(text) as unknown;
    } catch {
      value = null;
    }
    const answer = AccessAnswer.of(value);
    const at = trail.within("hub", "control access");
    let why: string;
    try {
      why = answer.from.trim() === "assistant" ? this.conversation.answerAccess(answer.path, answer.grant, answer.reason, "assistant") : "only the assistant may answer access";
    } finally {
      trail.leave(at);
    }
    const out: unknown = { ok: why.length === 0, why: why };
    json(res, JSON.stringify(out));
  }

  private message(text: string, res: ServerResponse): void {
    let value: unknown = null;
    try {
      value = JSON.parse(text) as unknown;
    } catch {
      value = null;
    }
    const request = SendRequest.of(value);
    const at = trail.within("hub", "control send");
    let answer: SendAnswer;
    try {
      answer = this.send(request);
    } finally {
      trail.leave(at);
    }
    json(res, JSON.stringify(answer.toJson()));
  }

  /** Take `request` into the conversation: now when idle, queued behind a running turn, or refused. */
  private send(request: SendRequest): SendAnswer {
    const answer = new SendAnswer();
    const from = request.from.trim();
    const text = request.text;
    if (text.trim().length === 0) {
      answer.why = "empty text";
      return answer;
    }
    if (from.length === 0) {
      answer.why = "from is empty";
      return answer;
    }
    if (from === "user") {
      answer.why = "only another sender may use this endpoint";
      return answer;
    }
    const conversation = this.conversation;
    if (conversation.agent.id().length === 0) {
      answer.why = "no agent to take it";
      return answer;
    }
    const queued = conversation.running;
    const error = conversation.send(fromHeader(from) + "\n\n" + text, [], from);
    if (error.length > 0) {
      answer.why = error;
      return answer;
    }
    answer.delivered = !queued;
    answer.queued = queued;
    return answer;
  }
}

/** What identifies a lightcode to the hub, to tell whether what it reports moved. */
const liveKey = (live: LiveLightcode): string => [live.folder, live.project, live.agent, live.session, live.state, live.title].join("\u0000");

/**
 * Registers this lightcode with the hub found under `root`, again when what it reports changes (at
 * most once a second, so on the next look) and every minute (a hub started later finds it), and
 * takes it back out on quit. Without a root (a test, a selftest, --ephemeral) it does nothing.
 */
export class HubRegistrar {
  private readonly liveOf: () => LiveLightcode;
  private readonly root: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private stopped = false;
  private lastKey = "";
  private lastAt = 0;
  private lastHub: HubState | null = null;

  constructor(liveOf: () => LiveLightcode, root: string) {
    this.liveOf = liveOf;
    this.root = root;
  }

  start(): void {
    if (this.root.length === 0) return;
    const tick = (): void => {
      void this.tick().catch((err: unknown) => {
        this.busy = false;
        log("hub: registration failed: " + (err instanceof Error ? err.message : String(err)));
      });
    };
    tick();
    const timer = setInterval(tick, REGISTER_MS);
    timer.unref();
    this.timer = timer;
  }

  /**
   * One look, each second: the state file read (cheap), and the network used only when the hub is
   * new, what this lightcode reports moved, or a minute passed. The look is on the trail; the calls
   * it starts run after it, off the trail, their failures logged.
   */
  private async tick(): Promise<void> {
    if (this.busy || this.stopped || this.root.length === 0) return;
    const trailAt = trail.within("hub", "registration");
    const hub = readHubState(this.root);
    const live = hub !== null ? this.liveOf() : null;
    trail.leave(trailAt);
    if (hub === null || live === null) {
      this.lastHub = null;
      return;
    }
    const known = this.lastHub;
    const sameHub = known !== null && known.pid === hub.pid && known.token === hub.token && known.port === hub.port;
    const key = liveKey(live);
    const now = Date.now();
    if (sameHub && key === this.lastKey && now - this.lastAt < REPORT_MS) return;
    this.busy = true;
    try {
      if (!sameHub && !(await hubAnswers(hub))) return;
      if (this.stopped) return;
      if (!(await registerLightcode(hub, live))) {
        log("hub: could not register with the hub at 127.0.0.1:" + String(hub.port));
        this.lastHub = null;
        return;
      }
      this.lastKey = key;
      this.lastAt = now;
      this.lastHub = hub;
    } finally {
      this.busy = false;
    }
  }

  /** Stop looking, and take this lightcode out of the hub it last registered with. */
  stop(): Promise<void> {
    this.stopped = true;
    const timer = this.timer;
    if (timer !== null) {
      clearInterval(timer);
      this.timer = null;
    }
    const hub = this.lastHub;
    if (hub === null) return Promise.resolve();
    this.lastHub = null;
    return unregisterLightcode(hub, process.pid).then(
      () => {},
      (err: unknown) => {
        log("hub: could not unregister: " + (err instanceof Error ? err.message : String(err)));
      },
    );
  }
}
