// Git, read-only: the Git tab and the compare base. The tab has the compare row in its info row
// (HEAD; where this branch left the main one; where this session started; what a peer has on this
// branch), and a tree of the local branches (● the current one, ahead and behind their upstream, the
// last commit's age; the first 8, then a row for the rest), the peers paired through the peers plugin
// that have a remote here with their branches, and the log of the branch chosen, this session's
// commits marked ●. A commit opens to its files with their lines; a file shows that commit's change
// in the code column. The core owns the tree's cursor and keys (↑↓ move, ←→ fold, Space toggles,
// Enter and a press open), while b moves to the next base. The tab reads git again when the watcher
// sees the repository change. Nothing here checks out, stages or commits: a fetch is the peers plugin's.

type Run = lightcode.Run;
type Node = lightcode.PanelNode;

type PeerRemote = { id: string; name: string; remote: string; online: boolean; lastSeenMs: number };
type RemoteBranch = { name: string; ref: string; sha: string; commitMs: number; local: boolean; ahead: number; behind: number };

const T = lightcode.theme;
const BASES = ["head", "branch", "session", "peer"];
const BASE_NAMES = ["HEAD", "branch", "session", "peer"];
const COMPARE = " vs ";
/** Branches listed before a "+N more" row (the current one and the most recently committed). */
const BRANCHES_SHOWN = 8;
const LOG_MAX = 200;
const DIM = T.dim;
const MARK_COLORS = T.marks;
/** Node ids by kind (a branch's name, a peer's id, a commit's sha; an rbranch and a file hold two parts). */
const SEC = "section:";
const BR = "branch:";
const PEER = "peer:";
const RB = "rbranch:";
const COMMIT = "commit:";
const FILE = "file:";
const MORE = "more:";
/** The app's rows: the uncommitted changes, one of them. */
const CHANGES = "changes";
const CHANGE = "change:";
const APP_LOG_MAX = 100;
const MARK_NAMES: Record<string, string> = { M: "modified", A: "added", D: "deleted", R: "renamed", U: "new", "!": "conflict" };

