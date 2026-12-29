// ffi: @lightstart/plugins/native/ffi.json
// The chat's composer, in the app: Ctrl+K kills to the line's end and puts what it killed on the
// clipboard (here OSC 52, captured), and at a line's end joins the next without copying anything.
// Alt+←/→ (and Alt+b, Alt+f) move by a word, punctuation between words, across a line's end;
// Ctrl+D deletes forward, at a line's end joining the next. Ctrl+C clears the message and quits only
// when it is empty; Ctrl+←/→ move by a word while there is text and switch columns when there is
// none; Ctrl+Backspace deletes the word before.
// ↑ and ↓ walk the messages written in the folder (kept in its .lightcode/history.jsonl), the draft
// coming back after the newest; on a message of several lines they move between its lines first;
// typing over a recalled message makes it the draft; the @ strip's ↑↓ come first while it shows. A
// command typed lists the commands its name starts, Enter takes one; then its argument's values
// (Claude Code's models: the one it runs on, then the config's), and Enter runs it with the one chosen.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachImages, chipImages } from "@lightstart/harness/conversation/attach.ts";
import { osc52 } from "@lightstart/tui/clipboard.ts";
import { ChatHost } from "@lightstart/harness/chat/host.ts";
import { ChatTarget, ToolsTarget } from "@lightstart/harness/chat/roles.ts";
import { Composer } from "@lightstart/harness/chat/composer.ts";
import { Conversation } from "@lightstart/harness/conversation/conversation.ts";
import { PromptHistory } from "@lightstart/harness/conversation/history.ts";
import { ScreenController } from "@lightstart/harness/screen/screen.ts";
import { Kernel } from "@lightstart/kernel/kernel.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { projectOf } from "@lightstart/harness/services/projects.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { DEFAULT_STYLE, frames, KeyEvent, layout, mount, setValue, TInput, TRoot, unmount } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";

/** A key as the terminal delivers it: the shell's actions, the composer's editing among them. */
const key = (w: Lightcode, name: string, text: string, ctrl: boolean, alt = false): void => {
  w.shell.handleKey(new KeyEvent(name, text, ctrl, alt, false));
};

/** A chat host whose clipboard is whatever a test says: an image path, some text, or neither. */
class PasteHost extends ChatHost {
  image = "";
  text = "";
  readonly kernelController = new Kernel();
  readonly screenController = new ScreenController(this.kernelController, "chat");
  readonly conversation = new Conversation("");

  override current(): Conversation {
    return this.conversation;
  }

  override viewer(): Conversation | null {
    return null;
  }

  override screen(): ScreenController {
    return this.screenController;
  }

  override kernel(): Kernel {
    return this.kernelController;
  }

  override chat(): ChatTarget {
    return new ChatTarget();
  }

  override tools(): ToolsTarget {
    return new ToolsTarget();
  }

  override openCall(_id: string): void {}

  override paths(): string[] {
    return [];
  }

  override history(): PromptHistory {
    return new PromptHistory("");
  }

  override openPath(_path: string): void {}

  override openUrl(_url: string): void {}

  override openFile(_path: string, _line: number): void {}

  override pasteImage(): string {
    return this.image;
  }

