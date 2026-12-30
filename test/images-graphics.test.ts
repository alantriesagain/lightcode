// ffi: @lightstart/plugins/native/ffi.json
// Images with kitty graphics: a Markdown image draws half blocks with graphics off, placeholder
// cells with graphics on, turning graphics on after the image drew asks the record again and
// redraws it once, and a record whose graphic was freed is asked again when it is drawn.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageService, ImageResolver } from "@lightstart/harness/services/images.ts";
import { renderMarkdown } from "@lightstart/tui-markdown/markdown.ts";
import { TerminalGraphics, placeholder, setTerminalGraphics } from "@lightstart/light/native/tui/graphics.ts";
import type { ImageGraphic } from "@lightstart/light/native/tui/graphics.ts";
import { Caret, Clip, DEFAULT_STYLE, Line, LineSource, LineView, Screen, TRoot, TRUECOLOR_FLAG, View, diffScreens, frames, html, layout, mount, paint } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "./support/until.ts";

class ImageRows extends LineSource {
  lines: Line[] = [];

  count(): number {
    return this.lines.length;
  }

  line(index: number, _width: number): Line {
    return index >= 0 && index < this.lines.length ? this.lines[index] : new Line();
  }
}

class Sheet extends View {
  readonly view = new LineView();
  readonly rows = new ImageRows();

  constructor() {
    super();
    this.box.flex = 1;
    this.view.fit = true;
    this.view.setSource(this.rows);
  }

  override render(): unknown {
    return html`<div flex=1>${this.view}</div>`;
  }
}

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-images-graphics-"));
  const folder = join(base, "folder");
  mkdirSync(folder);
  const fixture = join(process.cwd(), "light", "packages", "tui-image", "test", "fixtures", "paint.png");
  copyFileSync(fixture, join(folder, "pic.png"));
  const writes: string[] = [];
  const g = new TerminalGraphics((s) => writes.push(s));
  setTerminalGraphics(g);
  const service = new ImageService(base, [join(process.cwd(), "light", "packages", "tui-image", "native", "out", "image-host")]);
  const resolver = new ImageResolver(service);
  resolver.folder = folder;
  const sheet = new Sheet();
  const root = new TRoot();
  mount(sheet, root);
  const width = 40;
  let changes = 0;
  const build = (): void => {
    sheet.rows.lines = renderMarkdown("![cat](pic.png)", width, [], "", [], resolver);
    sheet.view.refresh();
  };
  resolver.onChange = () => {
    changes++;
    build();
  };
  const paintScreen = (): Screen => {
    for (let i = 0; i < 3; i++) {
      frames.flush();
      layout(root, width, 10, DEFAULT_STYLE);
    }
    const screen = new Screen(width, 10);
    paint(root, screen, new Clip(0, 0, width, 10), DEFAULT_STYLE, new Caret(), null);
    return screen;
  };
  const graphicOf = (): ImageGraphic | null => {
    for (const l of sheet.rows.lines) if (l.image !== null && l.image.graphic !== null) return l.image.graphic;
    return null;
  };

  build();
  paintScreen();
  await until(() => sheet.rows.lines.some((l) => l.image !== null));
  const off = paintScreen();
  eq("with graphics off the Markdown image draws half blocks", off.rowText(0, 0, 2) + "|" + off.rowText(1, 0, 2), "▀▀|▀▀");
  ok("with graphics off the line image carries no graphic", sheet.rows.lines.every((l) => l.image === null || l.image.graphic === null));
  const changesOff = changes;

  g.reportQuery(true);
  g.reportCellSize(1, 2);
  await until(() => {
    const img = graphicOf();
    return img !== null && img.ready;
  });
  const onGraphic = graphicOf();
  ok("turning graphics on re-asks the record and it gets a ready graphic", onGraphic !== null && onGraphic.ready);
  eq("turning graphics on fires the watcher once", String(changes - changesOff), "1");
  const on = paintScreen();
  eq("with graphics on the Markdown image draws placeholder cells as spaces", on.rowText(0, 0, 2) + "|" + on.rowText(1, 0, 2), "  |  ");
  eq("the placeholder fg carries the image id", String(on.styleAt(0).fg), String(TRUECOLOR_FLAG | (onGraphic === null ? 0 : onGraphic.id)));
  const out = diffScreens(new Screen(width, 10), on);
  ok("the placeholder cells carry their row and column marks", out.includes(placeholder(0, 0)) && out.includes(placeholder(0, 1)) && out.includes(placeholder(1, 0)) && out.includes(placeholder(1, 1)));
  ok("the graphic was sent as a virtual placement", writes.some((w) => w.includes("a=T,U=1")));
  ok("screen text holds no private placeholder characters", !on.text().includes("\u{10EEEE}"));

  if (onGraphic !== null) g.free(onGraphic);
  eq("freeing the graphic marks it not ready", String(onGraphic === null ? false : onGraphic.ready), "false");
  const changesFreed = changes;
  build();
  paintScreen();
  await until(() => {
    const img = graphicOf();
    return img !== null && img.ready && img.id !== (onGraphic === null ? 0 : onGraphic.id);
  });
  const again = graphicOf();
  ok("a freed graphic is asked again when drawn", again !== null && again.ready && again.id !== (onGraphic === null ? 0 : onGraphic.id));
  ok("and the watcher fires once for the new graphic", changes > changesFreed);
  setTerminalGraphics(null);
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
