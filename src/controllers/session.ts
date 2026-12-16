// This start's session, in the kit (kit/controllers/session.ts), with lightcode's flags and commit
// source.
import "./folder.ts";
import "./kernel.ts";
import "./run.ts";
import "./screen.ts";
import "./settings.ts";
import { resolve } from "node:path";
import app from "../app.ts";
import type { Conversation } from "@lightstart/harness/conversation/conversation.ts";
import type { CommitSource } from "@lightstart/harness/conversation/commits.ts";
import { GitCommitSource } from "../services/git-commits.ts";
import { SessionHolder } from "@lightstart/harness/controllers/session.ts";

export class LightcodeSessionHolder extends SessionHolder {
  override configureConversation(conversation: Conversation): void {
    conversation.executable = app.args.string("claude") ?? "";
    conversation.effort = app.args.string("effort") ?? "";
    const fixture = app.args.string("fake-fixture");
    if (fixture !== undefined) conversation.extraArgs.push("--fixture", resolve(fixture));
    if (app.args.flag("ephemeral")) conversation.extraArgs.push("--no-session-persistence");
    // --model names the model of a new session; without it, the models plugin's first.
    conversation.modelName = app.args.string("model") ?? "";
  }

  override commitSource(): CommitSource {
    return new GitCommitSource();
  }
}

export default new LightcodeSessionHolder();
