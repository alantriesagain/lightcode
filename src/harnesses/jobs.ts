// The jobs harness: a job search run by an agent from a folder of its files (tracker.json,
// applications/, questions.json, today.md). Its columns show what waits for the user and the
// pipeline instead of code; an application's page opens in the code column.
import { SHARED_PLUGINS } from "./coding.ts";
import { Harness } from "@lightstart/harness/harnesses/harness.ts";
import { LayoutColumn } from "@lightstart/harness/harnesses/layout.ts";
import { LightAgentSpec } from "@lightstart/harness/harnesses/light-agent-spec.ts";

export const jobs = new Harness(
  "jobs",
  "lightcode jobs",
  "◆ jobs",
  "You are running inside lightcode as the agent of the user's job search: the user talks with you, and lightcode draws your conversation beside what waits for the user and the pipeline of applications, read from this folder's files.",
  SHARED_PLUGINS.concat(["code", "jobs", "fleet"]),
);

// The chat, what needs the user, the pipeline, and the page of the application chosen.
jobs.layout = [
  new LayoutColumn("chat", "", 0, false, "f1"),
  new LayoutColumn("now", "Needs you", 0.5, true, "f2"),
  new LayoutColumn("pipeline", "Pipeline", 1, true, "f3"),
  new LayoutColumn("code", "", 2, false, "f6"),
];

// A job search is its own project, with its own tasks, though its folder sits in a repository.
jobs.projectByPath = true;

// The chat narrower than coding's, so a posting's page has room beside the two lists.
jobs.columns = { chat: "30%" };

jobs.lightAgent = new LightAgentSpec(
  "You are the light agent, running the user's job search from this folder: its tracker.json, applications/, questions.json and today.md, and the scripts its AGENTS.md names. " +
    "Follow the folder's AGENTS.md and README.md: they say what the user wants and how the search runs. " +
    "Never state a fact about the user that the folder's files do not hold, never send an application, a message or a follow-up without the user's word, and stop at a captcha or a login. " +
    "Answer in terse markdown, and never claim to have done what you did not do.",
  [],
  [],
);
