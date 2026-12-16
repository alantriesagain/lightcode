// The plugin API's `code` calls (and mounting the code column through `widgets.code`), answered
// for the runtime (runtime.ts dispatches by namespace): the code column's pages and views.
import { PreludePart } from "@lightstart/plugins/prelude.ts";
import type { JsRuntime } from "../runtime/runtime.ts";
import { HostAnswer } from "@lightstart/plugins/engine.ts";
import { str, num, json, answer, answerText, objectText, refuse, commitOf } from "../kit/api/values.ts";
import { JsRows, MarkdownRows } from "../runtime/views.ts";

/** A code view's key in the runtime's table: the plugin's id and the view's. */
const viewKey = (owner: string, id: string): string => owner + "\n" + id;

/** Plugin call `name` with its arguments `a`, answered; null for a call of another namespace. */
export const answerCode = (rt: JsRuntime, name: string, a: unknown[]): HostAnswer | null => {
  const h = rt.host;
  switch (name) {
    case "code.open":
      h.roles.code.open(str(a[0]));
      return answer(null);
    case "widgets.code": {
      // The code widget as plugin `owner`'s column; its wrap switch reported to `onWrap`.
      const widget = rt.code;
      if (widget === null) return refuse("widgets.code: no code widget in rt build");
      const owner = str(a[0]);
      const onWrap = num(a[3]);
      const l = rt.life(owner);
      widget.mount(owner, str(a[1]), num(a[2]));
      widget.pane.onWrap =
        onWrap >= 0
          ? () => {
              if (rt.alive(l)) rt.invoke(owner, onWrap, "[" + json(widget.pane.wrap.peek()) + "]");
            }
          : null;
      return answer(null);
    }
    case "code.openAgent":
      h.roles.code.openAgent(str(a[0]));
      return answer(null);
    case "code.openCall":
      h.roles.code.openCall(str(a[0]));
      return answer(null);
    case "code.inAgent":
      return answer(h.roles.code.inAgent());
    case "code.closeTab":
      return answer(h.roles.code.closeTab());
    case "code.activeTab": {
      // The tab shown: its id (the call id for a subagent or call tab), what it is, and its short title.
      const tab = h.roles.code.activeTab();
      return answerText(objectText(["id", "kind", "title"], [json(tab.id), json(tab.kind), json(tab.title)]));
    }
    case "code.view": {
      // A view plugin `owner` draws in the code column: its rows come from the plugin as a tab's do; shown with code.show.
      const owner = str(a[0]);
      const rows = new JsRows(rt, owner, num(a[2]), num(a[3]));
      rt.views.setCodeView(viewKey(owner, str(a[1])), rows);
      return answer(null);
    }
    case "code.show": {
      const owner = str(a[0]);
      const rows = rt.views.codeView(viewKey(owner, str(a[1])));
      if (rows === null) return refuse("no such view: " + str(a[1]));
      const pressFn = num(a[3]);
      rows.invalidate();
      h.roles.code.openView(rows, str(a[2]), pressFn >= 0 ? (row: number) => { rt.invoke(owner, pressFn, JSON.stringify([row])); } : null);
      return answer(null);
    }
    case "code.markdown":
      // A text rendered as the chat renders markdown, in place of the file, under a title.
      h.roles.code.openView(new MarkdownRows(str(a[1])), str(a[0]), null);
      return answer(null);
    case "code.refresh": {
      const rows = rt.views.codeView(viewKey(str(a[0]), str(a[1])));
      if (rows !== null && rt.code !== null && rt.code.pane.view.source === rows) {
        rows.invalidate();
        rt.code.pane.view.refresh();
      }
      return answer(null);
    }
    case "code.shown": {
      const rows = rt.views.codeView(viewKey(str(a[0]), str(a[1])));
      return answer(rows !== null && rt.code !== null && rt.code.pane.view.source === rows);
    }
    case "code.scroll":
      if (rt.code !== null) rt.code.pane.view.scroll(num(a[0]));
      return answer(null);
    case "code.toTop":
      if (rt.code !== null) rt.code.pane.view.toTop();
      return answer(null);
    case "code.toEnd":
      if (rt.code !== null) rt.code.pane.view.toEnd();
      return answer(null);
    case "code.moveHunk":
      if (rt.code !== null) rt.code.pane.moveHunk(num(a[0]) < 0 ? -1 : 1);
      return answer(null);
    case "code.wrap":
      return answer(rt.code !== null && rt.code.pane.wrap.peek());
    case "code.setWrap":
      if (rt.code !== null && rt.code.pane.wrap.peek() !== (a[0] === true)) rt.code.pane.toggleWrap();
      return answer(null);
    case "code.openCommit": {
      const c = commitOf(a[0]);
      if (c === null) return refuse("code.openCommit: a commit is { sha, short, subject, parents }");
      h.roles.code.openCommit(c, str(a[1]), str(a[2]));
      return answer(null);
    }
    case "code.path":
      return answer(h.roles.code.path());
    case "code.inCommit":
      return answer(h.roles.code.inCommit());
    case "code.position":
      return answer(h.roles.code.position());
  }
  return null;
};

/** The `code` namespace of the plugin API, its JS side: the calls these answers take. */
export const NAMESPACE_CODE = new PreludePart("code", `        open: (path) => call("code.open", String(path)),
        openCommit: (commit, path, mark) => call("code.openCommit", commit, String(path), String(mark ?? "M")),
        path: () => call("code.path"),
        inCommit: () => call("code.inCommit"),
        position: () => call("code.position"),
        openAgent: (agent) => call("code.openAgent", String(agent)),
        openCall: (call_) => call("code.openCall", String(call_)),
        inAgent: () => call("code.inAgent"),
        closeTab: () => call("code.closeTab"),
        activeTab: () => call("code.activeTab"),
        markdown: (title, text) => call("code.markdown", String(title), String(text)),
        view: (v) => {
          const vid = String(v.id);
          const press = typeof v.press === "function" ? fn((row) => { v.press(row); }) : -1;
          call("code.view", id, vid, fn(() => v.count()), fn((from, count, width) => v.rows(from, count, width)));
          return Object.freeze({ show: (title) => call("code.show", id, vid, String(title ?? vid), press), refresh: () => call("code.refresh", id, vid), shown: () => call("code.shown", id, vid) });
        },
        scroll: (rows) => call("code.scroll", Number(rows)),
        toTop: () => call("code.toTop"),
        toEnd: () => call("code.toEnd"),
        moveHunk: (direction) => call("code.moveHunk", Number(direction)),
        wrap: () => call("code.wrap"),
        setWrap: (on) => call("code.setWrap", on === true),
`);
