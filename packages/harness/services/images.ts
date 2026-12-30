// Local and remote images in the conversation's views: the ImageStore that decodes local files in
// a child process, the pastes folder for pasted and decoded base64 images, and the downloaded files
// of remote images, which are fetched only when the user presses their row. Values cross as image
// rows through a Markdown image source; a decode or download finishing tells the views that asked.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ImageListener, ImageState, setImageLoader } from "@lightstart/light/native/tui/image.ts";
import { terminalGraphics } from "@lightstart/light/native/tui/graphics.ts";
import type { TerminalGraphics } from "@lightstart/light/native/tui/graphics.ts";
import { ImageStore, TuiImageLoader } from "@lightstart/tui-image";
import { ImageDraw, ImageSource } from "@lightstart/tui-markdown/markdown.ts";
import { resolveUrl } from "../hub/link-meta.ts";

/** The most a remote image or a base64 tool result may be, in bytes. */
export const IMAGE_MAX_BYTES = 32 * 1024 * 1024;
/** How long a remote image download may take, in milliseconds. */
const REMOTE_TIMEOUT_MS = 15000;
/** How many redirects a remote image may follow. */
const MAX_REDIRECTS = 3;
/** How long pasted and downloaded files stay before pruning removes them. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** How many decoded boxes stay at hand, and how long one must go undrawn before a newer one takes its place. */
const MAX_LOCAL = 512;
const LOCAL_IDLE_MS = 60000;
/** The files a press hands to the system's opener: pictures by name, so model text cannot open anything else. */
const OPENS = /\.(png|jpe?g|gif|bmp|webp|avif|tiff?|ico|heic)$/i;

/** A callback registered for an image key, wrapped so a Map holds class values. */
class Watch {
  readonly fn: () => void;

  constructor(fn: () => void) {
    this.fn = fn;
  }
}

/** One decoded box of a local file, its current state and the views watching it. */
class LocalRecord {
  readonly path: string;
  readonly cols: number;
  readonly rows: number;
  state: ImageState = ImageState.loading();
  readonly listener: ImageListener;
  started = false;
  /** Whether the record is being asked again for a graphic, keeping its old state while the new decode runs. */
  reasking = false;
  /** Whether a decode started without graphics finished and needs asking again when it does. */
  reaskAfterLoad = false;
  /** When it was last drawn or asked for. */
  usedAt = 0;
  readonly watchers = new Map<string, Watch>();

  constructor(path: string, cols: number, rows: number, changed: (r: LocalRecord) => void) {
    this.path = path;
    this.cols = cols;
    this.rows = rows;
    this.listener = new ImageListener(() => {
      const next = this.listener.state;
      if (this.reasking && next.status === "loading") return;
      this.reasking = false;
      this.state = next;
      changed(this);
    });
  }
}

/** A remote image's state in this run: prompting, loading, failed or loaded into a local file. */
class RemoteRecord {
  status = "prompt";
  file = "";
  error = "";
  readonly watchers = new Map<string, Watch>();
}

class Answer {
  readonly draw: ImageDraw;
  readonly status: string;

  constructor(draw: ImageDraw, status: string) {
    this.draw = draw;
    this.status = status;
  }
}

class UrlParts {
  secure = false;
  host = "";
  port = 80;
  path = "/";

  constructor(secure: boolean, host: string, port: number, path: string) {
    this.secure = secure;
    this.host = host;
    this.port = port;
    this.path = path;
  }
}

const schemeOf = (url: string): string => {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  return m !== null ? m[1].toLowerCase() : "";
};

/** The host part of an http or https URL (with its port when given), for a prompt row. */
export const hostOf = (url: string): string => {
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/.exec(url);
  if (m === null) return "";
  const at = m[1].lastIndexOf("@");
  return at >= 0 ? m[1].slice(at + 1) : m[1];
};

