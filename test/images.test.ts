// ffi: @lightstart/plugins/native/ffi.json
// Images in the chat, headless: a local image in a reply starts as a dim placeholder and draws as
// half-block rows once decoded (growing the turn's line count); a missing and a broken file say
// why; the visible top line stays put when an image above it arrives; a pasted image's rows sit
// under its prompt at most 12 rows tall; a press on a drawn or failed local image opens its path,
// a linked image follows its link; a tool result's image appears in the expanded call (its input's
// local file, or base64 written once to the pastes folder); and counting a resumed session's turns
// starts no image decode until a visible line asks for its turn.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEvents } from "@lightstart/harness/conversation/events.ts";
import { TOOL } from "@lightstart/harness/conversation/model.ts";
import { imageService } from "@lightstart/harness/services/images.ts";
import { CallSource } from "../src/code/call-source.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { Line } from "@lightstart/light/native/tui/lines.ts";
import { hrefAt, targetAt } from "@lightstart/tui/line-view.ts";
import { DEFAULT_STYLE, TRoot, frames, layout, mount } from "@lightstart/light/native/tui";
import { ChatPane } from "@lightstart/harness/chat/chat-pane.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { RecordingHost } from "./support/recording-host.ts";
import { until } from "./support/until.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const textOf = (l: Line, from = 0): string => {
  let s = "";
  for (let i = from; i < l.runs.length; i++) s += l.runs[i].text;
  return s.replace(/\s+$/, "");
};

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-images-"));
  const folder = join(base, "folder");
  const home = join(base, "home");
  mkdirSync(folder);
  mkdirSync(home);
  const fixture = join(process.cwd(), "light", "packages", "tui-image", "test", "fixtures", "paint.png");
  const pic = join(folder, "pic.png");
  copyFileSync(fixture, pic);
  writeFileSync(join(folder, "two words.png"), readFileSync(fixture));
  const fresh = join(folder, "fresh.png");
  copyFileSync(fixture, fresh);
  writeFileSync(join(folder, "broken.png"), "not an image\n");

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
  const urls = host.urls;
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
  paint();
  const linesNow = (): Line[] => {
    const w = viewWidth();
    source.prepare(w);
    const out: Line[] = [];
    for (let i = 0; i < source.count(); i++) out.push(source.line(i, w));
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

  {
    // A local image in a reply: placeholder first, then pixels, and the turn's line count grows.
    reset();
    reply("Here: ![cat](pic.png)");
    paint();
    const before = linesNow();
    ok("the reply draws a dim placeholder first", allText(before).includes("[image: cat]") && before.every((l) => l.image === null));
    const beforeCount = source.count();
    await until(() => {
      const lines = linesNow();
      return lines.some((l) => l.image !== null && l.image.target === "pic.png");
    });
    paint();
    const after = linesNow();
    eq("the turn's line count grows when the image arrives", String(source.count() - beforeCount), "1");
    const row = after.find((l) => l.image !== null && l.image.target === "pic.png");
    eq("the image rows carry its 2 pixels by 4 pixels and two cell rows", row === undefined || row.image === null ? "" : String(row.image.width) + "x" + String(row.image.height) + " rows=" + String(after.filter((l) => l.image !== null).length), "2x4 rows=2");
    // Pressing the drawn image opens its local file.
    opened.length = 0;
    ok("the drawn image row can be pressed", pressTarget("pic.png"));
    eq("the press opens the local file with openPath", opened.join("|"), pic);
  }

  {
    // A percent-encoded relative path resolves against the session's folder.
    reset();
    reply("![spaces](two%20words.png)");
    ok("the encoded path shows its placeholder", linesNow().some((l) => textOf(l).includes("[image: spaces]")));
    await until(() => linesNow().some((l) => l.image !== null && l.image.target === "two%20words.png"));
    opened.length = 0;
    ok("the decoded image is drawn and pressable", pressTarget("two%20words.png"));
    eq("pressing it opens the decoded path", opened.join("|"), join(folder, "two words.png"));
  }

  {
    // Missing and broken files say why.
    reset();
    reply("![missing](missing.png)\n\n![broken](broken.png)");
    await until(() => {
      const text = allText(linesNow());
      return text.includes("not found") && text.includes("not an image we read");
    });
    paint();
    const text = allText(linesNow());
    ok("a missing file says not found", text.includes("[image: missing] · not found"));
    ok("a broken file says not an image we read", text.includes("[image: broken] · not an image we read"));
    opened.length = 0;
    ok("a missing image can be pressed", pressTarget("missing.png"));
    eq("and opens nothing", opened.join("|"), "");
    ok("a picture the decoder does not read can be pressed", pressTarget("broken.png"));
    eq("and opens its file in the system's viewer", opened.join("|"), join(folder, "broken.png"));
  }

  {
    // Only a picture opens: a file of another kind named as an image does nothing.
    reset();
    writeFileSync(join(folder, "run.desktop"), "[Desktop Entry]\n");
    reply("![run](run.desktop)");
    await until(() => allText(linesNow()).includes("not an image we read"));
    opened.length = 0;
    ok("the row can be pressed", pressTarget("run.desktop"));
    eq("and the file is not handed to the system", opened.join("|"), "");
  }

  {
    // A file written again shows its new picture the next time it is drawn.
    const again = join(folder, "again.png");
    writeFileSync(again, "not yet\n");
    reset();
    reply("![again](again.png)");
    await until(() => allText(linesNow()).includes("not an image we read"));
    copyFileSync(fixture, again);
    reset();
    reply("![again](again.png)");
    await until(() => linesNow().some((l) => l.image !== null));
    ok("the picture the file holds now is drawn", linesNow().some((l) => l.image !== null && l.image.target === "again.png"));
  }

  {
    // The visible top line stays put when an image above it arrives.
    reset();
    reply("![cat](pic.png)\n\n" + Array.from({ length: 40 }, (_v, i) => "line " + String(i)).join("\n\n"));
    const bw = viewWidth();
    source.prepare(bw);
    const oldCount = source.count();
    pane.view.follow = false;
    pane.view.top = 15;
    paint();
    const cols = pane.view.cols > 0 ? pane.view.cols : width;
    const oldTop = textOf(source.line(pane.view.top, cols));
    await until(() => {
      paint();
      return source.count() > oldCount;
    });
    const newTop = textOf(source.line(pane.view.top, cols));
    eq("the first visible line stays on screen", newTop.trim(), oldTop.trim());
    eq("the view moved down by the new rows", String(pane.view.top), "16");
  }

  {
    // A pasted image's rows sit under its prompt, at most 12 rows tall.
    reset();
    const key = "b" + String(++keySeq);
    applyEvents(c.model, c.info, [
      { type: "turn", text: "look at [Image #1]", images: 1, imagePaths: [pic] },
      { type: "block", key, kind: "text" },
      { type: "text", key, text: "ok" },
      { type: "finish", key },
      { type: "end", status: "success", reason: "completed" },
    ]);
    c.changed();
    source.invalidate();
    pane.view.refresh();
    ok("the pasted image is under its prompt", linesNow().some((l) => l.image !== null || textOf(l).includes("[image:")));
    await until(() => linesNow().some((l) => l.image !== null && l.image.target === pic));
    const rows = linesNow().filter((l) => l.image !== null && l.image.target === pic);
    ok("the pasted image has rows and no more than 12", rows.length >= 1 && rows.length <= 12);
  }

  {
    // A linked image follows its link.
    reset();
    reply("[![cat](pic.png)](https://example.com/page)");
    await until(() => linesNow().some((l) => l.image !== null && l.image.target === "pic.png"));
    paint();
    const lines = linesNow();
    let found = false;
    for (let i = 0; i < lines.length && !found; i++)
      for (let col = 0; col < width; col++)
        if (hrefAt(lines[i], col) === "https://example.com/page" && targetAt(lines[i], col) === "pic.png") {
          urls.length = 0;
          opened.length = 0;
          pane.view.press(i, col);
          found = true;
          break;
        }
    ok("a linked image is a link and an image", found);
    eq("a press follows the link, not the file", urls.join("|") + "|" + String(opened.length), "https://example.com/page|0");
  }

  {
    // A tool result's local image file is drawn in the expanded call, not its one-line group.
    reset();
    applyEvents(c.model, c.info, [
      { type: "turn", text: "read it" },
      { type: "block", key: "call1", kind: "tool", id: "call1", name: "Read", category: "read", summary: "pic.png", paths: [pic] },
      { type: "input", key: "call1", input: { file_path: pic } },
      { type: "result", id: "call1", text: "", images: 1 },
      { type: "finish", key: "call1" },
      { type: "end", status: "success", reason: "completed" },
    ]);
    c.changed();
    source.invalidate();
    pane.view.refresh();
    const collapsed = linesNow();
    ok("the collapsed group shows no image rows", collapsed.every((l) => l.image === null));
    const call = c.model.tool("call1");
    eq("the call is a tool call", String(call !== null && call.kind === TOOL), "true");
    w.code.openCall("call1");
    const page = w.code.tabs.active().source;
    const callSource = page instanceof CallSource ? page : null;
    ok("the call's page in the code column is a call source", callSource !== null);
    const pageLines = (): Line[] => {
      if (callSource === null) return [];
      callSource.invalidate();
      callSource.prepare(width);
      const out: Line[] = [];
      for (let i = 0; i < callSource.count(); i++) out.push(callSource.line(i, width));
      return out;
    };
    await until(() => pageLines().some((l) => l.image !== null && l.image.target === pic));
    const expanded = pageLines().filter((l) => l.image !== null && l.image.target === pic);
    ok("the call's page draws the image rows", expanded.length >= 1);
  }

  {
    // Base64-only result data is written once to the pastes folder under a content hash.
    reset();
    const data = readFileSync(fixture).toString("base64");
    const events = (id: string): unknown[] => [
      { type: "turn", text: "mcp image" },
      { type: "block", key: id, kind: "tool", id, name: "Shot", category: "other", summary: "screenshot" },
      { type: "input", key: id, input: { query: "screen" } },
      { type: "result", id, text: "", images: 1, imageData: [{ mediaType: "image/png", data }] },
      { type: "finish", key: id },
      { type: "end", status: "success", reason: "completed" },
    ];
    applyEvents(c.model, c.info, events("mcp1"));
    c.changed();
    const first = c.model.tool("mcp1");
    const path = first !== null && first.result !== null && first.result.imagePaths.length === 1 ? first.result.imagePaths[0] : "";
    ok("the base64 tool image was written under pastes", path.startsWith(join(home, "pastes")) && existsSync(path));
    eq("the paste is readable by its owner alone", String(statSync(path).mode & 0o777), String(0o600));
    const name = path.slice(path.lastIndexOf("/") + 1);
    ok("its name is a content hash", /^[0-9a-f]{32}\.png$/.test(name));
    reset();
    applyEvents(c.model, c.info, events("mcp2"));
    const second = c.model.tool("mcp2");
    const again = second !== null && second.result !== null ? second.result.imagePaths[0] ?? "" : "";
    eq("the same content writes the same file once", again, path);
    const pastes = readdirSync(join(home, "pastes")).filter((n) => n.endsWith(".png"));
    eq("and leaves no twin in the pastes folder", String(pastes.length), "1");
  }

  {
    // A resumed session's hidden turns' images start no decode until a visible line asks.
    reset();
    for (let i = 0; i < 4; i++) {
      applyEvents(c.model, c.info, [
        { type: "turn", text: "turn " + String(i) },
        { type: "block", key: "m" + String(i), kind: "text" },
        { type: "text", key: "m" + String(i), text: "![fresh](fresh.png)" },
        { type: "finish", key: "m" + String(i) },
        { type: "end", status: "success", reason: "completed" },
      ]);
    }
    c.changed();
    source.invalidate();
    const svc = imageService();
    ok("the image service exists", svc !== null);
    const lw = viewWidth();
    source.prepare(lw);
    eq("counting the turns starts no decoders", String(svc === null ? -1 : svc.store.jobs.size), "0");
    source.line(0, lw);
    eq("a visible line asks for its turn's image only", String(svc === null ? -1 : svc.store.jobs.size), "1");
  }

  closeLightcode(w);
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
