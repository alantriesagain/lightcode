// What the next agent is given after /handoff (REMOTE.md, Resume and handoff): lightcode's own
// harness takes the session's transcript as its history when it starts (handoff-seed.ts); Claude
// Code, opencode and any other agent get lightcode's handoff note, the session's summary and its
// recent turns, as their first message (handoff-note.ts).
import type { SessionController } from "./session.ts";
import { seedNextStart } from "./handoff-seed.ts";
import { sendHandoffNote } from "./handoff-note.ts";

/** The agent id of lightcode's own harness, which takes a transcript as its history. */
export const HARNESS = "harness";

/** Session `s` was handed from agent `from` to agent `to`: give `to` what it needs to continue. */
export const handOff = (s: SessionController, from: string, to: string): void => {
  if (to === HARNESS) seedNextStart(s, from);
  else sendHandoffNote(s, from, to);
};