const parseHttpUrl = (url: string): UrlParts | null => {
  const m = /^(https?):\/\/([^/?#]+)(.*)$/i.exec(url);
  if (m === null) return null;
  const authority = m[2];
  if (authority.includes("@")) return null;
  const secure = m[1].toLowerCase() === "https";
  // "[::1]:8080" or "host:8080"; the brackets are the URL's, not the address's.
  const a = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]]+))(?::(\d+))?$/.exec(authority);
  if (a === null) return null;
  const host = a[1] !== undefined && a[1].length > 0 ? a[1] : (a[2] ?? "");
  const given = a[3] ?? "";
  const port = given.length > 0 ? Number(given) : secure ? 443 : 80;
  if (host.length === 0 || port < 1 || port > 65535) return null;
  const hash = m[3].indexOf("#");
  let path = hash >= 0 ? m[3].slice(0, hash) : m[3];
  if (!path.startsWith("/")) path = "/" + path;
  return new UrlParts(secure, host, port, path);
};

/** Whether `host` names this computer or a private network, by its text (a name is not looked up). */
export const isPrivateHost = (host: string): boolean => {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h.includes(":")) return h.startsWith("::") || /^f[cd]/.test(h) || /^fe[89a-f]/.test(h);
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || !h.includes(".")) return true;
  const labels = h.split(".");
  if (!/^(0x[0-9a-f]*|\d+)$/.test(labels[labels.length - 1])) return false;
  // An address: the plain dotted form is read, any other spelling of one counts as private.
  if (labels.length !== 4) return true;
  for (const l of labels) if (!/^(0|[1-9]\d{0,2})$/.test(l)) return true;
  const x = Number(labels[0]);
  const y = Number(labels[1]);
  return x === 0 || x === 10 || x === 127 || (x === 169 && y === 254) || (x === 192 && y === 168) || (x === 172 && y >= 16 && y <= 31) || (x === 100 && y >= 64 && y <= 127);
};

const localStatusOf = (state: ImageState): string => {
  if (state.status === "failed") return "failed:" + state.message;
  return state.status;
};

const extOf = (mediaType: string): string => {
  const t = mediaType.toLowerCase();
  if (t.includes("png")) return "png";
  if (t.includes("jpeg") || t.includes("jpg")) return "jpg";
  if (t.includes("gif")) return "gif";
  if (t.includes("bmp")) return "bmp";
  if (t.includes("webp")) return "webp";
  return "img";
};

const decoded = (path: string): string => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Remove files in `dir` older than 30 days (pastes and downloaded images are pruned alike). */
export const pruneImageDir = (dir: string): void => {
  const cutoff = Date.now() - KEEP_MS;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (st.isFile() && st.mtimeMs < cutoff) unlinkSync(path);
    } catch {
      // A file that went meanwhile is fine.
    }
  }
};

class DownloadResult {
  status = 0;
  redirect = false;
  location = "";
  error = "";

  constructor(status = 0, redirect = false, location = "", error = "") {
    this.status = status;
    this.redirect = redirect;
    this.location = location;
    this.error = error;
  }
}

/** Why a redirect from `from` to `to` is not followed, or "": the host the user pressed is public, so it may not send the request to a private one. */
export const redirectRefusal = (from: string, to: string): string => {
  if (schemeOf(to) !== "http" && schemeOf(to) !== "https") return "a redirect to a non-http url";
  const a = parseHttpUrl(from);
  const b = parseHttpUrl(to);
  if (a === null || b === null) return "a redirect to a bad url";
  return !isPrivateHost(a.host) && isPrivateHost(b.host) ? "a redirect to a private address" : "";
};

/** Downloads one remote image into `target` (mode 0600), following at most three http/https redirects. */
const downloadImage = async (url: string, target: string): Promise<string> => {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const got = await downloadOnce(current, target);
    if (got.error.length > 0) return got.error;
    if (!got.redirect) {
      if (got.status < 200 || got.status >= 300) return "HTTP " + String(got.status);
      return "";
    }
    if (got.location.length === 0) return "a redirect without a location";
    if (hop === MAX_REDIRECTS) return "too many redirects";
    const next = resolveUrl(current, got.location);
    const refused = redirectRefusal(url, next);
    if (refused.length > 0) return refused;
    current = next;
  }
  return "too many redirects";
};

