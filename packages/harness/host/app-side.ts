// What the Lightcode app (a phone through the hub) does with this session beside its transcript:
// completes what is typed, runs the commands offered in the app, lists the sheet's rows (settings,
// pages, actions) and reads a page's rows and what one opens to. It all comes from what the plugins
// say of themselves (a command's `app`, a panel's `app`), so a plugin reaches the app by saying so.
import { Commands, Suggestion } from "@lightstart/kernel/commands.ts";
import { errorMessage, parseJson, recordOf, str, listOf } from "@lightstart/lib/json.ts";
import { graphemes } from "@lightstart/light/native/tui";
import { findSuggestions } from "../chat/suggest.ts";
import type { Conversation } from "../conversation/conversation.ts";
import { capRowText, rowsOfCall } from "../conversation/rows.ts";
import { AppItem, AppNode, AppOffer, AppOffers, AppRows, CommandAnswer } from "../hub/protocol.ts";
import type { ScreenController } from "../screen/screen.ts";
import type { Panel } from "../screen/contributions.ts";

const PATHS_MAX = 20;
const SUGGESTIONS_MAX = 100;
const NODES_MAX = 500;
const PAGE_TEXT_MAX = 128000;
/** How long a plugin gets to answer a page. */
const PAGE_MS = 8000;

/** `p`, or `late` once `ms` passed. */
const within = (p: Promise<string>, ms: number, late: string): Promise<string> =>
  new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(late)), ms);
    p.then(
      (text: string) => {
        clearTimeout(timer);
        resolve(text);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(late));
      },
    );
  });

export class AppSide {
  private readonly commands: Commands;
  private readonly screen: ScreenController;
  private readonly conversation: Conversation;
  private readonly paths: () => string[];

  constructor(commands: Commands, screen: ScreenController, conversation: Conversation, paths: () => string[]) {
    this.commands = commands;
    this.screen = screen;
    this.conversation = conversation;
    this.paths = paths;
  }

  /** What the composer's strip would list for `text`: the app's commands' names or values, else the paths matching its last `@token`. */
  suggest(text: string): Suggestion[] {
    const lines = text.split("\n");
    const row = lines.length - 1;
    const found = findSuggestions(lines, row, graphemes(lines[row] ?? "").length, this.commands, this.paths(), true, PATHS_MAX);
    return found.items.slice(0, SUGGESTIONS_MAX);
  }

  /**
   * Run `text` as the composer would: one of the app's commands, answering what it told the status
   * bar (a setting without a value answers the one it has), and any other `/name` sent to the agent,
   * whose own commands start the same way.
   */
  run(text: string): CommandAnswer {
    const answer = new CommandAnswer();
    const space = text.indexOf(" ");
    const name = space > 0 ? text.slice(0, space) : text;
    const command = this.commands.find(name);
    if (command === null) {
      answer.why = this.conversation.send(text, [], "");
      answer.ok = answer.why.length === 0;
      return answer;
    }
    const app = command.app;
    if (app === null) {
      answer.why = name + " works in its window only";
      return answer;
    }
    answer.ok = true;
    const value = app.onValue;
    if (value !== null && text.slice(name.length).trim().length === 0) answer.said = name.slice(1) + ": " + value();
    else
      answer.said = this.screen.hear(() => {
        this.commands.run(text);
      });
    return answer;
  }

  /** The rows of the session's sheet: the commands with a title (settings and actions, by their order) and the panels shown as pages. */
  offers(): AppOffers {
    const out = new AppOffers();
    const all = this.commands.all();
    all.sort((a, b) => (a.app !== null ? a.app.order : 0) - (b.app !== null ? b.app.order : 0));
    for (const c of all) {
      const app = c.app;
      if (app === null || app.title.length === 0) continue;
      const offer = new AppOffer();
      offer.id = c.name;
      offer.title = app.title;
      const value = app.onValue;
      if (value !== null) {
        offer.value = value();
        out.settings.push(offer);
      } else {
        offer.detail = c.help;
        offer.confirm = app.confirm;
        out.actions.push(offer);
      }
    }
    for (const p of this.screen.panels) {
      if (!p.inApp) continue;
      const offer = new AppOffer();
      offer.id = p.id;
      offer.title = p.title;
      offer.value = p.badge().map((r) => r.text).join("").trim();
      offer.detail = p.appInfo();
      out.pages.push(offer);
    }
    return out;
  }

  private page(id: string): Panel | null {
    for (const p of this.screen.panels) if (p.id === id && p.inApp) return p;
    return null;
  }

  /** Page `id`'s rows under `parent` ("" for the first ones). */
  async rows(id: string, parent: string): Promise<AppRows> {
    const out = new AppRows();
    const panel = this.page(id);
    if (panel === null) {
      out.why = "no page " + id;
      return out;
    }
    try {
      const answer = parseJson(await within(panel.appNodes(parent), PAGE_MS, panel.title + " did not answer"));
      for (const v of listOf(answer)) {
        const node = AppNode.of(v);
        if (node !== null && out.nodes.length < NODES_MAX) out.nodes.push(node);
      }
      out.title = panel.title;
      out.info = panel.appInfo();
      out.ok = true;
    } catch (err) {
      out.why = errorMessage(err, panel.title + " did not answer");
    }
    return out;
  }

  /** What row `row` of page `id` opens to; a subagent's steps come as transcript rows. */
  async open(id: string, row: string): Promise<AppItem> {
    const out = new AppItem();
    const panel = this.page(id);
    if (panel === null) {
      out.why = "no page " + id;
      return out;
    }
    try {
      const page = recordOf(parseJson(await within(panel.appOpen(row), PAGE_MS, panel.title + " did not answer")));
      if (page === null) {
        out.why = "nothing to show";
        return out;
      }
      out.title = str(page["title"]);
      out.detail = str(page["detail"]);
      out.kind = str(page["kind"]);
      if (out.kind === "agent") {
        const call = this.conversation.model.tool(str(page["text"]));
        if (call === null) {
          out.why = "that subagent is not in this session";
          return out;
        }
        if (call.children.length === 0) this.conversation.loadSubagent(call);
        out.rows = rowsOfCall(this.conversation.model, call);
      } else out.text = capRowText(str(page["text"]), PAGE_TEXT_MAX);
      out.ok = true;
    } catch (err) {
      out.why = errorMessage(err, panel.title + " did not answer");
    }
    return out;
  }
}
