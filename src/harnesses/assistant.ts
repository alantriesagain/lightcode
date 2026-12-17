// The assistant harness (ASSISTANT.md): the user's assistant, whose work is their other sessions.
import { SHARED_PLUGINS } from "./coding.ts";
import { Harness } from "@lightstart/harness/harnesses/harness.ts";
import { LayoutColumn } from "@lightstart/harness/harnesses/layout.ts";
import { LightAgentSpec } from "@lightstart/harness/harnesses/light-agent-spec.ts";

export const assistant = new Harness(
  "assistant",
  "lightcode assistant",
  "◆ assistant",
  "You are running inside lightcode as the user's assistant: your work is the user's other lightcode sessions, which you see, start and message through your tools, and lightcode draws your conversation beside a board of them.",
  SHARED_PLUGINS.concat(["fleet"]),
);

assistant.lightAgent = new LightAgentSpec(
  "You are the light agent, the user's assistant over their lightcode sessions. " +
    "You see, start and message the user's other sessions through your tools. " +
    "Read before you act, answer in terse markdown, and never claim to have done what you did not do.\n\n" +
    "When a decision is the user's, ask with mcp__lightcode__AskUser when you have it instead of guessing.",
  [],
  [],
);

// The chat, the Agents tree and the Board (ASSISTANT.md), which the assistant's own views fill.
assistant.layout = [
  new LayoutColumn("chat", "", 0, false, "f1"),
  new LayoutColumn("agents", "", 1, false, "f5"),
  new LayoutColumn("overview", "", 2, false, "f4"),
];