const downloadOnce = (url: string, target: string): Promise<DownloadResult> =>
  new Promise<DownloadResult>((settle) => {
    const parts = parseHttpUrl(url);
    if (parts === null) {
      settle(new DownloadResult(0, false, "", schemeOf(url) === "http" || schemeOf(url) === "https" ? "bad url" : "not an http url"));
      return;
    }
    let fd = -1;
    let done = false;
    let req: ClientRequest | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: DownloadResult): void => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // Already closed.
        }
        fd = -1;
      }
      if (result.error.length > 0 || result.redirect || result.status < 200 || result.status >= 300) {
        try {
          unlinkSync(target);
        } catch {
          // No partial file.
        }
      } else if (fd < 0) {
        try {
          chmodSync(target, 0o600);
        } catch {
          // The file may already be gone.
        }
      }
      settle(result);
    };
    try {
      fd = openSync(target, "w", 0o600);
    } catch (err) {
      finish(new DownloadResult(0, false, "", err instanceof Error ? err.message : "cannot write the image"));
      return;
    }
    let bytes = 0;
    const onResponse = (res: IncomingMessage): void => {
      if (done) return;
      const status = res.statusCode ?? 0;
      const loc = res.headers["location"];
      let location = "";
      if (typeof loc === "string") location = loc;
      else if (Array.isArray(loc)) {
        const items = loc as unknown[];
        if (items.length > 0 && typeof items[0] === "string") location = items[0];
      }
      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        res.resume();
        finish(new DownloadResult(status, true, location));
        const r = req;
        if (r !== null) r.destroy();
        return;
      }
      res.on("data", (chunk: Buffer) => {
        if (done) return;
        bytes += chunk.length;
        if (bytes > IMAGE_MAX_BYTES) {
          finish(new DownloadResult(0, false, "", "too large"));
          const r = req;
          if (r !== null) r.destroy();
          res.destroy();
          return;
        }
        try {
          writeSync(fd, chunk);
        } catch (err) {
          finish(new DownloadResult(0, false, "", err instanceof Error ? err.message : "cannot write the image"));
          const r = req;
          if (r !== null) r.destroy();
          res.destroy();
        }
      });
      res.on("end", () => {
        if (done) return;
        closeSync(fd);
        fd = -1;
        chmodSync(target, 0o600);
        finish(new DownloadResult(status));
      });
      res.on("error", (err: Error) => {
        finish(new DownloadResult(0, false, "", err.message));
      });
    };
    try {
      const options = { method: "GET", host: parts.host, port: parts.port, path: parts.path, headers: { "user-agent": "lightcode", accept: "image/*, */*;q=0.8" } };
      req = parts.secure ? httpsRequest(options, onResponse) : httpRequest(options, onResponse);
    } catch (err) {
      finish(new DownloadResult(0, false, "", err instanceof Error ? err.message : "the request could not start"));
      return;
    }
    const r = req;
    r.on("error", (err: Error) => finish(new DownloadResult(0, false, "", err.message)));
    r.on("socket", (socket) => socket.on("error", () => {}));
    timer = setTimeout(() => {
      finish(new DownloadResult(0, false, "", "timed out"));
      r.destroy(new Error("timed out"));
    }, REMOTE_TIMEOUT_MS);
    timer.unref();
    r.end();
  });

/** The image store, pastes and remote downloads of this app run. */
export class ImageService {
  readonly root: string;
  readonly store: ImageStore;
  private readonly local = new Map<string, LocalRecord>();
  private readonly remote = new Map<string, RemoteRecord>();
  private watchedGraphics: TerminalGraphics | null = null;
  private unwatchGraphics: (() => void) | null = null;

