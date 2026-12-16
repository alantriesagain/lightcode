// lightcode's plugin API's JS side: the `lightcode` global, built by @lightstart/plugins around the parts
// of the api (runtime/namespaces.ts: the core's namespaces plus lightcode's own), and the theme
// (theme.ts) as lightcode.theme. lightcode.d.ts types what it defines.
import { buildPrelude, namespacesOf } from "@lightstart/plugins/prelude.ts";
import { themeJson } from "../theme.ts";
import { PARTS } from "./namespaces.ts";
import { identity } from "@lightstart/harness/identity.ts";

export const PRELUDE: string = buildPrelude(identity.pluginGlobal, themeJson(), namespacesOf(PARTS), ["harness"]);
