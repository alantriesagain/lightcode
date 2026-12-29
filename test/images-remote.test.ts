// ffi: @lightstart/plugins/native/ffi.json
// Remote images never load on their own: drawing, scrolling, resizing and redrawing a reply with
// an http image sends no request. A press downloads it once, shows it, and keeps it for the run;
// a redirect to a file: address and more than three redirects are refused, and a body over 32 MB
// is stopped. The test's own loopback server counts every request.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { redirectRefusal } from "@lightstart/harness/services/images.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEvents } from "@lightstart/harness/conversation/events.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { palette } from "@lightstart/tui/palette.ts";
import { Line } from "@lightstart/light/native/tui/lines.ts";
import { targetAt } from "@lightstart/tui/line-view.ts";
import { DEFAULT_STYLE, TRoot, frames, layout, mount } from "@lightstart/light/native/tui";
import { ChatPane } from "@lightstart/harness/chat/chat-pane.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { RecordingHost } from "./support/recording-host.ts";
import { until } from "./support/until.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const textOf = (l: Line): string => {
  let s = "";
  for (const r of l.runs) s += r.text;
  return s.replace(/\s+$/, "");
};

class TestServer {
  readonly counts: Record<string, number> = {};
  server: Server | null = null;
  port = 0;
  png: Buffer;

  constructor(png: Buffer) {
    this.png = png;
  }

