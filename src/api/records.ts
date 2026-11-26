// The plugin API's `records` calls, answered for the runtime (runtime.ts dispatches by namespace):
// notes the agent or the user adds to the conversation's journal (src/conversation/journal.ts). A
// note is kept while the conversation has a journal: a store makes one, in memory when records are
// off, and without a store (--ephemeral) there is none.
import { PreludePart } from "@lightstart/plugins/prelude.ts";
import type { JsRuntime } from "../runtime/runtime.ts";
import { HostAnswer } from "@lightstart/plugins/engine.ts";
import { str, answer } from "./values.ts";

/** The tags a note may take: the five the agent writes and the one the user's /note writes. */
const TAGS = ["decision", "finding", "outcome", "blocker", "remember", "user"];

/** A note's text is kept to this many characters. */
const NOTE_MAX = 2000;

/** Plugin call `name` with its arguments `a`, answered; null for a call of another namespace. */
export const answerRecords = (rt: JsRuntime, name: string, a: unknown[]): HostAnswer | null => {
  switch (name) {
    case "records.note": {
      const journal = rt.host.conversation.journal;
      if (journal === null) return answer(false);
      const tag = str(a[0]);
      if (!TAGS.includes(tag)) return answer(false);
      const text = str(a[1]).trim().slice(0, NOTE_MAX);
      if (text.length === 0) return answer(false);
      journal.note(tag, text, str(a[2]) === "user" ? "user" : "agent");
      return answer(true);
    }
    default:
      return null;
  }
};

/** The `records` namespace of the plugin API, its JS side: the calls these answers take. */
export const NAMESPACE_RECORDS = new PreludePart("records", `        note: (tag, text, by) => call("records.note", String(tag), String(text), String(by ?? "agent")),
`);
