// The Sessions menu inside lightcode --home: the hub starts every child with LIGHTCODE_IN_HOME=1, so
// a session the user watches in home offers the other sessions from its own menu bar. Rows group by
// project, mark this session (●) and any session waiting for the user (!), and choosing one writes
// the private OSC home reads (ESC ] 7737 ; show ; <key> BEL) to the terminal. After the sessions, two
// rows start one: here, in this session's folder, or in a folder the user types into the composer
// with /dispatch. Refreshed every few seconds from the hub's live list. Without the variable the
// plugin does nothing.

const MENU = "Sessions";
const OSC_SHOW = 7737;
const NEW_HERE = "home-sessions.new-here";
const NEW_IN = "home-sessions.new-in";
const OVERVIEW_ACTION = "home-sessions.overview";

/** The last path part of a folder, for a project the records do not name. */
const folderName = (folder: string): string => {
  const cut = Math.max(folder.lastIndexOf("/"), folder.lastIndexOf("\\"));
  return cut >= 0 ? folder.slice(cut + 1) : folder;
};

/** `folder` as typed: `~` and `~/x` from home, anything else relative from `base`. */
const expand = (folder: string, base: string, home: string): string => {
  if (folder === "~") return home;
  if (folder.startsWith("~/")) return home + folder.slice(1);
  if (folder.startsWith("/")) return folder;
  return base + "/" + folder;
};

/** A project id's name from the records, or the id itself. */
const namesOf = (api: lightcode.Api): Map<string, string> => {
  const names = new Map<string, string>();
  for (const p of api.records.projects()) names.set(p.id, p.name.length > 0 ? p.name : p.id);
  return names;
};

/** A session's key: the hub's, else its pid as text. */
const targetOf = (l: lightcode.LiveSession): string => (l.key.length > 0 ? l.key : String(l.pid));

lightcode.plugin({
  id: "home-sessions",
  activate(api) {
    if (api.fs.env("LIGHTCODE_IN_HOME") !== "1") return;
    let refreshing = false;

    /** Write home's private sequence: show the session `target`, then focus `column` in it. */
    const show = (target: string, column = ""): boolean => {
      const suffix = column.length > 0 ? ";" + column : "";
      api.ui.write("\x1b]" + String(OSC_SHOW) + ";show;" + target + suffix + "\x07");
      return true;
    };

    /** The folder this session is in, where a relative /dispatch path starts. */
    const here = (): string => api.state.active().folder;

    /** Start a session in `folder` through the hub and show it at once. */
    const dispatchInto = (folder: string, prompt: string): void => {
      if (folder.length === 0) {
        api.tell("use /dispatch <folder> [first message]");
        return;
      }
      api.hub.dispatch(folder, prompt).then((answer) => {
        if (!answer.ok) {
          api.tell(answer.why.length > 0 ? answer.why : "no session started");
          return;
        }
        show(String(answer.pid));
        refresh();
      }).catch(() => {
        api.tell("no hub");
      });
    };

    api.keys.action({
      id: NEW_HERE,
      run: () => {
        dispatchInto(here(), "");
        return true;
      },
    });
    api.keys.action({
      id: NEW_IN,
      run: () => {
        api.composer.set(["/dispatch "], 0, 10);
        api.actions.focus("chat");
        return true;
      },
    });
    api.commands.add({
      name: "/dispatch",
      usage: "<folder> [first message]",
      help: "start a session in a folder, here or shown in home",
      run: (arg) => {
        const text = arg.trim();
        if (text.length === 0) {
          api.tell("use /dispatch <folder> [first message]");
          return;
        }
        const space = text.indexOf(" ");
        const typed = space < 0 ? text : text.slice(0, space);
        const prompt = space < 0 ? "" : text.slice(space + 1).trim();
        dispatchInto(expand(typed, here(), api.fs.home()), prompt);
      },
    });

    const refresh = (): void => {
      if (refreshing) return;
      refreshing = true;
      api.hub.live().then((live) => {
        refreshing = false;
        const names = namesOf(api);
        const agent = api.agent.info().id;
        const session = api.agent.sessionId();
        const own = session.length > 0 ? agent + "-" + session : "";
        const sorted = live.slice();
        sorted.sort((a: lightcode.LiveSession, b: lightcode.LiveSession): number => {
          const pa = names.get(a.project) ?? a.project;
          const pb = names.get(b.project) ?? b.project;
          if (pa !== pb) return pa < pb ? -1 : 1;
          const ta = a.title.length > 0 ? a.title : targetOf(a);
          const tb = b.title.length > 0 ? b.title : targetOf(b);
          return ta < tb ? -1 : ta > tb ? 1 : 0;
        });
        const rows: lightcode.MenuRow[] = [];
        let overview = "";
        for (const l of sorted) if (l.assistant) overview = targetOf(l);
        if (overview.length > 0) {
          api.keys.action({ id: OVERVIEW_ACTION, run: () => show(overview, "overview") });
          rows.push({ label: "Overview", action: OVERVIEW_ACTION, order: rows.length });
        }
        if (sorted.length > 0) rows.push({ label: "-", order: rows.length });
        let project = "";
        for (const l of sorted) {
          const name = l.project.length > 0 ? names.get(l.project) ?? l.project : folderName(l.folder);
          if (name !== project) {
            if (rows.length > 0 && rows[rows.length - 1].label !== "-") rows.push({ label: "-", order: rows.length });
            project = name;
          }
          const target = targetOf(l);
          const id = "home-sessions.show." + target;
          api.keys.action({ id, run: () => show(target) });
          const mark = (target === own ? "●" : " ") + (l.state === "waiting" ? "!" : " ");
          const title = l.title.length > 0 ? l.title : target;
          rows.push({ label: mark + " " + name + " · " + title, action: id, order: rows.length });
        }
        if (rows.length > 0 && rows[rows.length - 1].label !== "-") rows.push({ label: "-", order: rows.length });
        rows.push({ label: "New session here", action: NEW_HERE, order: rows.length });
        rows.push({ label: "New session in…", action: NEW_IN, order: rows.length });
        api.ui.menus(MENU, rows);
      }).catch(() => {
        refreshing = false;
      });
    };

    api.every(3000, refresh);
    refresh();
  },
});
