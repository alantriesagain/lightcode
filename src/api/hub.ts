// The plugin API's `hub` calls, answered for the runtime (runtime.ts dispatches by namespace):
// the hub the real app starts (src/hub/client.ts, src/hub/daemon.ts): the lightcodes running now,
// a message into one, and the tasks it keeps. A test, a selftest and --ephemeral name no hub root,
// so every call answers empty without contacting anything. The sender is this session's key
// (`<agent>-<id>` from the journal's meta), or "assistant" when this lightcode is the assistant:
// a plugin cannot name another.
import { PreludePart } from "@lightstart/plugins/prelude.ts";
import type { JsRuntime } from "../runtime/runtime.ts";
import { HostAnswer } from "@lightstart/plugins/engine.ts";
import type { TaskRecord } from "../conversation/journal-types.ts";
import run from "../controllers/run.ts";
import { HubClient } from "../hub/client.ts";
import type { HubStatus } from "../hub/client.ts";
import { LiveLightcode, SendAnswer, SendRequest, TaskChange } from "../hub/protocol.ts";
import { str, json, listText, objectText } from "./values.ts";

const clients = new Map<string, HubClient>();

/** The hub client over `root`, one per root this process talks to; null when there is no hub root. */
const clientOf = (root: string): HubClient | null => {
  if (root.length === 0) return null;
  let c = clients.get(root);
  if (c === undefined) {
    c = new HubClient(root);
    clients.set(root, c);
  }
  return c;
};

/** Who a message or a task change comes from: the assistant, or this session's key. */
const senderOf = (rt: JsRuntime): string => (run.current.assistant ? "assistant" : rt.host.session.live().key());

const liveText = (l: LiveLightcode): string =>
  objectText(["pid", "folder", "project", "agent", "session", "key", "state", "title"], [String(l.pid), json(l.folder), json(l.project), json(l.agent), json(l.session), json(l.key()), json(l.state), json(l.title)]);

const taskText = (t: TaskRecord): string =>
  objectText(
    ["id", "rev", "project", "title", "state", "sessions", "by", "note", "createdMs", "updatedMs"],
    [json(t.id), String(t.rev), json(t.project), json(t.title), json(t.state), json(t.sessions), json(t.by), json(t.note), String(t.createdMs), String(t.updatedMs)],
  );

const sendText = (s: SendAnswer): string => objectText(["delivered", "queued", "why"], [String(s.delivered), String(s.queued), json(s.why)]);

/** Plugin call `name` with its arguments `a`, answered; null for a call of another namespace. */
export const answerHub = (rt: JsRuntime, name: string, a: unknown[]): HostAnswer | null => {
  const root = run.current.hubRoot;
  const client = clientOf(root);
  switch (name) {
    case "hub.ensure": {
      const owner = str(a[0]);
      const fn = Number(a[2]);
      if (client === null) return rt.settled(owner, fn, Promise.resolve(json(false)));
      const executable = run.current.real && a[1] === true ? process.execPath : "";
      return rt.settled(owner, fn, client.ensure(executable).then((ok: boolean) => json(ok)));
    }
    case "hub.live": {
      const owner = str(a[0]);
      const fn = Number(a[1]);
      if (client === null) return rt.settled(owner, fn, Promise.resolve("[]"));
      return rt.settled(
        owner,
        fn,
        client.state().then((s: HubStatus) => {
          const out: string[] = [];
          for (const l of s.lightcodes) out.push(liveText(l));
          return listText(out);
        }),
      );
    }
    case "hub.send": {
      const owner = str(a[0]);
      const fn = Number(a[3]);
      const target = str(a[1]);
      const text = str(a[2]);
      if (client === null) return rt.settled(owner, fn, Promise.resolve(objectText(["delivered", "queued", "why"], ["false", "false", json("no hub")])));
      const req = new SendRequest();
      req.target = target;
      req.text = text;
      req.from = senderOf(rt);
      return rt.settled(
        owner,
        fn,
        client.send(req).then((s: SendAnswer) => sendText(s)),
      );
    }
    case "hub.addTask": {
      const owner = str(a[0]);
      const fn = Number(a[2]);
      if (client === null) return rt.settled(owner, fn, Promise.resolve("null"));
      const change = TaskChange.of(a[1]);
      change.by = senderOf(rt);
      return rt.settled(
        owner,
        fn,
        client.addTask(change).then((t: TaskRecord | null) => (t !== null ? taskText(t) : "null")),
      );
    }
    case "hub.updateTask": {
      const owner = str(a[0]);
      const fn = Number(a[2]);
      if (client === null) return rt.settled(owner, fn, Promise.resolve("null"));
      const change = TaskChange.of(a[1]);
      change.by = senderOf(rt);
      return rt.settled(
        owner,
        fn,
        client.updateTask(change).then((t: TaskRecord | null) => (t !== null ? taskText(t) : "null")),
      );
    }
    default:
      return null;
  }
};

/** The `hub` namespace of the plugin API, its JS side: the calls these answers take. */
export const NAMESPACE_HUB = new PreludePart("hub", `        ensure: (start) => later("hub.ensure", id, start === true),
        live: () => later("hub.live", id),
        send: (target, text) => later("hub.send", id, String(target), String(text)),
        addTask: (task) => later("hub.addTask", id, task),
        updateTask: (task) => later("hub.updateTask", id, task),
`);