  constructor(root: string, decoder: string[]) {
    this.root = root;
    this.store = new ImageStore({ decoder: decoder.slice(), background: 0x1000000 });
  }

  /** The record of a file's box, by the file's time and size too: a file written again decodes again. */
  private localRecord(path: string, cols: number, rows: number): LocalRecord {
    let stamp = "";
    try {
      const st = statSync(path);
      stamp = String(st.mtimeMs) + ":" + String(st.size);
    } catch {
      // Not there: the decode says so.
    }
    const key = path + "\u001f" + String(cols) + "\u001f" + String(rows) + "\u001f" + stamp;
    const now = Date.now();
    const hit = this.local.get(key);
    if (hit !== undefined) {
      hit.usedAt = now;
      return hit;
    }
    const rec = new LocalRecord(path, cols, rows, (r) => this.localChanged(r));
    rec.usedAt = now;
    this.local.set(key, rec);
    if (this.local.size > MAX_LOCAL) this.dropIdle(now);
    return rec;
  }

  /** Let go of the boxes not drawn for a while; one in use stays, or its turn would decode it again on every draw. */
  private dropIdle(now: number): void {
    const idle: string[] = [];
    this.local.forEach((r: LocalRecord, key: string) => {
      if (now - r.usedAt > LOCAL_IDLE_MS && (!r.started || r.state.status !== "loading")) idle.push(key);
    });
    for (const key of idle) this.local.delete(key);
  }

  /** Whether a decode of `path` is under way. */
  private decoding(path: string): boolean {
    let going = false;
    this.local.forEach((r: LocalRecord) => {
      if (r.path === path && r.started && r.state.status === "loading") going = true;
    });
    return going;
  }

  /** Whether `path` was decoded in some box: it is an image. */
  private wasDrawn(path: string): boolean {
    let drawn = false;
    this.local.forEach((r: LocalRecord) => {
      if (r.path === path && r.state.status === "ready") drawn = true;
    });
    return drawn;
  }

  private localChanged(rec: LocalRecord): void {
    if (rec.reaskAfterLoad && rec.state.status === "ready" && rec.state.graphic === null && this.graphicsNowOn()) {
      rec.reaskAfterLoad = false;
      this.reask(rec);
      return;
    }
    this.fireAll(rec.watchers);
  }

  /** Whether the terminal currently draws graphics as pixels. */
  private graphicsNowOn(): boolean {
    const g = terminalGraphics();
    return g !== null && g.on.value;
  }

  /** Follow the installed terminal graphics state, attaching once it exists. */
  private watchGraphics(): void {
    const g = terminalGraphics();
    if (g === this.watchedGraphics) return;
    const stop = this.unwatchGraphics;
    this.unwatchGraphics = null;
    if (stop !== null) stop();
    this.watchedGraphics = g;
    if (g === null) return;
    this.unwatchGraphics = g.on.subscribe((on: boolean) => {
      if (on) this.graphicsTurnedOn();
    });
  }

  /** Ask a local record again at the graphics cell size, keeping its old state until the new one arrives. */
  private reask(rec: LocalRecord): void {
    if (rec.reasking) return;
    rec.reasking = true;
    this.store.request(rec.path, rec.cols, rec.rows, rec.listener);
  }

  /** Graphics just turned on: re-ask local records decoded without them, and once for those still loading. */
  private graphicsTurnedOn(): void {
    const ready: LocalRecord[] = [];
    this.local.forEach((r: LocalRecord) => {
      if (!r.started || r.reasking) return;
      if (r.state.status === "ready" && r.state.graphic === null) ready.push(r);
      else if (r.state.status === "loading") r.reaskAfterLoad = true;
    });
    for (const rec of ready) this.reask(rec);
  }

  private remoteRecord(url: string): RemoteRecord {
    const hit = this.remote.get(url);
    if (hit !== undefined) return hit;
    const rec = new RemoteRecord();
    this.remote.set(url, rec);
    return rec;
  }

