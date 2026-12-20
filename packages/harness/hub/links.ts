// The hub's link file (ASSISTANT.md, Links): <records root>/links.jsonl, one LinkRecord line per
// revision, the last line of an id its current state. One list per user, not per project. The hub
// is the file's one writer; it reads the file once, keeps the latest revision of each link in
// memory, and appends every add and update. After an add or a url change the page is read in the
// background and its cover downloaded; at most three reads run at a time.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { trail } from "@lightstart/lib/log.ts";
import { listOf, num, parseJson, recordOf, str, strs } from "@lightstart/lib/json.ts";
import { JOURNAL_VERSION, LINK_ARCHIVED, LINK_STATES, LINK_UNREAD, LinkNote, LinkRecord } from "../conversation/journal-types.ts";
import type { LinkChange } from "./protocol.ts";
import { LinkMeta, parseLinkMeta, resolveUrl } from "./link-meta.ts";

const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const PAGE_MAX = 1048576;
const COVER_MAX = 2097152;
const FETCH_TIMEOUT_MS = 10000;
const FETCH_REDIRECTS = 5;
const FETCH_CONCURRENCY = 3;

/** Whether `url` is one the store accepts: http, https or file. */
export const linkUrlOk = (url: string): boolean => url.startsWith("http://") || url.startsWith("https://") || url.startsWith("file://");

/** A note read from a record, or null when it is not one. */
export const noteOf = (value: unknown): LinkNote | null => {
  const r = recordOf(value);
  if (r === null) return null;
  const n = new LinkNote();
  n.id = str(r["id"]);
  n.text = str(r["text"]);
  n.createdMs = num(r["createdMs"], 0);
  n.updatedMs = num(r["updatedMs"], 0);
  if (n.id.length === 0) return null;
  return n;
};

/** A link read from one line of its file, or null when the line is not one. */
export const linkOf = (value: unknown): LinkRecord | null => {
  const r = recordOf(value);
  if (r === null) return null;
  const l = new LinkRecord();
  l.id = str(r["id"]);
  l.rev = num(r["rev"], 0);
  l.url = str(r["url"]);
  l.title = str(r["title"]);
  l.description = str(r["description"]);
  l.image = str(r["image"]);
  l.siteName = str(r["siteName"]);
  l.cover = str(r["cover"]);
  l.fetchedMs = num(r["fetchedMs"], 0);
  for (const v of listOf(r["notes"])) {
    const n = noteOf(v);
    if (n !== null) l.notes.push(n);
  }
  l.tags = strs(r["tags"]);
  l.list = str(r["list"]);
  l.state = str(r["state"]);
  l.by = str(r["by"]);
  l.source = str(r["source"]);
  l.createdMs = num(r["createdMs"], 0);
  l.updatedMs = num(r["updatedMs"], 0);
  l.removed = r["removed"] === true;
  if (l.id.length === 0) return null;
  return l;
};

/** The line a link is appended as. */
const lineOf = (l: LinkRecord): string => {
  const notes: unknown[] = [];
  for (const n of l.notes) notes.push(n.toJson());
  const tags: unknown[] = [];
  for (const tag of l.tags) tags.push(tag);
  const v: unknown = {
    v: JOURNAL_VERSION,
    id: l.id,
    rev: l.rev,
    url: l.url,
    title: l.title,
    description: l.description,
    image: l.image,
    siteName: l.siteName,
    cover: l.cover,
    fetchedMs: l.fetchedMs,
    notes,
    tags,
    list: l.list,
    state: l.state,
    by: l.by,
    source: l.source,
    createdMs: l.createdMs,
    updatedMs: l.updatedMs,
    removed: l.removed,
  };
  return JSON.stringify(v) + "\n";
};

/** The tags of `a` followed by the tags of `b` not already in `a`. */
const mergeTags = (a: string[], b: string[]): string[] => {
  const out: string[] = a.slice();
  for (const tag of b) if (!out.includes(tag)) out.push(tag);
  return out;
};

const sameStrings = (a: string[], b: string[]): boolean => a.length === b.length && a.every((s: string, i: number) => s === b[i]);

const cloneNote = (n: LinkNote): LinkNote => {
  const c = new LinkNote();
  c.id = n.id;
  c.text = n.text;
  c.createdMs = n.createdMs;
  c.updatedMs = n.updatedMs;
  return c;
};

