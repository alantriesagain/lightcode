// The coding harness: lightcode as it has always been, the chat beside the files and the code.
import { Harness } from "@lightstart/harness/harnesses/harness.ts";

/** Every built-in plugin a harness with no coding of its own loads too. */
export const SHARED_PLUGINS = [
  "access", "acp", "agents", "alerts", "ask", "assistant", "box", "chat", "claude", "clipboard", "devices", "emacs", "folders",
  "harness", "home-sessions", "inline-bash", "links", "menus", "models", "note", "permission-gate", "pi", "ports", "protected-paths",
  "queue", "sessions", "skills", "status", "tasks", "todo", "tools", "toolset", "tools-switch", "vi",
];

/** The built-in plugins only the coding harness loads: the code column, the files, git and the peers. */
export const CODING_PLUGINS = ["changes", "claude-rules", "code", "dirty-repo-guard", "files", "git", "git-checkpoint", "languages", "peers"];

export const coding = new Harness(
  "coding",
  "lightcode",
  "◆ lightcode",
  "You are running inside lightcode, an agent orchestrator in the terminal, as the lead agent of this session: the user talks with you, and lightcode draws your conversation, your edits and your subagents' work in columns beside it.",
  SHARED_PLUGINS.concat(CODING_PLUGINS),
);