  private remoteChanged(rec: RemoteRecord): void {
    this.fireAll(rec.watchers);
  }

  private fireAll(watchers: Map<string, Watch>): void {
    const list: Watch[] = [];
    watchers.forEach((w: Watch) => list.push(w));
    if (list.length === 0) return;
    void Promise.resolve().then(() => {
      for (const w of list) {
        try {
          w.fn();
        } catch {
          // A view that went away cannot fail the decode.
        }
      }
    });
  }

  private fireOne(watchers: Map<string, Watch>, ownerId: string): void {
    const w = watchers.get(ownerId);
    if (w === undefined) return;
    void Promise.resolve().then(() => {
      try {
        w.fn();
      } catch {
        // The view may be gone.
      }
    });
  }

  /** The local file a src names: absolute as written, or relative to `folder`, percent escapes decoded. */
  resolveLocal(src: string, folder: string): string {
    const direct = resolve(folder, src);
    if (existsSync(direct)) return direct;
    return resolve(folder, decoded(src));
  }

  /** Start decoding a local file for a box, watching `ownerId` when given; answers the current status string. */
  private armLocal(path: string, cols: number, rows: number, ownerId: string, knownStatus: string, callback: (() => void) | null): string {
    const rec = this.localRecord(path, cols, rows);
    if (!rec.started) {
      rec.started = true;
      this.store.request(path, cols, rows, rec.listener);
    }
    if (ownerId.length > 0 && callback !== null) {
      rec.watchers.set(ownerId, new Watch(callback));
      const status = localStatusOf(rec.state);
      if (status !== knownStatus) this.fireOne(rec.watchers, ownerId);
    }
    return localStatusOf(rec.state);
  }

  private drawnLocal(rec: LocalRecord, alt: string): Answer {
    if (!rec.reasking && rec.started && rec.state.status === "ready" && rec.state.graphic !== null && !rec.state.graphic.ready) this.reask(rec);
    return this.drawLocal(rec, alt);
  }

  private drawLocal(rec: LocalRecord, alt: string): Answer {
    const state = rec.state;
    if (state.status === "ready" && state.pixels !== null && state.width > 0 && state.height > 0) {
      return new Answer(ImageDraw.ready(state.pixels, state.width, state.height, state.graphic), "ready");
    }
    if (state.status === "failed") {
      return new Answer(ImageDraw.textOf("[image: " + alt + "] · " + state.message), "failed:" + state.message);
    }
    return new Answer(ImageDraw.textOf("[image: " + alt + "]"), "loading");
  }

  private drawRemote(url: string, alt: string, cols: number, rows: number): Answer {
    const rec = this.remoteRecord(url);
    const host = hostOf(url);
    if (rec.status === "loading") {
      return new Answer(ImageDraw.textOf("[image: " + alt + "] loading from " + host, host), "remote:loading");
    }
    if (rec.status === "failed") {
      return new Answer(ImageDraw.textOf("[image: " + alt + "] · " + rec.error), "remote:failed:" + rec.error);
    }
    if (rec.status === "loaded") {
      const local = this.localRecord(rec.file, cols, rows);
      const base = this.drawnLocal(local, alt);
      const status = "remote:loaded:" + localStatusOf(local.state);
      return new Answer(base.draw, status);
    }
    return new Answer(ImageDraw.textOf("[image: " + alt + "] press to load from " + host, host), "remote:prompt");
  }

  /** The path a local src resolves to and whether it is remote. */
  private targetOf(src: string, folder: string): { remote: boolean; url: string; path: string } {
    const scheme = schemeOf(src);
    if (scheme === "http" || scheme === "https") return { remote: true, url: src, path: "" };
    return { remote: false, url: "", path: this.resolveLocal(src, folder) };
  }

