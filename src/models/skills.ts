// The skill run rows the Skills tab passes: a light model whose generated row class (SkillsRow) types
// the host's skillRows signal and the call that saves a run. A run is now a `skill` event in the
// records (src/services/records.ts), so nothing reads or writes `.lightcode/skills.jsonl` through
// this model; the file only keeps old rows the records import once.
import T from "@lightstart/light/types";
import { defineModel } from "@lightstart/light/model";
import type { ModelSchema } from "@lightstart/light/model";

const schema: ModelSchema = {
  session: T.string(""),
  agent: T.string(""),
  skill: T.string(""),
  typed: T.boolean(false),
  state: T.string(""),
  startedMs: T.number(0),
  endedMs: T.number(0),
  calls: T.number(0),
};

export const skills = defineModel("skills", schema);

export default skills;