  override pasteText(): string {
    return this.text;
  }
}

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-composer-"));
  writeFileSync(join(folder, "alpha.txt"), "a\n");
  const home = mkdtempSync(join(tmpdir(), "lightcode-composer-home-"));
  const recordsRoot = mkdtempSync(join(tmpdir(), "lightcode-composer-records-"));
  const w = await openLightcode({ folder, recordsRoot });
  await w.host.session.useStore(new Store(home));
  const root = new TRoot();
  w.shell.resize(160);
  mount(w.shell, root);
  await w.host.session.load(w.host.folder, w.host.hooks);
  frames.flush();
  layout(root, 160, 30, DEFAULT_STYLE);
  const copied: string[] = [];
  w.host.screen.clipboard.mode = "osc52";
  w.host.screen.clipboard.onWrite = (text: string) => copied.push(text);
  const input = w.chat.pane.input;
  w.host.screen.focus("chat");

  setValue(input, "first line\nsecond");
  input.row = 0;
  input.col = 5;
  key(w, "char", "k", true);
  eq("Ctrl+K kills to the line's end", JSON.stringify(input.lines), '["first","second"]');
  eq("and puts it on the clipboard", copied.join("|"), osc52(" line"));
  key(w, "char", "k", true);
  eq("at the line's end it joins the next, copying nothing", JSON.stringify(input.lines) + " " + String(copied.length), '["firstsecond"] 1');

  setValue(input, "git commit -m fix_bug\nnext");
  input.row = 0;
  input.col = 21;
  const at: string[] = [];
  for (const k of ["left", "left", "left", "right", "right"]) {
    key(w, k, "", false, true);
    at.push(String(input.row) + ":" + String(input.col));
  }
  eq("Alt+←/→ move by a word, punctuation between words", at.join(" "), "0:14 0:12 0:4 0:10 0:13");
  key(w, "char", "b", false, true);
  key(w, "char", "b", false, true);
  key(w, "char", "f", false, true);
  eq("and Alt+b, Alt+f", String(input.row) + ":" + String(input.col), "0:10");
  input.col = 21;
  key(w, "right", "", false, true);
  eq("across a line's end", String(input.row) + ":" + String(input.col), "1:0");
  input.row = 0;
  input.col = 10;
  key(w, "char", "d", true);
  eq("Ctrl+D deletes forward", input.lines[0], "git commit-m fix_bug");
  input.col = 20;
  key(w, "char", "d", true);
  eq("at a line's end it joins the next", JSON.stringify(input.lines), '["git commit-m fix_bugnext"]');

  // Messages written: local commands, so nothing starts Claude.
  const send = (text: string): void => {
    setValue(input, text);
    key(w, "enter", "", false);
    frames.flush();
  };
  for (const text of ["/effort low", "/effort max", "/help"]) send(text);
  const log = join(recordsRoot, "projects", projectOf(folder).id, "history.jsonl");
  eq("kept in the project's records history, ignored by git", String(existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0) + " " + String(existsSync(join(folder, ".lightcode", ".gitignore"))), "3 true");
  setValue(input, "my draft");
  const walk: string[] = [];
  for (const k of ["up", "up", "up", "up", "down", "down", "down"]) {
    key(w, k, "", false);
    walk.push(input.value());
  }
  eq("↑ walks back, stops at the oldest; ↓ comes forward to the draft", walk.join(" | "), "/help | /effort max | /effort low | /effort low | /effort max | /help | my draft");
  setValue(input, "one\ntwo");
  key(w, "up", "", false);
  eq("on a message of several lines ↑ moves up a line first", String(input.row) + " " + input.value(), "0 one\ntwo");
  key(w, "up", "", false);
  eq("then walks", input.value(), "/help");
  key(w, "char", "!", false);
  frames.flush();
  key(w, "down", "", false);
  eq("typing over a recalled message makes it the draft", input.value(), "/help!");
  setValue(input, "look at @alp");
  frames.flush();
  const before = input.value();
  key(w, "up", "", false);
  eq("the @ strip's ↑ comes first while it shows", String(w.chat.pane.strip.visible) + " " + input.value(), "true " + before);

  const listed = (): string => w.chat.pane.strip.items.peek().map((s) => s.value + (s.detail.length > 0 ? " (" + s.detail + ")" : "")).join(",");
  setValue(input, "/mo");
  frames.flush();
  eq("a command's name as it is typed: the commands it starts", w.chat.pane.strip.items.peek().map((s) => s.value).join(","), "/mode,/model");
  key(w, "down", "", false);
  frames.flush();
  key(w, "enter", "", false);
  frames.flush();
  eq("Enter takes it and waits for its value, listing them", input.value() + "|" + listed(), "/model |opus[1m] (now),fable[1m] (F5)");
  setValue(input, "/model fa");
  frames.flush();
  eq("typing narrows them", listed(), "fable[1m] (F5)");
  key(w, "enter", "", false);
  frames.flush();
  eq("Enter runs it with the one chosen", w.host.conversation.modelName + "|" + input.value(), "fable[1m]|");
  setValue(input, "/effort h");
  frames.flush();
  key(w, "enter", "", false);
  eq("an effort the same way", w.host.conversation.effort, "high");

  let quits = 0;
  w.host.onQuit = () => {
    quits++;
  };
  setValue(input, "a message half written");
  key(w, "char", "c", true);
  eq("Ctrl+C with text clears the message and does not quit", input.value() + " " + String(quits), " 0");
  key(w, "char", "_", true);
  eq("the clear undoes", input.value(), "a message half written");
  setValue(input, "");
  key(w, "char", "c", true);
  eq("Ctrl+C with the message empty asks again", w.host.screen.message.peek() + " " + String(quits), "Ctrl+C again to quit 0");
  key(w, "f1", "", false);
  key(w, "char", "c", true);
  eq("another key before the second press starts over", w.host.screen.message.peek() + " " + String(quits), "Ctrl+C again to quit 0");
  key(w, "char", "c", true);
  eq("a second press within 2 s quits", String(quits), "1");

  key(w, "f1", "", false);
  w.host.conversation.model.running = true;
  key(w, "char", "c", true);
  eq("a running turn's first Ctrl+C interrupts, not quits", w.host.screen.message.peek() + " " + String(quits), "interrupted; Ctrl+C again to quit 1");
  w.host.conversation.model.running = false;

  copied.length = 0;
  process.env["LIGHTCODE_IN_HOME"] = "1";
  key(w, "f1", "", false);
  key(w, "char", "c", true);
  eq("inside home the first Ctrl+C asks before closing home", w.host.screen.message.peek(), "Ctrl+C again to close home (the sessions keep running)");
  const quitsBefore = quits;
  key(w, "char", "c", true);
  eq("the second writes home's quit and leaves the session running", copied.join("|") + " " + String(quits === quitsBefore), "\x1b]7737;quit\x07 true");
  delete process.env["LIGHTCODE_IN_HOME"];

  setValue(input, "alpha beta gamma");
  input.col = 16;
  key(w, "left", "", true);
  key(w, "left", "", true);
  eq("Ctrl+← with text moves by a word, the column stays", String(input.col) + " " + w.host.screen.active.peek(), "6 chat");
  key(w, "right", "", true);
  ok("Ctrl+→ too", input.col > 6 && input.col <= 11);
  setValue(input, "");
  key(w, "right", "", true);
  eq("Ctrl+→ with the message empty switches columns", w.host.screen.active.peek() === "chat" ? "stayed" : "moved", "moved");
  w.host.screen.focus("chat");
  setValue(input, "remove the last word");
  key(w, "backspace", "", true);
  eq("Ctrl+Backspace deletes the word before", input.value(), "remove the last ");

  // A pasted image path becomes a chip while composing; the reference goes back in when it is sent.
  const shot = join(folder, "shot.png");
  writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  setValue(input, "");
  key(w, "paste", shot, false);
  eq("a pasted path becomes an [Image #N] chip", input.value(), "[Image #1]");
  const expanded = w.chat.pane.composer.expand(input.value());
  eq("and goes back to its path on send", expanded, shot);
  const attached = attachImages(expanded + " look", folder);
  eq("so the send attaches it", String(attached.images.length) + " " + attached.text, "1 [Image #1] look");
  const spaced = join(folder, "a copied shot.png");
  writeFileSync(spaced, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  setValue(input, "");
  key(w, "paste", spaced, false);
  eq("a copied path with spaces becomes a chip too", input.value(), "[Image #2]");
  const quoted = w.chat.pane.composer.expand(input.value());
  eq("a spaced path is quoted on send, so it reads as one reference", quoted, "'" + spaced + "'");
  const beside = attachImages("what is this " + quoted, folder);
  eq("so the image attaches beside other text", String(beside.images.length) + " " + beside.text, "1 what is this [Image #1]");
  const code = join(folder, "code.ts");
  writeFileSync(code, "const x = 1;\n");
  setValue(input, "");
  key(w, "paste", code, false);
  eq("a pasted non-image becomes a [File #N] chip", input.value(), "[File #1]");
  eq("and goes back to its path on send", w.chat.pane.composer.expand(input.value()), code);

  // Ctrl+V over a host that says what the clipboard holds, without a real clipboard.
  const fake = new PasteHost();
  const clipInput = new TInput("textarea");
  const clipComposer = new Composer(clipInput);
  clipComposer.addActions(fake, "test");
  const press = (name: string, text: string, ctrl: boolean): string => fake.kernelController.keys.dispatch(new KeyEvent(name, text, ctrl, false, false), ["input"]);
  const clipShot = join(folder, "clip.png");
  writeFileSync(clipShot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fake.image = clipShot;
  press("char", "v", true);
  eq("Ctrl+V pastes the clipboard's image as an [Image #N] chip", clipInput.value(), "[Image #1]");
  eq("and expands back to its file", clipComposer.expand(clipInput.value()), clipShot);
  setValue(clipInput, "");
  fake.image = "";
  fake.text = "text from the clipboard";
  press("char", "v", true);
  eq("Ctrl+V with no image pastes the clipboard's text", clipInput.value(), "text from the clipboard");
  setValue(clipInput, "");
  fake.text = "";
  const took = press("char", "v", true);
  eq("Ctrl+V with neither image nor text does nothing", clipInput.value() + "|" + took, "|");
  fake.image = clipShot;
  fake.kernelController.keys.dispatch(new KeyEvent("paste", "", false, false, false), ["input"]);
  eq("an empty terminal paste takes the clipboard's image", clipInput.value(), "[Image #2]");

  // Two images pasted one after the other stay apart, and are both sent.
  const sent = (text: string): string => {
    const a = attachImages(clipComposer.expand(text), folder);
    return a.error.length > 0 ? a.error : String(a.images.length) + " " + a.text;
  };
  const clipSecond = join(folder, "second.png");
  writeFileSync(clipSecond, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fake.image = clipSecond;
  press("char", "v", true);
  eq("a second image is pasted a space from the first", clipInput.value(), "[Image #2] [Image #3]");
  eq("the two alone are sent as two images", sent(clipInput.value()), "2 [Image #1] [Image #2]");
  eq("with text after them too", sent(clipInput.value() + " compare"), "2 [Image #1] [Image #2] compare");
  eq("with no space between them", sent("[Image #2][Image #3]"), "2 [Image #1][Image #2]");
  eq("and touching words", sent("see[Image #2]and ([Image #3])."), "2 see[Image #1]and ([Image #2]).");
  eq("a quoted reference leaves the others of its line", sent("[Image #2]x " + clipSecond), "2 [Image #1]x [Image #2]");
  setValue(clipInput, "look");
  clipInput.col = 0;
  press("char", "v", true);
  eq("an image pasted before a word is a space from it", clipInput.value(), "[Image #4] look");
  setValue(clipInput, "it's (");
  clipInput.col = 6;
  press("char", "v", true);
  eq("one after a bracket touches it", clipInput.value(), "it's ([Image #5]");
  eq("and is sent beside an apostrophe", sent(clipInput.value() + ")"), "1 it's ([Image #1])");
  const owned = join(folder, "alan's shot.png");
  writeFileSync(owned, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fake.image = owned;
  setValue(clipInput, "");
  press("char", "v", true);
  eq("a path with an apostrophe and a space is sent", sent(clipInput.value()), "1 [Image #1]");
  eq("two paths dropped on one line are two", chipImages(clipShot + " " + clipSecond, () => 1), "[Image #1] [Image #1]");

  unmount(w.shell);
  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exit(1);
});
