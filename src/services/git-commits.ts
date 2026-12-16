// The coding harness's commit source for the conversation's journal: it reads the repository in
// the session's folder with git, `-C` being the working directory a native run's spawnSync takes.
import { spawnSync } from "node:child_process";
import { CommitInfo, CommitSource } from "@lightstart/harness/conversation/commits.ts";

/** What git answers, and whether it succeeded. */
class GitRun {
  readonly ok: boolean;
  readonly text: string;

  constructor(ok: boolean, text: string) {
    this.ok = ok;
    this.text = text;
  }
}

const gitIn = (folder: string, args: string[]): GitRun => {
  const run = spawnSync("git", ["-C", folder, ...args]);
  const out = run.stdout;
  const text = out === null || out === undefined ? "" : out.toString("utf8");
  return new GitRun(run.status === 0, text);
};

/** HEAD's commit in `folder`, "" when it is not a repository or has none. */
const headOf = (folder: string): string => {
  const run = gitIn(folder, ["rev-parse", "HEAD"]);
  return run.ok ? run.text.trim() : "";
};

/** The commits between `old` and `new` (the newest 50), as `log --format=%H%x09%s --numstat` wrote them. */
const commitsBetween = (folder: string, old: string, now: string): CommitInfo[] => {
  const run = gitIn(folder, ["log", "-n", "50", "--format=%H%x09%s", "--numstat", old + ".." + now]);
  const out: CommitInfo[] = [];
  if (!run.ok) return out;
  let current: CommitInfo | null = null;
  for (const line of run.text.split("\n")) {
    if (line.length === 0) continue;
    const tab = line.indexOf("\t");
    let header = false;
    if (tab === 40) {
      header = true;
      for (let i = 0; i < 40; i++) {
        const c = line.charAt(i);
        if (!((c >= "0" && c <= "9") || (c >= "a" && c <= "f"))) {
          header = false;
          break;
        }
      }
    }
    if (header) {
      current = new CommitInfo();
      current.sha = line.slice(0, tab);
      current.subject = line.slice(tab + 1);
      out.push(current);
      continue;
    }
    if (current === null) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const add = Number(parts[0]);
    const del = Number(parts[1]);
    if (!Number.isNaN(add) && add > 0) current.added += add;
    if (!Number.isNaN(del) && del > 0) current.removed += del;
    current.files++;
  }
  return out;
};

/** The journal's git commit source for a coding session. */
export class GitCommitSource extends CommitSource {
  head(folder: string): string {
    return headOf(folder);
  }

  commitsSince(folder: string, old: string, now: string): CommitInfo[] {
    return commitsBetween(folder, old, now);
  }
}
