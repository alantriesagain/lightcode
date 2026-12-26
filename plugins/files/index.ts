// The Files tab of the side column: the folder's tree with its git marks (a changed file's name,
// and a folder holding changes, in the change's color), the file in the code column selected and
// its folders opened. A switch above it shows every file or only the changed ones (c, a press on
// it, /files all|changed, the changes strip's "+N more"), kept between runs. The tree's branch
// guides follow config.json's `files` section (`"guides": true`) until g in the panel's scope
// turns them on or off, which is kept. The tree is the core's: it asks this plugin for a folder's
// children, owns the cursor and the keys (↑↓ move, ←→ fold, Space toggles, Enter and a press open
// a file or a folder), and the open file is drawn in the link color. The children are read
// natively a folder at a time.

type Node = lightcode.PanelNode;

const T = lightcode.theme;
const { segmented, segmentAt } = lightcode.util;
const MARK_COLORS = T.marks;

/** The folders to open so `path` shows. */
const ancestors = (path: string): string[] => {
  const out: string[] = [];
  let cut = path.indexOf("/");
  while (cut > 0) {
    out.push(path.slice(0, cut));
    cut = path.indexOf("/", cut + 1);
  }
  return out;
};

lightcode.plugin({
  id: "files",
  activate(api) {
    const kept = api.settings.state() as { changedOnly?: unknown; guides?: unknown } | null;
    let changedOnly = kept !== null && kept.changedOnly === true;
    const section = api.settings.section() as { guides?: unknown } | null;
    // The config's guides are the default; once g keeps a choice, the kept one wins.
    let keptGuides = kept !== null && typeof kept.guides === "boolean";
    let guides = keptGuides && kept !== null ? kept.guides === true : section !== null && section.guides === true;
    /** Write what the panel keeps; guides only once the user chose them. */
    const keepState = (): void => {
      const value: { changedOnly: boolean; guides?: boolean } = { changedOnly };
      if (keptGuides) value.guides = guides;
      api.settings.setState(value);
    };
    /** The open file's path, drawn in the link color. */
    let selected = "";
    let total = "";
    let changed = 0;
    /** What was open before the changed-only switch: what it goes back to. */
    let beforeChanged: string[] = [];
    /** The folders this tree has shown: an id there opened opens or closes a folder on activate. */
    const folders = new Set<string>();
    /** The switch's labels: every file, or only the changed ones. */
    const labels = (): string[] => ["All " + total, "Changed " + String(changed)];
    let panel: lightcode.PanelHandle;

    /** Show only the changed files (true) or all of them. */
    const showChanged = (only: boolean): void => {
      if (changedOnly === only) return;
      if (only) {
        beforeChanged = panel.expanded();
        changedOnly = true;
        panel.refresh();
      } else {
        changedOnly = false;
        panel.setExpanded(beforeChanged);
      }
      keepState();
    };

    /** Draw the tree's branch guides (true) or its plain indent. */
    const showGuides = (on: boolean): void => {
      if (guides === on) return;
      guides = on;
      keptGuides = true;
      panel.setGuides(on);
      keepState();
    };

    const nodeOf = (id: string, label: string, folder: boolean, mark: string, open: boolean): Node => {
      const color = mark.length > 0 ? (MARK_COLORS[mark] ?? "") : "";
      const shown = !folder && id === selected;
      return {
        id,
        label: label + (mark.length > 0 ? " " + mark : ""),
        folder,
        open,
        fg: shown ? T.link : color,
        bold: shown,
        dim: mark === "D",
      };
    };

    panel = api.ui.panel({
      id: "files",
      title: "Files",
      order: 0,
      guides,
      nodes: (parent) => {
        const r = api.files.children(parent, changedOnly);
        if (parent === "") {
          total = String(r.total) + (r.truncated ? "+" : "");
          changed = r.changed;
        }
        const out: Node[] = [];
        for (const n of r.nodes) {
          if (n.folder) folders.add(n.id);
          out.push(nodeOf(n.id, n.label, n.folder, n.mark, n.open));
        }
        return out;
      },
      activate: (id) => {
        if (!folders.has(id)) {
          api.code.open(id);
          return;
        }
        if (changedOnly) return;
        const open = new Set(panel.expanded());
        if (open.has(id)) open.delete(id);
        else open.add(id);
        panel.setExpanded(Array.from(open));
      },
      toggle: (id, open) => {
        // In changed-only every folder that leads to a change stays open, as the switch shows it.
        if (!changedOnly || open) return;
        const ids = new Set(panel.expanded());
        ids.add(id);
        panel.setExpanded(Array.from(ids));
      },
      badge: () => (changed > 0 ? [{ text: String(changed), fg: T.warn }] : []),
      info: () => segmented(labels(), changedOnly ? 1 : 0),
      infoPress: (x) => {
        const at = segmentAt(labels(), x);
        if (at >= 0) showChanged(at === 1);
      },
      shown: () => {
        if (selected.length > 0) panel.reveal(selected);
      },
      app: {
        info: () => (total.length > 0 ? total + " files" : ""),
        nodes: (parent) => {
          const r = api.files.children(parent, false);
          if (parent === "") total = String(r.total) + (r.truncated ? "+" : "");
          return r.nodes.map((n) => ({ id: n.id, label: n.label, folder: n.folder, state: n.mark }));
        },
        open: (id) => {
          const file = api.files.read(id);
          return { title: id.slice(id.lastIndexOf("/") + 1), detail: file.note.length > 0 ? id + " · " + file.note : id, kind: "text", text: file.text };
        },
      },
    });

    /** Mark `path` as the open file, opening its folders and scrolling it into view. */
    const select = (path: string): void => {
      if (path.length === 0) return;
      selected = path;
      panel.refresh();
      panel.reveal(path, ancestors(path));
    };

    api.on("filesLoaded", () => panel.refresh());
    api.on("statusLoaded", () => panel.refresh());
    api.on("fileShown", () => {
      if (!api.code.inCommit() && !api.code.inAgent()) select(api.code.path());
    });
    api.keys.action({
      id: "files.changed",
      scope: "files",
      help: "changed",
      key: "char:c",
      run: () => {
        showChanged(!changedOnly);
        return true;
      },
    });
    api.keys.action({
      id: "files.guides",
      scope: "files",
      help: "guides",
      key: "char:g",
      run: () => {
        showGuides(!guides);
        return true;
      },
    });
    api.commands.add({
      name: "/files",
      usage: "<all|changed>",
      help: "the Files tab, every file or only the changed ones",
      run: (arg) => {
        if (arg === "changed" || arg === "all") showChanged(arg === "changed");
        api.actions.showPanel("files");
      },
    });
    panel.refresh();
  },
});

export {};