lightcode.plugin({
  id: "git",
  activate(api) {
    const u = lightcode.util;
    let base = "head";
    let baseNote = "";
    let branches: lightcode.Branch[] = [];
    let commits: Required<lightcode.Commit>[] = [];
    let logRef = "";
    let sessionBase = "";
    const files = new Map<string, lightcode.CommitFile[]>();
    const expanded = new Set<string>();
    const folded = new Set<string>();
    let allBranches = false;
    /** The commit file in the code column ("<sha> <path>"). */
    let shown = "";
    let status = "reading…";
    let ours = new Set<string>();
    let busy = false;
    let again = false;
    /** The info row: the branch, ahead and behind its upstream ("" before the first read). */
    let info = "";
    /** Ahead and behind the upstream, for the tab's link ("" until read, or level). */
    let track = "";
    /** The paired peers with a remote here, and each remote's branches as fetched. */
    let peers: PeerRemote[] = [];
    const peerBranches = new Map<string, RemoteBranch[]>();
    /** The peer furthest ahead of the current branch, and by how much (0 when none). */
    let peerAhead = 0;
    let peerAheadName = "";
    /** The remote branch refs the log may show (a peer's), beside the local branches. */
    const peerRefs = new Set<string>();
    let panel: lightcode.PanelHandle;

    const layout = (): void => {
      panel.refresh();
    };

    /** This session's commits: those after the commit the session started on. */
    const computeOurs = (): void => {
      ours = new Set<string>();
      if (sessionBase.length === 0 || !commits.some((c) => c.sha === sessionBase)) return;
      for (const c of commits) {
        if (c.sha === sessionBase) break;
        ours.add(c.sha);
      }
    };

    const sectionNode = (section: string, title: string): Node => ({ id: SEC + section, label: title, folder: true, open: !folded.has(section) });

    const branchTrack = (b: lightcode.Branch): string => (b.ahead > 0 ? "↑" + String(b.ahead) : "") + (b.behind > 0 ? (b.ahead > 0 ? " " : "") + "↓" + String(b.behind) : "") + (b.gone ? " gone" : "");

    const commitOf = (sha: string): Required<lightcode.Commit> | undefined => commits.find((c) => c.sha === sha);

    const openCommit = (sha: string): void => {
      expanded.add(sha);
      const c = commitOf(sha);
      if (c === undefined || files.has(sha)) return;
      void api.git.commitFiles(c).then((list) => {
        if (files.size >= 32) for (const old of files.keys()) { files.delete(old); break; }
        files.set(sha, list);
        layout();
      });
    };

    const setCommit = (sha: string, open: boolean): void => {
      if (open) openCommit(sha);
      else expanded.delete(sha);
    };

    /** Make the core's open set match what this plugin just folded. */
    const reflect = (id: string, open: boolean): void => {
      const ids = new Set(panel.expanded());
      if (open) ids.add(id);
      else ids.delete(id);
      panel.setExpanded(Array.from(ids));
    };

    const nodes = (parent: string): Node[] => {
      const out: Node[] = [];
      if (parent === "") {
        if (status.length > 0) {
          out.push({ id: "status", label: status, enabled: false, fg: DIM });
          return out;
        }
        if (base !== "head" && baseNote.length > 0) out.push({ id: "note", label: baseNote, enabled: false, fg: T.warn });
        out.push(sectionNode("branches", "Branches (" + String(branches.length) + ")"));
        if (peers.length > 0) out.push(sectionNode("peers", "Peers (" + String(peers.length) + ")"));
        out.push(sectionNode("commits", "Commits · " + logRef));
        return out;
      }
      if (parent === SEC + "branches") {
        const n = allBranches ? branches.length : Math.min(branches.length, BRANCHES_SHOWN);
        const now = Date.now();
        for (let i = 0; i < n; i++) {
          const b = branches[i];
          const track = branchTrack(b);
          const ago = b.commitMs > 0 ? u.age(now - b.commitMs) : "";
          out.push({
            id: BR + b.name,
            label: (b.current ? "● " : "") + b.name,
            detail: (track.length > 0 ? track + " " : "") + ago,
            fg: b.name === logRef ? T.link : "",
            bold: b.name === logRef,
          });
        }
        if (branches.length > BRANCHES_SHOWN) out.push({ id: MORE + "branches", label: allBranches ? "fewer branches" : "+" + String(branches.length - BRANCHES_SHOWN) + " more branches", fg: T.link });
        return out;
      }
      if (parent === SEC + "peers") {
        const now = Date.now();
        for (const p of peers) {
          const state = p.online ? "online" : p.lastSeenMs > 0 ? "seen " + u.age(now - p.lastSeenMs) + " ago" : "not seen";
          out.push({ id: PEER + p.id, label: (p.online ? "● " : "○ ") + p.name, detail: state, fg: p.online ? T.ok : DIM });
          for (const b of peerBranches.get(p.remote) ?? []) {
            const ahead = b.local ? (b.behind > 0 ? "↓" + String(b.behind) : "") + (b.ahead > 0 ? (b.behind > 0 ? " " : "") + "↑" + String(b.ahead) : "") + (b.ahead === 0 && b.behind === 0 ? "level" : "") : "not here";
            const ago = b.commitMs > 0 ? u.age(now - b.commitMs) : "";
            out.push({ id: RB + p.id + "\n" + b.ref, label: "  " + b.name, detail: ahead + (ago.length > 0 ? " " + ago : ""), fg: b.ref === logRef ? T.link : b.behind > 0 ? T.warn : b.local ? T.ok : DIM, bold: b.ref === logRef });
          }
        }
        return out;
      }
      if (parent === SEC + "commits") {
        if (commits.length === 0) {
          out.push({ id: "empty:commits", label: "no commits", enabled: false, fg: DIM });
          return out;
        }
        const now = Date.now();
        for (const c of commits) {
          out.push({
            id: COMMIT + c.sha,
            label: (ours.has(c.sha) ? "● " : "  ") + c.short + " " + c.subject,
            detail: u.age(now - c.timeMs),
            folder: true,
            open: expanded.has(c.sha),
          });
        }
        return out;
      }
      if (parent.startsWith(COMMIT)) {
        const sha = parent.slice(COMMIT.length);
        const list = files.get(sha);
        if (list === undefined) {
          out.push({ id: "reading:" + sha, label: "reading…", enabled: false, fg: DIM });
          return out;
        }
        const c = commitOf(sha);
        const commitName = c !== undefined ? c.sha : sha;
        for (const f of list) {
          const color = MARK_COLORS[f.mark] ?? "";
          const counts = f.binary ? "bin" : (f.added > 0 ? "+" + String(f.added) : "") + (f.removed > 0 ? (f.added > 0 ? " " : "") + "−" + String(f.removed) : "");
          const isShown = shown === commitName + " " + f.path;
          out.push({
            id: FILE + sha + "\n" + f.path,
            label: f.mark + " " + f.path,
            detail: counts,
            fg: isShown ? T.link : color,
            bold: isShown,
            dim: f.mark === "D",
          });
        }
        return out;
      }
      return out;
    };

    const activate = (id: string): void => {
      if (id.startsWith(SEC)) {
        const section = id.slice(SEC.length);
        const willOpen = folded.has(section);
        if (willOpen) folded.delete(section);
        else folded.add(section);
        reflect(id, willOpen);
      } else if (id.startsWith(COMMIT)) {
        const sha = id.slice(COMMIT.length);
        const willOpen = !expanded.has(sha);
        setCommit(sha, willOpen);
        reflect(id, willOpen);
      } else if (id.startsWith(BR)) {
        logRef = id.slice(BR.length);
        void refresh();
      } else if (id.startsWith(RB)) {
        const rest = id.slice(RB.length);
        const cut = rest.indexOf("\n");
        const peerId = cut >= 0 ? rest.slice(0, cut) : rest;
        const ref = cut >= 0 ? rest.slice(cut + 1) : "";
        const p = peers.find((x) => x.id === peerId);
        const b = p !== undefined ? (peerBranches.get(p.remote) ?? []).find((x) => x.ref === ref) : undefined;
        if (b !== undefined) {
          logRef = b.ref;
          void refresh();
        }
      } else if (id.startsWith(PEER)) {
        api.actions.showPanel("peers");
      } else if (id.startsWith(FILE)) {
        const rest = id.slice(FILE.length);
        const cut = rest.indexOf("\n");
        const sha = cut >= 0 ? rest.slice(0, cut) : rest;
        const path = cut >= 0 ? rest.slice(cut + 1) : "";
        const c = commitOf(sha);
        const f = (files.get(sha) ?? []).find((x) => x.path === path);
        if (c !== undefined && f !== undefined) {
          shown = c.sha + " " + f.path;
          api.code.openCommit(c, f.path, f.mark);
          layout();
        }
      } else if (id.startsWith(MORE)) {
        allBranches = !allBranches;
        layout();
      }
    };

    const toggle = (id: string, open: boolean): void => {
      if (id.startsWith(SEC)) {
        const section = id.slice(SEC.length);
        if (open) folded.delete(section);
        else folded.add(section);
      } else if (id.startsWith(COMMIT)) setCommit(id.slice(COMMIT.length), open);
    };

    /** The commit this session started on: its record's, the one seen at its first message, else HEAD's history at its first record's time (then kept). "" when none is known. */
    const findSessionBase = async (): Promise<string> => {
      const id = api.agent.sessionId();
      const meta = id.length > 0 ? api.store.session(id) : null;
      if (meta !== null && meta.baseCommit.length > 0) return meta.baseCommit;
      const head = api.agent.headAtStart();
      if (head.length > 0) return head;
      const started = api.agent.startMs();
      if (started <= 0) return "";
      const sha = await api.git.commitAt(started);
      if (sha.length > 0 && id.length > 0) api.store.updateSession(id, { baseCommit: sha });
      return sha;
    };

    /** The branches and log again (one read at a time; a request meanwhile reads once more after). */
    const refresh = async (): Promise<void> => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          if (!api.state.folder().repo) {
            status = "not a git repository";
            break;
          }
          branches = await api.git.branches();
          const current = branches.find((b) => b.current);
          peers = await api.peers.remotes();
          peerBranches.clear();
          peerRefs.clear();
          peerAhead = 0;
          peerAheadName = "";
          for (const p of peers) {
            const list = await api.git.remoteBranches(p.remote);
            peerBranches.set(p.remote, list);
            for (const b of list) {
              peerRefs.add(b.ref);
              if (current !== undefined && b.name === current.name && b.behind > peerAhead) {
                peerAhead = b.behind;
                peerAheadName = p.name;
              }
            }
          }
          if (!branches.some((b) => b.name === logRef) && !peerRefs.has(logRef)) logRef = current !== undefined ? current.name : "HEAD";
          commits = await api.git.log(logRef, LOG_MAX);
          sessionBase = await findSessionBase();
          computeOurs();
          status = "";
          track = current !== undefined ? (current.ahead > 0 ? "↑" + String(current.ahead) : "") + (current.behind > 0 ? "↓" + String(current.behind) : "") : "";
          info = (current !== undefined ? "⎇ " + current.name + (current.ahead > 0 ? " ↑" + String(current.ahead) : "") + (current.behind > 0 ? " ↓" + String(current.behind) : "") + (current.upstream.length > 0 ? " " + current.upstream : "") : "detached HEAD") + " · b compare" + (peerAhead > 0 ? " · " + peerAheadName + " ↓" + String(peerAhead) : "");
        } while (again);
      } finally {
        busy = false;
      }
      layout();
    };

    /** The peer furthest ahead on the current branch, with that branch as fetched here; null when none has it. */
    const peerTip = (): { peer: PeerRemote; branch: RemoteBranch } | null => {
      const current = branches.find((b) => b.current);
      if (current === undefined) return null;
      let best: { peer: PeerRemote; branch: RemoteBranch } | null = null;
      for (const p of peers) for (const b of peerBranches.get(p.remote) ?? []) if (b.name === current.name && (best === null || b.behind > best.branch.behind)) best = { peer: p, branch: b };
      return best;
    };

    /**
     * Compare changes with HEAD, where the branch left the main one, where this session started, or
     * what a peer has on this branch. Answers whether the base applied (`quiet` keeps a refusal silent).
     */
    const setBase = async (kind: string, quiet: boolean): Promise<boolean> => {
      let ref = "HEAD";
      let name = "HEAD";
      let note = "";
      const refuse = (why: string): boolean => {
        if (!quiet) api.tell(why);
        return false;
      };
      if (kind === "branch") {
        const main = await api.git.defaultBranch();
        const at = main.length > 0 ? await api.git.mergeBase(main) : "";
        if (at.length === 0) return refuse(main.length === 0 ? "no main branch to compare with (origin's HEAD, main or master)" : "this branch shares no commit with " + main);
        if (at === (await api.git.head())) return refuse("this is " + main + " (or level with it): comparing with the branch is comparing with HEAD");
        ref = at;
        name = main;
        note = "where this branch left " + main + " · " + at.slice(0, 7);
      } else if (kind === "session") {
        const at = await findSessionBase();
        if (at.length === 0) return refuse("this session's start is not known yet: it is recorded with its first message");
        ref = at;
        name = "session start";
        note = "since this session started · " + at.slice(0, 7);
      } else if (kind === "peer") {
        const tip = peerTip();
        if (tip === null) return refuse(peers.length === 0 ? "no peer has a remote here (the Peers tab pairs one)" : "no peer has this branch fetched here");
        ref = tip.branch.sha;
        name = tip.branch.ref;
        note = "what " + tip.peer.name + " has on " + tip.branch.name + " · " + tip.branch.sha.slice(0, 7);
      }
      base = kind;
      baseNote = note;
      layout();
      api.tell("comparing with " + (kind === "head" ? "HEAD" : note));
      api.actions.setBase(ref, kind, name);
      return true;
    };

    /** The bases on offer: the peer one only while a peer has a remote here. */
    const visibleBases = (): string[] => (peers.length > 0 ? BASES : BASES.filter((k) => k !== "peer"));

    /** The next base after the current one (b); one that cannot apply says why and the base stays. */
    const cycleBase = (): void => {
      const kinds = visibleBases();
      const at = kinds.indexOf(base);
      void setBase(kinds[(at + 1) % kinds.length], false);
    };

    const compareLabels = (): string[] => visibleBases().map((b) => BASE_NAMES[BASES.indexOf(b)]);

    /** The commits the app's rows listed, for what one opens to. */
    const listed = new Map<string, Required<lightcode.Commit>>();
    const countsOf = (f: { added: number; removed: number; binary: boolean }): string =>
      f.binary ? "binary" : [f.added > 0 ? "+" + String(f.added) : "", f.removed > 0 ? "−" + String(f.removed) : ""].filter((x) => x.length > 0).join(" ");
    /** The app's rows: what changed since the last commit, then every branch, its commits, their files. It reads git itself, so the window's tab stays as it is. */
    const appNodes = async (parent: string): Promise<lightcode.AppNode[]> => {
      const now = Date.now();
      if (!api.state.folder().repo) return [{ id: "none", label: "Not a git repository.", enabled: false }];
      if (parent === "") {
        const changes = api.state.changes();
        const out: lightcode.AppNode[] = [{ id: CHANGES, label: "Changes", state: String(changes.length), folder: changes.length > 0, enabled: changes.length > 0 }];
        for (const b of await api.git.branches())
          out.push({ id: BR + b.name, label: b.name, detail: [b.current ? "current" : "", branchTrack(b), b.commitMs > 0 ? u.age(now - b.commitMs) : ""].filter((x) => x.length > 0).join(" · "), folder: true });
        return out;
      }
      if (parent === CHANGES) return api.state.changes().map((c) => ({ id: CHANGE + c.path, label: c.path, detail: MARK_NAMES[c.mark] ?? c.mark, state: countsOf(c) }));
      if (parent.startsWith(BR)) {
        const log = await api.git.log(parent.slice(BR.length), APP_LOG_MAX);
        for (const c of log) listed.set(c.sha, c);
        return log.map((c) => ({ id: COMMIT + c.sha, label: c.subject, detail: c.short + " · " + c.author + " · " + u.age(now - c.timeMs), folder: true }));
      }
      const commit = listed.get(parent.slice(COMMIT.length));
      if (commit === undefined) throw new Error("open the branch again");
      return (await api.git.commitFiles(commit)).map((f) => ({ id: FILE + commit.sha + "\n" + f.path, label: f.path, detail: MARK_NAMES[f.mark] ?? f.mark, state: countsOf(f) }));
    };
    const appOpen = async (id: string): Promise<lightcode.AppPage | null> => {
      const page = (path: string, where: string, d: { text: string; note: string }): lightcode.AppPage => ({
        title: path.slice(path.lastIndexOf("/") + 1),
        detail: [path, where, d.note].filter((x) => x.length > 0).join(" · "),
        kind: "diff",
        text: d.text,
      });
      if (id.startsWith(CHANGE)) return page(id.slice(CHANGE.length), "", await api.git.diff(id.slice(CHANGE.length)));
      if (!id.startsWith(FILE)) return null;
      const [sha, path] = id.slice(FILE.length).split("\n");
      const commit = listed.get(sha);
      if (commit === undefined) throw new Error("open the branch again");
      return page(path, commit.short, await api.git.diff(path, commit));
    };

    panel = api.ui.panel({
      id: "git",
      title: "Git",
      order: 2,
      width: (cols) => Math.max(34, Math.min(60, Math.floor(cols / 5))),
      nodes,
      activate,
      toggle,
      badge: () => {
        const out: Run[] = [];
        if (track.length > 0) out.push({ text: track, fg: T.warn });
        if (peerAhead > 0) out.push({ text: (out.length > 0 ? " " : "") + "↓" + String(peerAhead), fg: T.warn });
        return out;
      },
      info: () => [{ text: COMPARE, fg: DIM }, ...u.segmented(compareLabels(), visibleBases().indexOf(base)), { text: " " + info, fg: DIM }],
      infoPress: (x) => {
        const kinds = visibleBases();
        const at = u.segmentAt(compareLabels(), x - COMPARE.length);
        if (at >= 0) void setBase(kinds[at], false);
      },
      shown: () => {
        layout();
        void refresh();
      },
      app: { info: () => api.state.folder().branch, nodes: appNodes, open: appOpen },
    });
    layout();
    api.keys.action({
      id: "git.compare",
      scope: "git",
      help: "compare",
      key: "char:b",
      run: () => {
        cycleBase();
        return true;
      },
    });
    api.on("folderChanged", () => {
      if (api.state.batch().git && api.state.active().panel === "git") void refresh();
    });
    api.on("fileShown", () => {
      if (!api.code.inCommit() && shown.length > 0) {
        shown = "";
        panel.refresh();
      }
    });
    api.on("messageSending", () => {
      // A new session's first message: the commit it starts on, for "compare with session start".
      if (!api.agent.started() && api.agent.sessionId() === "" && api.agent.headAtStart() === "")
        void api.git.head().then((sha) => {
          if (api.agent.headAtStart() === "") api.agent.setHeadAtStart(sha);
        });
    });
  },
});

export {};
