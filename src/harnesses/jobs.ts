// The jobs harness: a job search run by an agent from a folder of its files (tracker.json,
// applications/, questions.json, today.md). Its columns show what waits for the user and the
// pipeline instead of code; an application's page opens in the code column.
import { SHARED_PLUGINS } from "./coding.ts";
import { Harness } from "./harness.ts";
import { LayoutColumn } from "./layout.ts";

export const jobs = new Harness(
  "jobs",
  "lightcode jobs",
  "◆ jobs",
  "You are running inside lightcode as the agent of the user's job search: the user talks with you, and lightcode draws your conversation beside what waits for the user and the pipeline of applications, read from this folder's files.",
  SHARED_PLUGINS.concat(["code", "jobs"]),
);

// The chat, what needs the user, the pipeline, and the page of the application chosen.
jobs.layout = [
  new LayoutColumn("chat", "", 0, false, "f1"),
  new LayoutColumn("now", "Needs you", 0.5, true, "f2"),
  new LayoutColumn("pipeline", "Pipeline", 1, true, "f3"),
  new LayoutColumn("code", "", 2, false, "f6"),
];
