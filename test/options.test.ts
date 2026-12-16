// The shared option rows of a request: the labels a question, a plan and a permission produce, the
// Select's cursor and marks kept by OptionList, a digit choosing, Space toggling a multi-select, and
// the line form the inbox draws.
import { KeyEvent } from "@lightstart/light/native/tui";
import { Line } from "@lightstart/light/native/tui/lines.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { OptionList, choiceItems, drawOptionRow, planItems, questionItems } from "@lightstart/harness/chat/option-list.ts";

const key = (name: string, text = "", ctrl = false, alt = false, shift = false): KeyEvent => new KeyEvent(name, text, ctrl, alt, shift);
const rowText = (line: Line): string => {
  let out = "";
  for (const run of line.runs) out += run.text;
  return out;
};

const question = questionItems(["Red", "Blue"], ["the color red", "the color blue"], "type it below");
eq("a question's rows are its options and Something else", question.map((i) => i.label).join(","), "Red,Blue,Something else");
eq("an option keeps its description", question[1].detail, "the color blue");

const plan = planItems();
eq("a plan offers start and keep planning", plan.map((i) => i.label).join(","), "Yes, start,No, keep planning");

const permission = choiceItems(["Allow once", "Deny"]);
eq("a permission offers its choices alone", permission.map((i) => i.label).join(","), "Allow once,Deny");

const single = new OptionList();
let picked = -1;
single.onChoose = (row: number) => {
  picked = row;
};
single.setItems(question, false);
let used = single.key(key("char", "2"));
ok("a digit is used", used);
eq("a digit chooses its numbered row", String(picked), "1");
eq("and the cursor lands there", String(single.cursor), "1");

const multi = new OptionList();
let toggled = -1;
multi.onChoose = (row: number) => {
  toggled = row;
};
multi.setItems(questionItems(["Apple", "Pear", "Plum"], [], ""), true);
multi.key(key("char", " "));
eq("Space marks the cursor's row", Array.from(multi.marks).join(","), "0");
multi.key(key("down"));
multi.key(key("char", " "));
eq("Space marks another row", Array.from(multi.marks).join(","), "0,1");
eq("and the toggle reports its row", String(toggled), "1");
multi.key(key("char", " "));
eq("Space marks it off again", Array.from(multi.marks).join(","), "0");
used = multi.key(key("char", "3"));
ok("a digit in a multi-select is the Select's toggle", used);
eq("it toggles its numbered row", Array.from(multi.marks).join(","), "0,2");

const drawn = new Line();
drawOptionRow(drawn, "Red", "the color red", 0, true, false, false, false);
eq("the line form starts with the cursor, number and label", rowText(drawn), "› 1. ▸ Red  the color red");
const checked = new Line();
drawOptionRow(checked, "Apple", "", 1, false, true, true, false);
eq("a marked multi row draws its check", rowText(checked), "  2. ▣ Apple");
const valued = new Line();
drawOptionRow(valued, "Blue", "", 1, false, false, false, true);
eq("a chosen single row draws its tick", rowText(valued), "  2. ✓ Blue");

const listLine = new Line();
single.lineInto(listLine, 1, true);
eq("OptionList draws its own row and marks", rowText(listLine), "› 2. ▸ Blue  the color blue");

done();
