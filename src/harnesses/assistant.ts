// The assistant harness (ASSISTANT.md): the user's assistant, whose work is their other sessions.
import { SHARED_PLUGINS } from "./coding.ts";
import { Harness } from "./harness.ts";
import { LayoutColumn } from "./layout.ts";

export const assistant = new Harness(
  "assistant",
  "lightcode assistant",
  "◆ assistant",
  "You are running inside lightcode as the user's assistant: your work is the user's other lightcode sessions, which you see, start and message through your tools, and lightcode draws your conversation beside a board of them.",
  SHARED_PLUGINS.slice(),
);

// The chat, the Agents tree and the Board (ASSISTANT.md), which the assistant's own views fill.
assistant.layout = [
  new LayoutColumn("chat", "", 0, false, "f1"),
  new LayoutColumn("agents", "", 1, false, "f5"),
  new LayoutColumn("overview", "", 2, false, "f4"),
];
