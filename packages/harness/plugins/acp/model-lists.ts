// The models each agent has, for the pickers of a Task target: a target's agent runs only while a
// subagent does, so what it offers is asked with the entry's "models" command (opencode's
// `models --verbose`: ids with their name and variants, the efforts) and read from the config
// options of the sessions its subagents open. The last answer is kept in the plugin's state, so a
// picker opens with it at once, and asked again when a picker opens and it is an hour old.

import { obj, str, list, parse } from "./json.ts";
import { resolved } from "./agents.ts";
import type { Entry } from "./agents.ts";
import { optionsOf } from "./settings.ts";
import { keepState } from "./sessions.ts";
import { throughFile } from "./shell.ts";

const FRESH_MS = 3600000;
const ANSWER_MS = 20000;

/** A model as its agent says it: its id, its name ("" for none), the efforts it takes (null when it does not say). */
export interface Listed {
  value: string;
  name: string;
  efforts: string[] | null;
}

/** What a models command printed: an id a line, a JSON object after it telling more of it. */
export const printedModels = (text: string): Listed[] => {
  const out: Listed[] = [];
  let about: string[] | null = null;
  for (const line of text.split("\n")) {
    if (about !== null) {
      about.push(line);
      if (line !== "}") continue;
      const m = obj(parse(about.join("\n")));
      about = null;
      const last = out[out.length - 1];
      if (m === null || last === undefined) continue;
      last.name = str(m.name);
      const variants = obj(m.variants);
      if (variants !== null) last.efforts = Object.keys(variants);
    } else if (line === "{") about = [line];
    else if (/^\S+$/.test(line)) out.push({ value: line, name: "", efforts: null });
  }
  return out;
};

/** What the state keeps of a list: [id, name, efforts or null] each, the ids being many. */
const keptModels = (v: unknown): Listed[] => {
  const out: Listed[] = [];
  for (const x of list(v)) {
    const row = list(x);
    if (str(row[0]).length === 0) continue;
    out.push({ value: str(row[0]), name: str(row[1]), efforts: Array.isArray(row[2]) ? row[2].filter((e): e is string => typeof e === "string") : null });
  }
  return out;
};

export class ModelLists {
  private readonly api: harness.Api;
  private readonly known: Record<string, { at: number; models: Listed[] }> = {};
  private readonly asking = new Set<string>();

  constructor(api: harness.Api) {
    this.api = api;
    const kept = obj(obj(api.settings.state())?.models);
    if (kept === null) return;
    for (const agent of Object.keys(kept)) {
      const one = obj(kept[agent]);
      if (one !== null) this.known[agent] = { at: typeof one.at === "number" ? one.at : 0, models: keptModels(one.list) };
    }
  }

  /** The models of `agent` as last heard, in its order. */
  models(agent: string): Listed[] {
    return this.known[agent]?.models ?? [];
  }

  /** The efforts `model` of `agent` takes, null when not known. */
  efforts(agent: string, model: string): string[] | null {
    return this.models(agent).find((m) => m.value === model)?.efforts ?? null;
  }

  private keep(agent: string, at: number, models: Listed[]): void {
    this.known[agent] = { at, models };
    const all: Record<string, unknown> = {};
    for (const id of Object.keys(this.known)) all[id] = { at: this.known[id].at, list: this.known[id].models.map((m) => [m.value, m.name, m.efforts]) };
    keepState(this.api, "models", all);
  }

  /** Ask the agent of `entry` for its models in `folder` when the last answer is old; `then` runs when they came. */
  refresh(entry: Entry, folder: string, then: () => void): void {
    const id = entry.id;
    if (entry.models.length === 0 || entry.device.length > 0 || this.asking.has(id) || Date.now() - (this.known[id]?.at ?? 0) < FRESH_MS) return;
    this.asking.add(id);
    this.api.process.run(throughFile(folder, resolved(this.api, entry.models)), "", ANSWER_MS, { container: id, cwd: folder }).then(
      (r) => {
        this.asking.delete(id);
        const models = r.code === 0 ? printedModels(r.out) : [];
        if (models.length === 0) {
          this.api.note("acp: " + entry.name + " listed no models" + (r.err.trim().length > 0 ? ": " + r.err.trim().split("\n")[0] : ""));
          return;
        }
        this.keep(id, Date.now(), models);
        then();
      },
      () => this.asking.delete(id),
    );
  }

  /** The config options a session of `agent` gave while it ran on `model` ("" before one was set): its models when none are known, and that model's efforts. */
  learn(agent: string, options: unknown, model: string): void {
    let models = this.models(agent);
    let changed = false;
    for (const x of list(options)) {
      const o = obj(x);
      if (o === null) continue;
      const kind = str(o.category) || str(o.id);
      if (kind === "model" && models.length === 0) {
        models = optionsOf(o.options).map((m) => ({ value: m.value, name: m.name === m.value ? "" : m.name, efforts: null }));
        changed = models.length > 0;
      } else if (kind === "thought_level" && model.length > 0) {
        const efforts = optionsOf(o.options).map((e) => e.value).filter((e) => e.length > 0);
        const at = models.findIndex((m) => m.value === model);
        if (at < 0 || models[at].efforts !== null) continue;
        models = models.map((m, i) => (i === at ? { ...m, efforts } : m));
        changed = true;
      }
    }
    // The time stays: a session's word does not put off asking the command.
    if (changed) this.keep(agent, this.known[agent]?.at ?? 0, models);
  }
}
