// Following a link drawn in Markdown or a line: a web or mail URL opens with the system's opener,
// a file path resolves against the session's folder and opens in the code column at its line, and
// a fragment alone does nothing. The scheme rules live here so the chat and the code column's
// Markdown follow links the same way.
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/** What following a link needs of the app: open a URL or a file, tell the user why one could not, and name the folder file links resolve against. */
export interface LinkHost {
  openUrl(url: string): void;
  openFile(path: string, line: number): void;
  folder(): string;
  tell(text: string): void;
}

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
/** A file and a line in it (`foo.ts:12`, `foo.ts:12:3`), which reads as a scheme and is none. */
const FILE_LINE = /^[^:]+:\d+(?::\d+)?$/;
const WEB_SCHEME = /^(?:https?|mailto):/i;

/** Open `url` with the system's opener; only http, https and mailto are accepted, and the URL never goes through a shell. */
export const openUrlWithSystem = (url: string, tell: (text: string) => void): void => {
  if (!WEB_SCHEME.test(url)) return;
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const failed = (why: string): void => tell("cannot open link " + url + ": " + why);
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", (err: Error) => failed(err.message));
    child.unref();
  } catch (err: unknown) {
    failed(err instanceof Error ? err.message : String(err));
  }
};

/** Open `path` with the system's viewer, spawning no shell and ignoring a viewer that is not there. */
export const openPathWithSystem = (path: string): void => {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", path] : [path];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The image does not open: nothing to say about it.
  }
};

/** Split a file link's trailing `:12`, `:12:3` or `#L12` from its path. */
export const parseFileHref = (href: string): { path: string; line: number } => {
  let path = href;
  let line = 0;
  const column = /^(.*):(\d+):(\d+)$/.exec(path);
  if (column !== null) {
    path = column[1];
    line = Number(column[2]);
  } else {
    const at = /^(.*):(\d+)$/.exec(path);
    if (at !== null) {
      path = at[1];
      line = Number(at[2]);
    } else {
      const hash = /^(.*)#L(\d+)$/.exec(path);
      if (hash !== null) {
        path = hash[1];
        line = Number(hash[2]);
      } else {
        const cut = path.indexOf("#");
        if (cut >= 0) path = path.slice(0, cut);
      }
    }
  }
  return { path, line };
};

const isFile = (path: string): boolean => {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
};

/** `path` with its percent escapes decoded (`my%20file.md`), as it is when they are malformed. */
const decoded = (path: string): string => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

/** Follow `href`: a URL opens with the system's opener, a file link resolves in the session's folder and shows in the code column, a fragment alone is ignored. */
export const followLink = (href: string, host: LinkHost): void => {
  if (href.length === 0 || href.startsWith("#")) return;
  if (WEB_SCHEME.test(href)) {
    host.openUrl(href);
    return;
  }
  if ((SCHEME.test(href) && !FILE_LINE.test(href)) || href.startsWith("//")) return;
  const parsed = parseFileHref(href);
  if (parsed.path.length === 0) return;
  const folder = host.folder();
  let abs = resolve(folder, parsed.path);
  if (!isFile(abs)) abs = resolve(folder, decoded(parsed.path));
  if (!isFile(abs)) {
    host.tell("no such file: " + parsed.path);
    return;
  }
  const rel = relative(folder, abs);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
    host.tell("outside the folder: " + abs);
    return;
  }
  host.openFile(rel, parsed.line);
};
