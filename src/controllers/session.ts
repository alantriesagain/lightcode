// This start's session: the conversation with the agent in the start's folder, and the
// SessionController over it (the agents, the trust, the store, the project folder, the records), a new one
// each start. The real app's conversation takes the flags: --claude, --effort, --model, the fake
// CLI's --fake-fixture, and --ephemeral (Claude Code keeps nothing). Disposing ends the agent's process.
import { resolve } from "node:path";
import { Controller } from "@lightstart/light/controller/class.ts";
import { Command, Suggestion } from "@lightstart/kernel/commands.ts";
import app from "../app.ts";
import { agentId } from "@lightstart/harness/conversation/agent-id.ts";
import { Conversation } from "@lightstart/harness/conversation/conversation.ts";
import { SessionController } from "../kit/host/session.ts";
import { GitCommitSource } from "../services/git-commits.ts";
import folder from "./folder.ts";
import kernel from "./kernel.ts";
import run from "./run.ts";
import screen from "./screen.ts";
import settings from "./settings.ts";
import { current } from "../kit/current.ts";

export class SessionHolder extends Controller {
  /** This start's; set once the start made its conversation. */
  current!: SessionController;

  constructor() {
    super("session");
  }

  override connected(): Promise<void> | null {
    const where = folder.current.workspace.folder;
    const conversation = new Conversation(where);
    if (run.current.real) {
      conversation.executable = app.args.string("claude") ?? "";
      conversation.effort = app.args.string("effort") ?? "";
      const fixture = app.args.string("fake-fixture");
      if (fixture !== undefined) conversation.extraArgs.push("--fixture", resolve(fixture));
      if (app.args.flag("ephemeral")) conversation.extraArgs.push("--no-session-persistence");
      // --model names the model of a new session; without it, the models plugin's first.
      conversation.modelName = app.args.string("model") ?? "";
    }
    this.current = new SessionController(conversation, where, run.current.recordsRoot);
    this.current.commits = new GitCommitSource();
    current.session = this.current;
    return null;
  }

  /** The /agent and /handoff commands, per start (the kernel is new each start); the plugins controller's /trust goes before them. Nothing without a store. */
  registerCommands(): void {
    const store = settings.current.store;
    if (store === null) return;
    const session = this.current;
    const ids = (): string => session.agents.map((a) => a.id()).join(", ");
    const complete = (arg: string): Suggestion[] => {
      const typed = arg.trim();
      const out: Suggestion[] = [];
      for (const a of session.agents) if (a.id().startsWith(typed)) out.push(new Suggestion(a.id(), a.id(), a.name()));
      return out;
    };
    const agent = new Command("/agent", "<id>", "start a new session with an agent (claude, or one a plugin brings), kept in config.json; /handoff keeps this session", "plugins", (arg: string) => {
      const id = arg.trim();
      if (id.length === 0) {
        screen.current.tell("agent " + session.agentId.peek() + " (" + ids() + "); /agent <id> starts a new session, /handoff <id> keeps this one");
        return;
      }
      const want = id.length > 0 ? agentId(id) : "claude";
      if (!session.agents.some((a) => a.id() === want)) {
        screen.current.tell(session.useAgent(want));
        return;
      }
      session.conversation.reset();
      const error = session.useAgent(want);
      if (error.length > 0) {
        screen.current.tell(error);
        return;
      }
      const written = store.setConfigValue("agent", want);
      screen.current.tell(written.length > 0 ? written : "agent " + want + ", kept in config.json");
    });
    agent.onComplete = complete;
    kernel.current.commands.add(agent);
    const handoff = new Command("/handoff", "<id>", "continue this session with another agent, its history kept (claude, or one a plugin brings)", "plugins", (arg: string) => {
      const id = arg.trim();
      if (id.length === 0) {
        screen.current.tell("agent " + session.agentId.peek() + " (" + ids() + "); /handoff <id> continues this session with it");
        return;
      }
      const error = session.handoff(id);
      const want = id.length > 0 ? agentId(id) : "claude";
      screen.current.tell(error.length > 0 ? error : "this session continues with agent " + want);
    });
    handoff.onComplete = complete;
    kernel.current.commands.add(handoff);
  }

  override disconnected(): Promise<void> | null {
    this.current.conversation.kill();
    return null;
  }
}

export default new SessionHolder();
