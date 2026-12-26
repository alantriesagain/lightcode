// lightcode's own part of its JS plugins' API: its namespaces (jobs, code, languages, files, git,
// peers) and the types only they use, added to the kit's `harness` namespace (@lightstart/harness/harness.d.ts)
// by declaration merging. The old name is an alias, so `lightcode.plugin(...)`, `lightcode.util`,
// `lightcode.Row` and `lightcode.Api` still work. A plugin is a .js file in ~/.lightcode/plugins
// (or a trusted project's .lightcode/plugins) that calls `lightcode.plugin(...)` or
// `harness.plugin(...)`; for editor checking, start it with
//   /// <reference path="/path/to/lightcode.d.ts" />
//   // @ts-check
// Values cross into the core as JSON, so what a plugin passes and keeps is plain data.

/// <reference path="./node_modules/@lightstart/harness/harness.d.ts" />
import lightcode = harness;

declare namespace harness {
  /** A view in the code column, as its plugin drives it. */
  interface CodeViewHandle {
    show(title?: string): void;
    refresh(): void;
    shown(): boolean;
  }
  interface Commit {
    sha: string;
    short: string;
    subject: string;
    parents: string[];
    /** When it was committed (epoch ms), and by whom. */
    timeMs?: number;
    author?: string;
  }
  interface Branch {
    name: string;
    /** Its upstream ("origin/main"; "" for none), how far ahead and behind it, and whether it is gone from the remote. */
    upstream: string;
    ahead: number;
    behind: number;
    gone: boolean;
    current: boolean;
    /** The last commit's time (epoch ms) and subject. */
    commitMs: number;
    subject: string;
  }
  /** A row of the folder's tree. */
  interface TreeRow {
    path: string;
    name: string;
    depth: number;
    dir: boolean;
    open: boolean;
    /** The file's git mark, "•" for a folder holding changes, "" for none. */
    mark: string;
  }
  /** A folder's direct child as `files.children` answers it: a file or a directory, with its git mark. */
  interface FileChild {
    id: string;
    label: string;
    folder: boolean;
    mark: string;
    open: boolean;
  }
  /** A file a commit changed. */
  interface CommitFile {
    path: string;
    /** A, M, D (T and others as git says). */
    mark: string;
    added: number;
    removed: number;
    binary: boolean;
  }
  /** One pipeline row of the jobs namespace: a posting past new and skip, its fields "" when the tracker has none, `folder` its applications folder's name or "". */
  interface JobRow {
    id: string;
    title: string;
    company: string;
    place: string;
    pay: string;
    status: string;
    seen: string;
    note: string;
    statusNote: string;
    interview: string;
    rejectedAt: string;
    url: string;
    applyUrl: string;
    folder: string;
  }

