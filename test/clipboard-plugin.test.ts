// ffi: @lightstart/plugins/native/ffi.json
// The clipboard plugin (plugins/clipboard/index.ts): /clipboard pastes the newest copy into the
// composer after the command line is cleared, /clipboard 2 the second, its completions list the
// copies by number with their first line and size and filter by a number or a text, an empty
// history or a number past it is told, and switched off the plugin adds no command.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { DEFAULT_STYLE, frames, KeyEvent, layout, mount, setValue, TRoot, unmount } from "@lightstart/light/native/tui";
import { TEXT } from "@lightstart/harness/conversation/model.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-clipboard-plugin-"));
  const root = new TRoot();
  const w = await openLightcode({ folder });
  w.shell.resize(160);
  mount(w.shell, root);
  await w.host.session.load(w.host.folder, w.host.hooks);
  frames.flush();
  layout(root, 160, 30, DEFAULT_STYLE);
  const input = w.chat.pane.input;
  const screen = w.host.screen;
  screen.focus("chat");
  screen.clipboard.mode = "osc52";
  screen.clipboard.onWrite = (_text: string) => {};

  screen.copy("alpha");
  screen.copy("beta\ngamma");
  screen.copy("delta");

  const command = w.host.kernel.commands.find("/clipboard");
  if (command === null || command.onComplete === null) {
    ok("the clipboard plugin mounted its /clipboard command", false);
    done();
    return;
  }
  const complete = command.onComplete;
  const shown = (arg: string): string => complete(arg).map((s) => s.value + "|" + s.label + "|" + s.detail).join(" ");

  eq("no argument: every copy, newest first", shown(""), "1|delta|5 characters 2|beta|2 lines 3|alpha|5 characters");
  eq("a number filters to that entry", shown("2"), "2|beta|2 lines");
  eq("a text filters by case-insensitive containment", shown("ALP"), "3|alpha|5 characters");
  eq("nothing matching lists nothing", shown("9"), "");

  const enter = (text: string): void => {
    setValue(input, text);
    w.shell.handleKey(new KeyEvent("enter", "", false, false, false));
  };
  enter("/clipboard 2");
  eq("the second copy stays in the composer after Enter cleared the command line", JSON.stringify(input.lines) + " " + screen.clipboardHistory()[0], '["beta","gamma"] beta\ngamma');

  setValue(input, "");
  w.host.roles.chat.submit("/clipboard");
  eq("no argument: the newest copy, now the one just pasted", JSON.stringify(input.lines), '["beta","gamma"]');

  enter("/clipboard 3");
  eq("numbers follow the history as it moves", input.value(), "alpha");

  setValue(input, "");
  w.host.roles.chat.submit("/clipboard 7");
  eq("a number past the history is told", screen.message.peek(), "no copy 7: 3 in the history");

  // /copy copies a reply as Markdown, /copy <n> the nth newest, completing replies like /clipboard.
  const model = w.host.conversation.model;
  model.openTurn("q1", 0, true);
  model.block("", "r1", TEXT, "", "", "first *reply*");
  model.closeTurn(null);
  model.openTurn("q2", 0, true);
  model.block("", "r2", TEXT, "", "", "second reply\nmore");
  model.closeTurn(null);
  const copyCommand = w.host.kernel.commands.find("/copy");
  if (copyCommand === null || copyCommand.onComplete === null) {
    ok("the clipboard plugin mounted its /copy command", false);
    done();
    return;
  }
  const shownCopy = (arg: string): string => copyCommand.onComplete === null ? "" : copyCommand.onComplete(arg).map((s) => s.value + "|" + s.label + "|" + s.detail).join(" ");
  eq("completions list the replies newest first with first line and size", shownCopy(""), "1|second reply|2 lines 2|first *reply*|13 characters");
  eq("a text filters the replies", shownCopy("FIRST"), "2|first *reply*|13 characters");
  w.host.roles.chat.submit("/copy");
  eq("/copy copies the latest reply and says so", screen.clipboardHistory()[0] + "|" + screen.message.peek(), "second reply\nmore|copied the reply as Markdown");
  w.host.roles.chat.submit("/copy 2");
  eq("/copy <n> copies the nth newest reply", screen.clipboardHistory()[0], "first *reply*");

  unmount(w.shell);
  closeLightcode(w);

  const empty = mkdtempSync(join(tmpdir(), "lightcode-clipboard-empty-"));
  const w2 = await openLightcode({ folder: empty });
  w2.host.roles.chat.submit("/clipboard");
  eq("an empty history says so", w2.host.screen.message.peek(), "nothing copied yet");
  w2.host.roles.chat.submit("/copy");
  eq("/copy with no replies says so", w2.host.screen.message.peek(), "no reply to copy yet");
  closeLightcode(w2);
  rmSync(empty, { recursive: true, force: true });

  const off = mkdtempSync(join(tmpdir(), "lightcode-clipboard-off-"));
  const w3 = await openLightcode({ folder: off, plugins: JSON.parse('{"clipboard": false}') });
  ok("switched off: the plugin is not running and its command is gone", !w3.host.kernel.has("clipboard") && w3.host.kernel.commands.find("/clipboard") === null);
  closeLightcode(w3);

  rmSync(folder, { recursive: true, force: true });
  rmSync(off, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