  start(): Promise<void> {
    return new Promise<void>((resolve) => {
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const path = req.url ?? "/";
        this.counts[path] = (this.counts[path] ?? 0) + 1;
        res.on("close", () => {});
        if (path === "/pic.png" || path === "/r4") {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(this.png);
          return;
        }
        if (path === "/slow.png") {
          setTimeout(() => {
            res.writeHead(200, { "content-type": "image/png" });
            res.end(this.png);
          }, 120);
          return;
        }
        if (path === "/to-file") {
          res.writeHead(302, { location: "file:///etc/passwd" });
          res.end();
          return;
        }
        if (path === "/r0") {
          res.writeHead(302, { location: "/r1" });
          res.end();
          return;
        }
        if (path === "/r1") {
          res.writeHead(302, { location: "/r2" });
          res.end();
          return;
        }
        if (path === "/r2") {
          res.writeHead(302, { location: "/r3" });
          res.end();
          return;
        }
        if (path === "/r3") {
          res.writeHead(302, { location: "/r4" });
          res.end();
          return;
        }
        if (path === "/big") {
          res.writeHead(200, { "content-type": "image/png" });
          const chunk = Buffer.alloc(1024 * 1024);
          let n = 0;
          const pump = (): void => {
            while (n < 34) {
              n++;
              if (!res.write(chunk)) {
                res.once("drain", pump);
                return;
              }
            }
            res.end();
          };
          res.on("close", () => {});
          pump();
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        this.port = address !== null && typeof address === "object" ? address.port : 0;
        resolve();
      });
      this.server = server;
    });
  }

  stop(): Promise<void> {
    return new Promise<void>((resolve) => {
      const server = this.server;
      if (server === null) {
        resolve();
        return;
      }
      this.server = null;
      server.close(() => resolve());
    });
  }
}

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-images-remote-"));
  const folder = join(base, "folder");
  const home = join(base, "home");
  const png = readFileSync(join(process.cwd(), "light", "packages", "tui-image", "test", "fixtures", "paint.png"));
  const server = new TestServer(png);
  await server.start();
  const origin = "http://127.0.0.1:" + String(server.port);
  const w = await openLightcode({
    folder,
    plugins: { claude: { projects: join(base, "projects") } },
    before: async (app) => {
      await app.host.session.useStore(new Store(home));
    },
  });
  const c = w.host.conversation;
  const host = new RecordingHost(c);
  const pane = new ChatPane(host);
  const source = pane.source;
  const opened = host.opened;
  const root = new TRoot();
  mount(pane, root);
  let width = 80;
  const paint = (): void => {
    for (let i = 0; i < 3; i++) {
      frames.flush();
      layout(root, width, 30, DEFAULT_STYLE);
    }
  };
  const viewWidth = (): number => (pane.view.cols > 0 ? pane.view.cols : width);
  const linesNow = (): Line[] => {
    const w0 = viewWidth();
    source.prepare(w0);
    const out: Line[] = [];
    for (let i = 0; i < source.count(); i++) out.push(source.line(i, w0));
    return out;
  };
  const allText = (lines: Line[]): string => lines.map((l) => textOf(l)).join("\n");
  const reset = (): void => {
    c.reset();
    source.invalidate();
    pane.view.follow = true;
    pane.view.top = 0;
    pane.view.refresh();
  };
  let keySeq = 0;
  const reply = (text: string): void => {
    const key = "b" + String(++keySeq);
    applyEvents(c.model, c.info, [
      { type: "turn", text: "go" },
      { type: "block", key, kind: "text" },
      { type: "text", key, text },
      { type: "finish", key },
      { type: "end", status: "success", reason: "completed" },
    ]);
    c.changed();
    source.invalidate();
    pane.view.refresh();
  };
  const pressTarget = (target: string): boolean => {
    paint();
    const lines = linesNow();
    for (let i = 0; i < lines.length; i++)
      for (let col = 0; col < width; col++)
        if (targetAt(lines[i], col) === target) {
          pane.view.press(i, col);
          return true;
        }
    return false;
  };
  paint();

  {
    // Zero requests until a press: drawing, scrolling, resizing and redrawing request nothing.
    reset();
    const url = origin + "/pic.png";
    reply("![cat](" + url + ")\n\n" + Array.from({ length: 40 }, (_v, i) => "line " + String(i)).join("\n\n"));
    paint();
    const lines = linesNow();
    const placeholder = lines.find((l) => textOf(l).includes("[image: cat]"));
    ok("remote image draws a press-to-load placeholder", placeholder !== undefined && textOf(placeholder).includes("[image: cat] press to load from 127.0.0.1:" + String(server.port)));
    ok("the placeholder carries the URL target", placeholder !== undefined && [...Array(width).keys()].some((col) => targetAt(placeholder, col) === url));
    ok("the host is in the link color and the row is dim", placeholder !== undefined && placeholder.runs.some((r) => r.text.includes("127.0.0.1:" + String(server.port)) && r.fg === palette.link && r.dim));
    pane.view.scroll(5);
    paint();
    pane.view.scroll(-5);
    paint();
    width = 70;
    paint();
    width = 80;
    paint();
    source.invalidate();
    paint();
    frames.flush();
    ok("no request after drawing, scrolling, resizing and redrawing", (server.counts["/pic.png"] ?? 0) === 0);
    ok("the placeholder can be pressed", pressTarget(url));
    await until(() => (server.counts["/pic.png"] ?? 0) === 1);
    await until(() => linesNow().some((l) => l.image !== null && l.image.target === url));
    eq("one press makes one request", String(server.counts["/pic.png"] ?? 0), "1");
    paint();
    const shown = linesNow().filter((l) => l.image !== null && l.image.target === url);
    eq("the image then draws its rows", String(shown.length), "2");
    const remoteDir = join(home, "remote");
    const names = existsSync(remoteDir) ? readdirSync(remoteDir) : [];
    const file = names.length === 1 ? join(remoteDir, names[0]) : "";
    ok("the download is kept under the store with a hash name", file.length > 0 && /^[0-9a-f]{32}$/.test(names[0]) && existsSync(file));
    eq("the downloaded file is readable by its owner alone", String(file.length > 0 ? statSync(file).mode & 0o777 : 0), String(0o600));
    pane.view.scroll(3);
    paint();
    width = 72;
    paint();
    width = 80;
    paint();
    eq("redrawing after it loaded requests nothing more", String(server.counts["/pic.png"] ?? 0), "1");
    opened.length = 0;
    ok("the drawn remote image can be pressed too", pressTarget(url));
    eq("a press after it loaded opens the downloaded file", opened.join("|"), file);
    eq("and requests nothing", String(server.counts["/pic.png"] ?? 0), "1");
  }

  {
    // While downloading it says loading from the host.
    reset();
    const url = origin + "/slow.png";
    reply("![slow](" + url + ")");
    paint();
    linesNow();
    ok("the slow image starts as press to load", allText(linesNow()).includes("press to load from"));
    ok("the slow image is pressable", pressTarget(url));
    await until(() => allText(linesNow()).includes("loading from 127.0.0.1:" + String(server.port)));
    ok("while downloading it says loading from the host", allText(linesNow()).includes("[image: slow] loading from"));
    await until(() => linesNow().some((l) => l.image !== null && l.image.target === url));
    eq("it downloads once", String(server.counts["/slow.png"] ?? 0), "1");
  }

  {
    // A redirect to a file: address is refused.
    reset();
    const url = origin + "/to-file";
    reply("![bad](" + url + ")");
    paint();
    linesNow();
    ok("the redirect image is pressable", pressTarget(url));
    await until(() => allText(linesNow()).includes("a redirect to a non-http url"));
    ok("a redirect to file: is refused", allText(linesNow()).includes("[image: bad] · a redirect to a non-http url"));
  }

  {
    // More than three redirects is refused.
    reset();
    const url = origin + "/r0";
    reply("![loop](" + url + ")");
    paint();
    linesNow();
    ok("the redirect loop image is pressable", pressTarget(url));
    await until(() => allText(linesNow()).includes("too many redirects"));
    ok("more than three redirects is refused", allText(linesNow()).includes("[image: loop] · too many redirects"));
    eq("and the fourth hop is never requested", String(server.counts["/r4"] ?? 0), "0");
  }

  {
    // A body over the limit is stopped.
    reset();
    const url = origin + "/big";
    reply("![big](" + url + ")");
    paint();
    linesNow();
    ok("the big image is pressable", pressTarget(url));
    await until(() => allText(linesNow()).includes("too large"));
    ok("a body over the limit is stopped", allText(linesNow()).includes("[image: big] · too large"));
  }

  {
    // An answer that is not a success leaves no file behind.
    reset();
    const url = origin + "/nothing-here";
    reply("![gone](" + url + ")");
    paint();
    linesNow();
    ok("the missing remote image is pressable", pressTarget(url));
    await until(() => allText(linesNow()).includes("HTTP 404"));
    ok("it says the status", allText(linesNow()).includes("[image: gone] · HTTP 404"));
    eq("no partial download stays", readdirSync(join(home, "remote")).filter((n) => n.endsWith(".part")).join("|"), "");
  }

  {
    // Where a redirect may go: a public host cannot send the request into a private network.
    const pub = "https://example.com/a.png";
    eq("public to public", redirectRefusal(pub, "https://cdn.example.com/a.png"), "");
    for (const to of ["http://127.0.0.1/x", "http://localhost:80/x", "http://192.168.15.1/x", "http://10.0.0.1", "http://172.20.1.1/", "http://169.254.169.254/", "http://[::1]:8080/x", "http://[fd00::1]/", "http://2130706433/", "http://0x7f.1/", "http://router/"])
      eq("public to " + to, redirectRefusal(pub, to), "a redirect to a private address");
    eq("private to private", redirectRefusal("http://127.0.0.1:8000/a", "http://127.0.0.1:8000/b"), "");
    eq("credentials in the address", redirectRefusal(pub, "https://u:p@example.com/"), "a redirect to a bad url");
  }

  closeLightcode(w);
  await server.stop();
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