  /** What `src` draws now (and, when `requestAllowed`, starts a local decode or subscribes to a remote download). */
  answer(src: string, alt: string, maxCols: number, maxRows: number, folder: string, requestAllowed: boolean, ownerId: string, callback: (() => void) | null): Answer {
    const first = this.look(src, alt, maxCols, maxRows, folder);
    if (!requestAllowed) return first;
    this.arm(src, maxCols, maxRows, folder, ownerId, first.status, callback);
    return this.look(src, alt, maxCols, maxRows, folder);
  }

  private look(src: string, alt: string, cols: number, rows: number, folder: string): Answer {
    this.watchGraphics();
    const target = this.targetOf(src, folder);
    if (target.remote) return this.drawRemote(target.url, alt, cols, rows);
    return this.drawnLocal(this.localRecord(target.path, cols, rows), alt);
  }

  /** Start what a use needs (a local decode, or watching a remote download) and report changes. */
  arm(src: string, cols: number, rows: number, folder: string, ownerId: string, knownStatus: string, callback: (() => void) | null): void {
    this.watchGraphics();
    const target = this.targetOf(src, folder);
    if (!target.remote) {
      this.armLocal(target.path, cols, rows, ownerId, knownStatus, callback);
      return;
    }
    const rec = this.remoteRecord(target.url);
    if (ownerId.length > 0 && callback !== null) rec.watchers.set(ownerId, new Watch(callback));
    if (rec.status === "loaded") {
      const local = this.localRecord(rec.file, cols, rows);
      if (!local.started) {
        local.started = true;
        this.store.request(rec.file, cols, rows, local.listener);
      }
      if (ownerId.length > 0 && callback !== null) {
        local.watchers.set(ownerId, new Watch(callback));
        const status = "remote:loaded:" + localStatusOf(local.state);
        if (status !== knownStatus) this.fireOne(local.watchers, ownerId);
      }
      return;
    }
    const status = rec.status === "loading" ? "remote:loading" : rec.status === "failed" ? "remote:failed:" + rec.error : "remote:prompt";
    if (ownerId.length > 0 && callback !== null && status !== knownStatus) this.fireOne(rec.watchers, ownerId);
  }

  /**
   * A press on an image: the path to open, or "" for none. A local file opens when it is there and
   * named as a picture (one the decoder does not read, a WebP, still opens in its viewer); a remote
   * one is downloaded first, and its file opens once it was drawn.
   */
  press(src: string, folder: string): string {
    const target = this.targetOf(src, folder);
    if (!target.remote) {
      if (!OPENS.test(target.path)) return "";
      try {
        return statSync(target.path).isFile() ? target.path : "";
      } catch {
        return "";
      }
    }
    const rec = this.remoteRecord(target.url);
    if (rec.status === "loading") return "";
    if (rec.status === "loaded" && existsSync(rec.file)) {
      if (this.wasDrawn(rec.file)) return rec.file;
      if (this.decoding(rec.file)) return "";
    }
    void this.loadRemote(target.url);
    return "";
  }

  /** Download a remote image once into the remote folder, mode 0600, named from the URL's hash. */
  async loadRemote(url: string): Promise<void> {
    const rec = this.remoteRecord(url);
    if (rec.status === "loading") return;
    if (schemeOf(url) !== "http" && schemeOf(url) !== "https") {
      rec.status = "failed";
      rec.error = "not an http url";
      this.remoteChanged(rec);
      return;
    }
    rec.status = "loading";
    rec.error = "";
    this.remoteChanged(rec);
    const dir = join(this.root, "remote");
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      rec.status = "failed";
      rec.error = err instanceof Error ? err.message : "cannot make the remote folder";
      this.remoteChanged(rec);
      return;
    }
    const name = shortHash(url);
    const file = join(dir, name);
    const temp = join(dir, name + "." + String(process.pid) + ".part");
    const why = await downloadImage(url, temp);
    if (why.length > 0) {
      rec.status = "failed";
      rec.error = why;
      this.remoteChanged(rec);
      return;
    }
    try {
      renameSync(temp, file);
      chmodSync(file, 0o600);
    } catch (err) {
      rec.status = "failed";
      rec.error = err instanceof Error ? err.message : "cannot keep the image";
      this.remoteChanged(rec);
      return;
    }
    pruneImageDir(dir);
    rec.status = "loaded";
    rec.file = file;
    rec.error = "";
    this.remoteChanged(rec);
  }

  /** Write a base64 tool-result image once to the pastes folder under a name from its content's hash. */
  materialize(base64: string, mediaType: string): string {
    if (base64.length === 0) return "";
    const buf = Buffer.from(base64, "base64");
    if (buf.length === 0 || buf.length > IMAGE_MAX_BYTES) return "";
    const hash = shortHash(buf.toString("base64"));
    const dir = join(this.root, "pastes");
    const path = join(dir, hash + "." + extOf(mediaType));
    if (existsSync(path)) return path;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, buf, { mode: 0o600 });
      chmodSync(path, 0o600);
      pruneImageDir(dir);
      return path;
    } catch {
      return "";
    }
  }
}