const cloneNotes = (notes: LinkNote[]): LinkNote[] => {
  const out: LinkNote[] = [];
  for (const n of notes) out.push(cloneNote(n));
  return out;
};

const cloneLink = (l: LinkRecord): LinkRecord => {
  const c = new LinkRecord();
  c.id = l.id;
  c.rev = l.rev;
  c.url = l.url;
  c.title = l.title;
  c.description = l.description;
  c.image = l.image;
  c.siteName = l.siteName;
  c.cover = l.cover;
  c.fetchedMs = l.fetchedMs;
  c.notes = cloneNotes(l.notes);
  c.tags = l.tags.slice();
  c.list = l.list;
  c.state = l.state;
  c.by = l.by;
  c.source = l.source;
  c.createdMs = l.createdMs;
  c.updatedMs = l.updatedMs;
  c.removed = l.removed;
  return c;
};

/** Every link in memory: the latest revision of each, loaded from the file on first use. */
export class LinkBook {
  readonly recordsRoot: string;
  private readonly links = new Map<string, LinkRecord>();
  private loaded = false;
  private counter = 0;
  private noteCounter = 0;

  constructor(recordsRoot: string) {
    this.recordsRoot = recordsRoot;
  }

  private path(): string {
    return join(this.recordsRoot, "links.jsonl");
  }

