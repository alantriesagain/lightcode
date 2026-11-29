// The Sessions menu inside lightcode --home: the hub starts every child with LIGHTCODE_IN_HOME=1, so
// a session the user watches in home offers the other sessions from its own menu bar. Rows group by
// project, mark this session (●) and any session waiting for the user (!), and choosing one writes
// the private OSC home reads (ESC ] 7737 ; show ; <key> BEL) to the terminal. Refreshed every few
// seconds from the hub's live list. Without the variable the plugin does nothing.

const MENU = "Sessions";
const OSC_SHOW = 7737;

/** The last path part of a folder, for a project the records do not name. */
const folderName = (folder: string): string => {
  const cut = Math.max(folder.lastIndexOf("/"), folder.lastIndexOf("\\"));
  return cut >= 0 ? folder.slice(cut + 1) : folder;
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

    /** Write home's private sequence: show the session `target`. */
    const show = (target: string): boolean => {
      api.ui.write("\x1b]" + String(OSC_SHOW) + ";show;" + target + "\x07");
      return true;
    };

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
        let project = "";
        for (const l of sorted) {
          const name = l.project.length > 0 ? names.get(l.project) ?? l.project : folderName(l.folder);
          if (name !== project) {
            if (rows.length > 0) rows.push({ label: "-", order: rows.length });
            project = name;
          }
          const target = targetOf(l);
          const id = "home-sessions.show." + target;
          api.keys.action({ id, run: () => show(target) });
          const mark = (target === own ? "●" : " ") + (l.state === "waiting" ? "!" : " ");
          const title = l.title.length > 0 ? l.title : target;
          rows.push({ label: mark + " " + name + " · " + title, action: id, order: rows.length });
        }
        api.ui.menus(MENU, rows);
      }).catch(() => {
        refreshing = false;
      });
    };

    api.every(3000, refresh);
    refresh();
  },
});