let activeService: ImageService | null = null;
let resolverSeq = 0;

/** Install a fresh image service for this app start and hook light's `<img>` loader to its store. */
export const configureImages = (root: string, decoder: string[]): ImageService => {
  const base = root.length > 0 ? root : join(tmpdir(), "lightcode-images-" + String(process.pid));
  const service = new ImageService(base, decoder);
  activeService = service;
  setImageLoader(new TuiImageLoader(service.store));
  return service;
};

/** The image service of this app start, or null before one is configured. */
export const imageService = (): ImageService | null => activeService;

/** One image use a render saw: its owner item, src, alt, cell box and the state it drew. */
export class ImageUse {
  readonly owner: unknown;
  readonly src: string;
  readonly alt: string;
  readonly cols: number;
  readonly rows: number;
  readonly status: string;

  constructor(owner: unknown, src: string, alt: string, cols: number, rows: number, status: string) {
    this.owner = owner;
    this.src = src;
    this.alt = alt;
    this.cols = cols;
    this.rows = rows;
    this.status = status;
  }

  key(): string {
    return this.src + "\u001f" + String(this.cols) + "\u001f" + String(this.rows);
  }
}

const ownerKeyOf = (owner: unknown): string => {
  if (typeof owner === "object" && owner !== null) {
    const id = (owner as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return "self";
};

/** The Markdown image source of the conversation and code column for one model source or view. */
export class ImageResolver extends ImageSource {
  readonly service: ImageService;
  readonly id: string;
  folder = "";
  /** Whether drawing starts a decode and watches for changes itself (the code column), or only looks (the chat). */
  allowRequests = true;
  /** The item being drawn, for the chat's per-turn image requests. */
  owner: unknown = null;
  onUse: ((use: ImageUse) => void) | null = null;
  onChange: (() => void) | null = null;

  constructor(service: ImageService) {
    super();
    this.service = service;
    resolverSeq++;
    this.id = "img" + String(resolverSeq);
  }

  image(src: string, alt: string, maxCols: number, maxRows: number): ImageDraw {
    const cols = maxCols > 0 ? Math.floor(maxCols) : 1;
    const rows = maxRows > 0 ? Math.floor(maxRows) : 1;
    const ownerId = this.id + ":" + ownerKeyOf(this.owner);
    const answered = this.service.answer(src, alt, cols, rows, this.folder, this.allowRequests && this.onUse === null, ownerId, () => {
      const fn = this.onChange;
      if (fn !== null) fn();
    });
    const use = new ImageUse(this.owner, src, alt, cols, rows, answered.status);
    if (this.onUse !== null) this.onUse(use);
    return answered.draw;
  }

  /** Start what `use` needs (a local decode, a remote watch) and hear its changes through `callback`. */
  arm(use: ImageUse, callback: () => void): void {
    const ownerId = this.id + ":" + ownerKeyOf(use.owner);
    this.service.arm(use.src, use.cols, use.rows, this.folder, ownerId, use.status, callback);
  }
}
