// ffi: @lightstart/plugins/native/ffi.json
// api.ui.table, ui.agenda and ui.lanes: light's Table, Agenda and Lanes laid out natively and
// answered as a plugin's rows, with the id each row stands for.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

interface Answered {
  rows: { runs: { text: string }[] }[];
  ids: string[];
}

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-ui-rows-"));
  try {
    const w = await openLightcode({ folder });
    const ask = (name: string, args: unknown[]): Answered => JSON.parse(w.js.answer(name, JSON.stringify(args)).text) as Answered;
    const texts = (a: Answered): string[] => a.rows.map((r) => r.runs.map((x) => x.text).join("").trimEnd());

    const table = ask("ui.table", [[{ title: "Name", width: 8 }, { title: "Stage" }], [{ id: "a", cells: ["Acme", "applied"] }, { id: "b", cells: ["Globex", "screen"] }], 30, "b"]);
    eq("a table: its header, then a row per item", texts(table).join("|"), "Name      Stage|Acme      applied|Globex    screen");
    eq("each row's id, the header's empty", table.ids.join(","), ",a,b");

    const day = Date.UTC(2026, 11, 16, 15, 0);
    const agenda = ask("ui.agenda", [[{ id: "t", title: "Test", due: day + 3600000, hasTime: false }, { id: "l", title: "Late", due: day - 86400000 * 2 }], 30, day, ""]);
    ok("an agenda: overdue first, then its day", texts(agenda)[0] === "Overdue" && agenda.ids.includes("l") && agenda.ids.includes("t") && agenda.ids.indexOf("l") < agenda.ids.indexOf("t"));

    const lanes = ask("ui.lanes", [[{ title: "Applied", cards: [{ id: "a", title: "Acme" }] }, { title: "Screen", cards: [] }], 40, "a"]);
    ok("lanes: the lanes' titles on the first row, the card below", texts(lanes)[0].includes("Applied") && texts(lanes)[0].includes("Screen") && texts(lanes).some((t) => t.includes("Acme")));
    closeLightcode(w);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  done();
};

void main();