  private load(): Map<string, LinkRecord> {
    if (this.loaded) return this.links;
    this.loaded = true;
    const path = this.path();
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      for (const line of text.split("\n")) {
        if (line.trim().length === 0) continue;
        const l = linkOf(parseJson(line));
        if (l !== null) this.links.set(l.id, l);
      }
    }
    return this.links;
  }

  private append(l: LinkRecord): void {
    mkdirSync(this.recordsRoot, { recursive: true, mode: 0o700 });
    appendFileSync(this.path(), lineOf(l));
  }

  private newNoteId(notes: LinkNote[], nowMs: number): string {
    this.noteCounter++;
    let id = "n-" + String(nowMs) + "-" + String(this.noteCounter);
    const has = (wanted: string): boolean => {
      for (const n of notes) if (n.id === wanted) return true;
      return false;
    };
    while (has(id)) {
      this.noteCounter++;
      id = "n-" + String(nowMs) + "-" + String(this.noteCounter);
    }
    return id;
  }

  private newNote(notes: LinkNote[], text: string, nowMs: number): LinkNote {
    const n = new LinkNote();
    n.id = this.newNoteId(notes, nowMs);
    n.text = text;
    n.createdMs = nowMs;
    n.updatedMs = nowMs;
    return n;
  }

  /** The latest revision of link `id`, or null when there is none. */
  get(id: string): LinkRecord | null {
    const l = this.load().get(id);
    return l === undefined ? null : l;
  }

  /** A new link (rev 1, unread unless `change.state` names another), or the active link with the same url and its tags merged and the new note added. Its record, or why not. */
  add(change: LinkChange, nowMs: number): LinkRecord | string {
    const url = change.url.trim();
    if (url.length === 0) return "a url is needed";
    if (!linkUrlOk(url)) return "the url must start with http://, https:// or file://";
    const state = change.state.length > 0 ? change.state : LINK_UNREAD;
    if (!LINK_STATES.includes(state)) return "unknown state: " + state;
    const links = this.load();
    for (const existing of links.values()) {
      if (existing.url !== url || existing.state === LINK_ARCHIVED || existing.removed) continue;
      const tags = mergeTags(existing.tags, change.tags);
      const hasNewNote = change.note.length > 0;
      if (sameStrings(tags, existing.tags) && !hasNewNote) return existing;
      const l = cloneLink(existing);
      l.rev = existing.rev + 1;
      l.tags = tags;
      if (hasNewNote) l.notes.push(this.newNote(l.notes, change.note, nowMs));
      l.by = change.by;
      l.updatedMs = nowMs;
      this.append(l);
      links.set(l.id, l);
      return l;
    }
    this.counter++;
    let id = "l-" + String(nowMs) + "-" + String(this.counter);
    while (links.has(id)) {
      this.counter++;
      id = "l-" + String(nowMs) + "-" + String(this.counter);
    }
    const l = new LinkRecord();
    l.id = id;
    l.rev = 1;
    l.url = url;
    l.title = change.title;
    l.tags = mergeTags([], change.tags);
    l.list = change.list;
    l.state = state;
    l.by = change.by;
    l.source = change.source;
    l.createdMs = nowMs;
    l.updatedMs = nowMs;
    if (change.note.length > 0) l.notes.push(this.newNote(l.notes, change.note, nowMs));
    this.append(l);
    links.set(l.id, l);
    return l;
  }

  /** The link's next revision, the fields `change` gives replacing its own and its notes edited. Its record, or why not. */
  update(change: LinkChange, nowMs: number): LinkRecord | string {
    if (change.id.length === 0) return "a link id is needed";
    const links = this.load();
    const current = links.get(change.id);
    if (current === undefined) return "no link " + change.id;
    if (current.removed) return "link " + change.id + " was removed";
    if (change.state.length > 0 && !LINK_STATES.includes(change.state)) return "unknown state: " + change.state;
    let url = current.url;
    if (change.url.trim().length > 0) {
      url = change.url.trim();
      if (!linkUrlOk(url)) return "the url must start with http://, https:// or file://";
    }
    if (change.hasAddNote && change.addNote.length === 0) return "a note is needed";
    if (change.hasEditNote && change.editNoteId.length === 0) return "a note id is needed";
    if (change.hasRemoveNote && change.removeNote.length === 0) return "a note id is needed";
    const l = cloneLink(current);
    l.rev = current.rev + 1;
    if (url !== current.url) {
      l.url = url;
      l.description = "";
      l.image = "";
      l.siteName = "";
      l.cover = "";
      l.fetchedMs = 0;
    }
    if (change.hasTitle) l.title = change.title;
    if (change.hasTags) l.tags = mergeTags([], change.tags);
    if (change.hasList) l.list = change.list;
    if (change.state.length > 0) l.state = change.state;
    if (change.hasAddNote) l.notes.push(this.newNote(l.notes, change.addNote, nowMs));
    if (change.hasEditNote) {
      let at = -1;
      for (let i = 0; i < l.notes.length; i++) if (l.notes[i].id === change.editNoteId) at = i;
      if (at < 0) return "no note " + change.editNoteId;
      l.notes[at].text = change.editNoteText;
      l.notes[at].updatedMs = nowMs;
    }
    if (change.hasRemoveNote) {
      let at = -1;
      for (let i = 0; i < l.notes.length; i++) if (l.notes[i].id === change.removeNote) at = i;
      if (at < 0) return "no note " + change.removeNote;
      l.notes.splice(at, 1);
    }
    l.by = change.by;
    l.source = current.source;
    l.createdMs = current.createdMs;
    l.updatedMs = nowMs;
    this.append(l);
    links.set(l.id, l);
    return l;
  }

  /** A link's last revision, with `removed` true and its cover file deleted; its record, or why not. */
  remove(id: string, by: string, nowMs: number): LinkRecord | string {
    if (id.length === 0) return "a link id is needed";
    const links = this.load();
    const current = links.get(id);
    if (current === undefined) return "no link " + id;
    if (current.removed) return "link " + id + " was removed";
    const l = cloneLink(current);
    l.rev = current.rev + 1;
    l.removed = true;
    l.by = by;
    l.updatedMs = nowMs;
    this.append(l);
    links.set(l.id, l);
    if (l.cover.length > 0 && !l.cover.includes("/") && !l.cover.includes("..")) {
      rmSync(join(this.recordsRoot, "links", l.cover), { force: true });
    }
    return l;
  }

  /** The page read's revision: `meta` null for a failure (only fetchedMs changes), else the fields the page gave and the cover's file name. Null when the link is gone, removed or its url changed since. */
  applyFetch(id: string, url: string, meta: LinkMeta | null, cover: string, nowMs: number): LinkRecord | null {
    const links = this.load();
    const current = links.get(id);
    if (current === undefined || current.removed || current.url !== url) return null;
    const l = cloneLink(current);
    l.rev = current.rev + 1;
    l.fetchedMs = nowMs;
    if (meta !== null) {
      if (l.title.length === 0 && meta.title.length > 0) l.title = meta.title;
      if (meta.description.length > 0) l.description = meta.description;
      if (meta.image.length > 0) l.image = meta.image;
      if (meta.siteName.length > 0) l.siteName = meta.siteName;
      l.cover = cover;
    }
    l.updatedMs = nowMs;
    this.append(l);
    links.set(l.id, l);
    return l;
  }

  /** The latest revision of each link, newest createdMs first. */
  list(): LinkRecord[] {
    const out: LinkRecord[] = [];
    this.load().forEach((l: LinkRecord) => {
      if (!l.removed) out.push(l);
    });
    out.sort((a: LinkRecord, b: LinkRecord) => {
      if (a.createdMs !== b.createdMs) return b.createdMs - a.createdMs;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return out;
  }
}

class HttpUrl {
  secure = false;
  host = "";
  port = 80;
  path = "/";

  static parse(url: string): HttpUrl | null {
    const m = /^(https?):\/\/([^/:?#]+)(?::(\d+))?(.*)$/i.exec(url);
    if (m === null) return null;
    const u = new HttpUrl();
    u.secure = m[1].toLowerCase() === "https";
    u.host = m[2];
    u.port = m[3] !== undefined && m[3].length > 0 ? Number(m[3]) : u.secure ? 443 : 80;
    u.path = m[4] !== undefined && m[4].length > 0 ? m[4] : "/";
    return u;
  }
}

class FetchedBytes {
  status = 0;
  contentType = "";
  location = "";
  finalUrl = "";
  body: Buffer = Buffer.alloc(0);
  overflow = false;
  error = "";
}

const headerOf = (res: IncomingMessage, name: string): string => {
  const v = res.headers[name];
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.length > 0) return v[0];
  return "";
};

const inTrail = (name: string, fn: () => void): void => {
  const depth = trail.enter("hub", name);
  try {
    fn();
  } finally {
    trail.leave(depth);
  }
};

const httpGetOnce = (url: string, maxBytes: number, timeoutMs: number): Promise<FetchedBytes> =>
  new Promise<FetchedBytes>((settle) => {
    const end = new FetchedBytes();
    end.finalUrl = url;
    const u = HttpUrl.parse(url);
    if (u === null) {
      end.error = "not an http url: " + url;
      settle(end);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let total = 0;
    let done = false;
    let req: ClientRequest | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (error: string): void => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      req = null;
      if (error.length > 0 && end.error.length === 0) end.error = error;
      end.body = Buffer.concat(chunks);
      settle(end);
    };
    const onResponse = (res: IncomingMessage): void => {
      inTrail("link fetch response", () => {
        if (done) return;
        end.status = res.statusCode ?? 0;
        const type = headerOf(res, "content-type");
        const semi = type.indexOf(";");
        end.contentType = (semi >= 0 ? type.slice(0, semi) : type).trim().toLowerCase();
        end.location = headerOf(res, "location");
        if (end.status === 301 || end.status === 302 || end.status === 303 || end.status === 307 || end.status === 308) {
          finish("");
          const r = req;
          if (r !== null) r.destroy();
          return;
        }
        res.on("data", (c: Buffer) => {
          inTrail("link fetch data", () => {
            if (done) return;
            total += c.length;
            if (total > maxBytes) {
              end.overflow = true;
              const take = maxBytes - size;
              if (take > 0) {
                chunks.push(c.subarray(0, take));
                size += take;
              }
              finish("");
              const r = req;
              if (r !== null) r.destroy();
              return;
            }
            chunks.push(c);
            size += c.length;
          });
        });
        res.on("end", () => {
          inTrail("link fetch end", () => finish(""));
        });
        res.on("error", (e: Error) => {
          inTrail("link fetch response error", () => finish(e.message));
        });
      });
    };
    try {
      const options = { method: "GET", host: u.host, port: u.port, path: u.path, headers: { "user-agent": BROWSER_UA, accept: "*/*" } };
      req = u.secure ? httpsRequest(options, onResponse) : httpRequest(options, onResponse);
    } catch (e) {
      finish(e instanceof Error ? e.message : "the request could not start");
      return;
    }
    const r = req;
    timer = setTimeout(() => {
      inTrail("link fetch timer", () => {
        const depth = trail.enter("hub", "link fetch timeout");
        try {
          finish("the request timed out");
          r.destroy(new Error("timeout"));
        } finally {
          trail.leave(depth);
        }
      });
    }, timeoutMs);
    r.on("error", (e: Error) => {
      inTrail("link fetch request error", () => finish(e.message));
    });
    r.on("socket", (socket) => socket.on("error", () => {}));
    r.end();
  });

const httpGet = async (url: string, maxBytes: number, timeoutMs: number): Promise<FetchedBytes> => {
  let current = url;
  for (let i = 0; i <= FETCH_REDIRECTS; i++) {
    const got = await httpGetOnce(current, maxBytes, timeoutMs);
    if (got.error.length > 0) return got;
    if (got.status === 301 || got.status === 302 || got.status === 303 || got.status === 307 || got.status === 308) {
      if (got.location.length === 0) {
        got.error = "a redirect without a location";
        return got;
      }
      if (i === FETCH_REDIRECTS) {
        got.error = "too many redirects";
        return got;
      }
      const next = resolveUrl(current, got.location);
      if (!/^https?:\/\//i.test(next)) {
        got.error = "a redirect to a non-http url";
        return got;
      }
      current = next;
      continue;
    }
    return got;
  }
  const last = new FetchedBytes();
  last.error = "too many redirects";
  return last;
};

/** The cover's file extension for an image content type ("" when it is not one of the saved kinds). */
export const coverExtOf = (contentType: string): string => {
  const type = contentType.toLowerCase();
  if (type === "image/png") return "png";
  if (type === "image/jpeg" || type === "image/jpg") return "jpg";
  if (type === "image/gif") return "gif";
  if (type === "image/webp") return "webp";
  if (type === "image/svg+xml") return "svg";
  if (type === "image/avif") return "avif";
  return "";
};

/** The content type of a saved cover by its file extension. */
export const coverTypeOf = (fileName: string): string => {
  const dot = fileName.lastIndexOf(".");
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : "";
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  if (ext === "svg") return "image/svg+xml";
  if (ext === "avif") return "image/avif";
  return "application/octet-stream";
};

class LinkJob {
  id = "";
  url = "";
}

/** Background page reads and cover downloads for the links, at most three at once. */
export class LinkFetcher {
  readonly book: LinkBook;
  private active = 0;
  private readonly pending: LinkJob[] = [];
  private readonly queued = new Set<string>();

  constructor(book: LinkBook) {
    this.book = book;
  }

  /** Queue a page read for link `id` at `url`; the same link and url already queued runs once. */
  fetch(id: string, url: string): void {
    const key = id + "\n" + url;
    if (this.queued.has(key)) return;
    this.queued.add(key);
    const job = new LinkJob();
    job.id = id;
    job.url = url;
    this.pending.push(job);
    this.pump();
  }

  private pump(): void {
    while (this.active < FETCH_CONCURRENCY && this.pending.length > 0) {
      const job = this.pending.shift();
      if (job === undefined) return;
      this.active++;
      void this.run(job);
    }
  }

  private async run(job: LinkJob): Promise<void> {
    let meta: LinkMeta | null = null;
    let cover = "";
    try {
      if (!/^https?:\/\//i.test(job.url)) {
        meta = null;
      } else {
        const page = await httpGet(job.url, PAGE_MAX, FETCH_TIMEOUT_MS);
        if (page.error.length === 0 && page.status >= 200 && page.status < 300) {
          const parsed = parseLinkMeta(page.body.toString("utf8"), page.finalUrl);
          meta = parsed;
          if (parsed.image.length > 0 && /^https?:\/\//i.test(parsed.image)) {
            const img = await httpGet(parsed.image, COVER_MAX, FETCH_TIMEOUT_MS);
            if (img.error.length === 0 && img.status >= 200 && img.status < 300 && !img.overflow) {
              const ext = coverExtOf(img.contentType);
              const current = this.book.get(job.id);
              if (ext.length > 0 && current !== null && !current.removed && current.url === job.url) {
                const dir = join(this.book.recordsRoot, "links");
                mkdirSync(dir, { recursive: true, mode: 0o700 });
                const name = job.id + "." + ext;
                writeFileSync(join(dir, name), img.body);
                cover = name;
              }
            }
          }
        }
      }
    } catch {
      meta = null;
      cover = "";
    } finally {
      const depth = trail.enter("hub", "link fetch done " + job.id);
      try {
        this.book.applyFetch(job.id, job.url, meta, cover, Date.now());
      } finally {
        trail.leave(depth);
      }
      this.queued.delete(job.id + "\n" + job.url);
      this.active--;
      this.pump();
    }
  }
}
