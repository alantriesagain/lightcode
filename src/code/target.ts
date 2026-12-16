// The code column's role, as other plugins use it: a class with no-op methods the plugin playing
// it overrides (an app holds one, replaced when that plugin goes). It extends the kit's code role
// with what only lightcode's code column has: its loaded file.
import { CodeFile } from "./diff.ts";
import { CodeRole } from "@lightstart/harness/host/code-role.ts";

/** The code column, as other plugins use it. */
export class CodeTarget extends CodeRole {
  /** The file shown, as loaded. */
  file(): CodeFile {
    return new CodeFile();
  }
}
