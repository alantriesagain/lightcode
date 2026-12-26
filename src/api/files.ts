// The plugin API's `files` calls, answered for the runtime (runtime.ts dispatches by namespace):
// the tree's visible rows and a folder's direct children.
import { PreludePart } from "@lightstart/plugins/prelude.ts";
import type { JsRuntime } from "@lightstart/harness/runtime/runtime.ts";
import { changedDirs, visibleRows } from "@lightstart/workspace/tree.ts";
import { readFileCapped } from "@lightstart/workspace/files.ts";
import { HostAnswer } from "@lightstart/plugins/engine.ts";
import { str, strs, json, answerText, objectText, listText } from "@lightstart/harness/api/values.ts";

/** The most of a file `files.read` answers. */
const READ_MAX = 128 * 1024;

/** Plugin call `name` with its arguments `a`, answered; null for a call of another namespace. */
export const answerFiles = (rt: JsRuntime, name: string, a: unknown[]): HostAnswer | null => {
  const h = rt.host;
  switch (name) {
    case "files.tree": {
      // The tree's visible rows for the folders a plugin opened (all of them, changed only, with the switch).
      const rows: string[] = [];
      for (const r of visibleRows(h.folder.tree(), new Set<string>(strs(a[0])), h.folder.marks(), a[1] === true))
        rows.push(objectText(["path", "name", "depth", "dir", "open", "mark"], [json(r.path), json(r.name), String(r.depth), json(r.dir), json(r.open), json(r.mark)]));
      return answerText(objectText(["total", "truncated", "changed", "rows"], [String(h.folder.paths().length), json(h.folder.truncated()), String(h.folder.changedCount()), listText(rows)]));
    }
    case "files.children": {
      // A folder's direct children, read natively: the tree read lazily, a folder at a time.
      const parent = str(a[0]);
      const changedOnly = a[1] === true;
      const marks = h.folder.marks();
      const changed = changedDirs(marks);
      let dir = h.folder.tree();
      for (const part of parent.split("/")) {
        if (part.length === 0) continue;
        const next = dir.dirs.get(part);
        if (next === undefined) return answerText(objectText(["nodes", "total", "truncated", "changed"], [listText([]), String(h.folder.paths().length), json(h.folder.truncated()), String(h.folder.changedCount())]));
        dir = next;
      }
      const rows: string[] = [];
      const dirs: string[] = [];
      for (const name of dir.dirs.keys()) dirs.push(name);
      dirs.sort();
      for (const name of dirs) {
        const child = dir.dirs.get(name);
        if (child === undefined) continue;
        const has = changed.has(child.path);
        if (changedOnly && !has) continue;
        rows.push(objectText(["id", "label", "folder", "mark", "open"], [json(child.path), json(child.name), "true", json(has ? "•" : ""), json(changedOnly)]));
      }
      const files = dir.files.slice();
      files.sort();
      for (const name of files) {
        const path = dir.path.length > 0 ? dir.path + "/" + name : name;
        const mark = marks.get(path) ?? "";
        if (changedOnly && mark.length === 0) continue;
        rows.push(objectText(["id", "label", "folder", "mark", "open"], [json(path), json(name), "false", json(mark), "false"]));
      }
      return answerText(objectText(["nodes", "total", "truncated", "changed"], [listText(rows), String(h.folder.paths().length), json(h.folder.truncated()), String(h.folder.changedCount())]));
    }
    case "files.read": {
      const file = readFileCapped(h.workspace.folder, str(a[0]), READ_MAX);
      const note = !file.exists ? "not there" : file.binary ? "binary file" : file.truncated ? "its first " + String(READ_MAX / 1024) + " KB" : "";
      return answerText(objectText(["text", "note"], [json(file.binary ? "" : file.text), json(note)]));
    }
  }
  return null;
};

/** The `files` namespace of the plugin API, its JS side: the calls these answers take. */
export const NAMESPACE_FILES = new PreludePart("files", `        tree: (expanded, changedOnly) => call("files.tree", Array.from(expanded ?? [], String), changedOnly === true),
        read: (path) => call("files.read", String(path)),
        children: (parent, changedOnly) => call("files.children", String(parent ?? ""), changedOnly === true),
`);