  interface Api {
    /**
     * The jobs harness's folder, read natively and cached by each file's mtime and size: a tracker.json
     * of thousands of postings (tens of megabytes) is parsed only when it changed, and only its status
     * counts and pipeline rows are kept. Missing or unparsable files answer empty (counts {}, total 0,
     * changed 0; [] ; null ; { title: "", sections: [] }).
     */
    jobs: {
      /** The postings by status, how many there are, and tracker.json's mtime in ms (0 when there is none). */
      summary(folder: string): { counts: Record<string, number>; total: number; changed: number };
      /** The postings whose status is not "new" or "skip", newest seen first; folder is the applications folder named `<id>-...` or "". */
      pipeline(folder: string): JobRow[];
      /** One applications folder by name (names with `/` or `..` refused): its notes.md text ("" for none) and its file names sorted; null when there is no such folder. */
      application(folder: string, name: string): { name: string; notes: string; files: string[] } | null;
      /** The questions.json entries in the file's order: the posting key and the question strings that blocked its form. */
      questions(folder: string): { job: string; questions: string[] }[];
      /** The newest summary in today.md: its title and its sections' headings and bullets (wrapped lines joined with a space); empty when there is none. */
      today(folder: string): { title: string; sections: { heading: string; items: string[] }[] };
      /**
       * Set posting `id`'s status (and its statusNote when `note` is not empty) and rewrite tracker.json
       * atomically, keeping every other field and posting and the file's indentation; only inside the
       * session's folders of a trusted folder, under the rules fs.write applies. False when refused,
       * not found or failed.
       */
      setStatus(folder: string, id: string, status: string, note?: string): boolean;
    };
    code: {
      open(path: string): void;
      openCommit(commit: Commit, path: string, mark?: string): void;
      path(): string;
      inCommit(): boolean;
      /** Where the view is among the file's changes ("change 2/5 · L40"). */
      position(): string;
      /** Show the steps of the subagent called by tool use `id` in its own tab beside Code, focusing it when it is open already. Esc closes it. */
      openAgent(id: string): void;
      /** Show tool call `id` whole in its own tab beside Code: its input and output (a subagent's call: its steps). Esc closes it. */
      openCall(id: string): void;
      /** Whether the tab shown is not Code. */
      inAgent(): boolean;
      /** Close the call or subagent tab shown; false when Code is (true when one closed). */
      closeTab(): boolean;
      /** The tab shown: its id (the call id for a subagent or call tab), what it is, and its short title. */
      activeTab(): { id: string; kind: "code" | "agent" | "call"; title: string };
      /**
       * A view of this plugin's own rows for the code column, drawn as a tab's are (`count`, `rows`,
       * a `press` on a row); `show(title)` puts it in place of the file (Esc goes back), `refresh()`
       * redraws it while it shows, `shown()` says whether it does.
       */
      view(view: { id: string; count(): number; rows(from: number, count: number, width: number): Row[]; press?(row: number): void }): CodeViewHandle;
      /** Show `text` in place of the file, rendered as the chat renders markdown, under `title` (Esc goes back). */
      markdown(title: string, text: string): void;
      /** Scroll by `rows` (negative: up), to the top, to the end. */
      scroll(rows: number): void;
      toTop(): void;
      toEnd(): void;
      /** To the next (1) or previous (-1) change, wrapping around. */
      moveHunk(direction: number): void;
      /** Long lines wrapped onto the rows below. */
      wrap(): boolean;
      setWrap(on: boolean): void;
    };
    /** The languages the code column and the chat's code blocks color. */
    languages: {
      /**
       * Color files with these extensions, and Markdown fences with these names, with one of the
       * core's tokenizers: "javascript", "typescript", "css", "html" or "markdown". A later language
       * with the same id replaces the earlier; a plugin's languages go when it stops.
       */
      add(language: { id: string; extensions?: string[]; fences?: string[]; tokenizer: string }): void;
    };
    files: {
      /**
       * The folder's tree as rows: folders first, then files, each sorted by name, a folder's
       * children shown when it is in `expanded`; with `changedOnly`, only the changed files and the
       * folders leading to them, all open. With the number of files (`truncated` past the limit)
       * and of changed ones.
       */
      tree(expanded: string[], changedOnly: boolean): { rows: TreeRow[]; total: number; truncated: boolean; changed: number };
      /** A folder's direct children (`parent` "" for the roots), read natively, for a tree panel's lazy `nodes`. */
      children(parent: string, changedOnly: boolean): { nodes: FileChild[]; total: number; truncated: boolean; changed: number };
      /** A file's text, its first 128 KB; `note` says why there is less than all ("" when it is all). */
      read(path: string): { text: string; note: string };
    };
    /** Reading the folder's repository (never writing it). */
    git: {
      /** The local branches, the current one and the most recently committed first. */
      branches(): Promise<Branch[]>;
      /** Up to `max` of `ref`'s commits that touch the folder, newest first. */
      log(ref: string, max?: number): Promise<Required<Commit>[]>;
      commitFiles(commit: Commit): Promise<CommitFile[]>;
      /** What `commit` changed in `path`, or without one what changed since HEAD: lines after " ", "+" or "-", "@@" where some are left out; `note` says why there is less than all. */
      diff(path: string, commit?: Commit): Promise<{ text: string; note: string }>;
      /** origin's HEAD, else main, else master ("" for none). */
      defaultBranch(): Promise<string>;
      /** Where HEAD and `ref` last shared a commit ("" for none). */
      mergeBase(ref: string): Promise<string>;
      head(): Promise<string>;
      /** The commit HEAD's history was on at `ms` (epoch ms; "" for none). */
      commitAt(ms: number): Promise<string>;
      /** How many commits `a` has that `b` lacks and the reverse (-1 and -1 when either ref is unknown). */
      aheadBehind(a: string, b: string): Promise<{ ahead: number; behind: number }>;
      /** The repository's oldest root commit, what the same repository is called on another machine ("" without one). */
      rootCommit(): Promise<string>;
      /** The branches of `remote` as fetched here, each against the local branch of its name (`ahead` and `behind` -1 without one). */
      remoteBranches(remote: string): Promise<{ name: string; ref: string; sha: string; commitMs: number; local: boolean; ahead: number; behind: number }[]>;
    };
    /** The LAN git bridge (the peers plugin): this machine's daemon, started when needed; the daemon keeps every shared checkout fetched from each peer. */
    peers: {
      /**
       * A daemon answering: the one running, or one the real app starts now (`lightcode --peers-daemon`)
       * when the bridge is in use here (a peer paired, a repository shared) or `start` asks for it; false
       * when none answers. A test or another program hosting the app never starts one.
       */
      ensure(start?: boolean): Promise<boolean>;
      /** `method` `path` on the daemon's control API, `body` sent as JSON: the status (0 when nothing answered) and the text. */
      request(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }>;
      /** Share this folder's repository (at its root) with the paired peers, live: the share's key, or why not. */
      share(): Promise<{ key: string; error: string }>;
      /** Clone peer `peerId`'s offer at `key` to `path` (beside this folder as `name` when ""), shared live here once cloned: where it went, or why not. */
      clone(peerId: string, key: string, name: string, path?: string): Promise<{ path: string; error: string }>;
      /** The paired peers that have a remote named after them in this folder's repository, and whether each was seen in the last minutes. */
      remotes(): Promise<{ id: string; name: string; remote: string; online: boolean; lastSeenMs: number }[]>;
    };
  }
}
