// node-only: the test walks the repository (src/api/*.ts, node_modules/@lightstart/harness/api/*.ts, node_modules/@lightstart/harness/runtime/runtime.ts, node_modules/@lightstart/harness/harness.d.ts, lightcode.d.ts, PLUGINS.md) to compare the API's three sides.
// The plugin API's three sides agree: every call the prelude makes (its built text, `call` and
// `later`) has an answer in the runtime (a `case` in node_modules/@lightstart/harness/runtime/runtime.ts, src/api/*.ts or
// node_modules/@lightstart/harness/api/*.ts), every answer has a call, and every call's member is typed (the core's in
// node_modules/@lightstart/harness/harness.d.ts, lightcode's in lightcode.d.ts, in its namespace's block of the Api or as a
// method of what it returns, a handle's).
import { EXT_PRELUDE } from "@lightstart/harness/light-agent/ext/prelude.ts";
import { PRELUDE } from "../src/runtime/prelude.ts";
import { API_ANSWERS, LIGHTCODE_NAMESPACES } from "../src/runtime/namespaces.ts";
import { CORE_NAMESPACES } from "@lightstart/harness/api/namespaces.ts";
import { NAMESPACE_AGENTS } from "@lightstart/harness/api/agent.ts";
import { NAMESPACE_UI } from "@lightstart/harness/api/ui.ts";
import { AGENT_SLOTS, PANEL_SLOTS } from "@lightstart/harness/runtime/slots.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const root = ".";
const read = (path: string): string => readFileSync(join(root, path), "utf8");

/** The names matched by group 1 of `re` in `text`, each once, sorted. */
const namesIn = (text: string, re: RegExp): string[] => {
  const out: string[] = [];
  for (const m of text.matchAll(re)) if (!out.includes(m[1])) out.push(m[1]);
  return out.sort();
};

/** The block `{ … }` opening at `at` (the index of its `{`), braces counted. */
const blockAt = (text: string, at: number): string => {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return text.slice(at, i + 1);
    }
  }
  return text.slice(at);
};

const prelude = PRELUDE;
const inOrder = (text: string, re: RegExp, allowed: string[]): string[] => {
  const out: string[] = [];
  for (const m of text.matchAll(re)) if (allowed.includes(m[1]) && !out.includes(m[1])) out.push(m[1]);
  return out;
};
const calls = namesIn(prelude, /\b(?:call|later)\("([a-zA-Z]+(?:\.[a-zA-Z]+)?)"/g);
const casesIn = (dir: string): string => {
  let text = "";
  if (existsSync(join(root, dir))) for (const f of readdirSync(join(root, dir)).sort()) if (f.endsWith(".ts")) text += read(dir + "/" + f);
  return text;
};
const answering = read("node_modules/@lightstart/harness/runtime/runtime.ts") + read("node_modules/@lightstart/harness/runtime/router.ts") + casesIn("src/api") + casesIn("node_modules/@lightstart/harness/api");
const cases = namesIn(answering, /case "([a-zA-Z]+(?:\.[a-zA-Z]+)?)":/g);

ok("the prelude makes calls, the runtime answers some", calls.length > 50 && cases.length > 50);
eq("every call has an answer", calls.filter((n: string) => !cases.includes(n)).join(", "), "");
eq("every answer has a call", cases.filter((n: string) => !calls.includes(n)).join(", "), "");

const routed: string[] = [];
for (const group of API_ANSWERS) for (const name of group.names) routed.push(name);
const prefixes: string[] = [];
for (const name of cases) {
  const dot = name.indexOf(".");
  if (dot > 0 && !prefixes.includes(name.slice(0, dot))) prefixes.push(name.slice(0, dot));
}
eq("every namespace with an answer is routed", prefixes.filter((p: string) => !routed.includes(p)).join(", "), "");

// Each namespace is answered under its side's folder: the core's under node_modules/@lightstart/harness/api, lightcode's under src/api.
const answeredIn = (text: string): string[] => namesIn(text, /case "([a-zA-Z]+)\.[a-zA-Z]+":/g);
const kitAnswered = answeredIn(casesIn("node_modules/@lightstart/harness/api"));
const appAnswered = answeredIn(casesIn("src/api"));
const namesOf = (groups: { names: string[] }[]): string[] => {
  const out: string[] = [];
  for (const group of groups) for (const name of group.names) if (!out.includes(name)) out.push(name);
  return out.sort();
};
eq("every core namespace is answered under node_modules/@lightstart/harness/api", namesOf(CORE_NAMESPACES).filter((n: string) => !kitAnswered.includes(n)).join(", "), "");
eq("every lightcode namespace is answered under src/api", namesOf(LIGHTCODE_NAMESPACES).filter((n: string) => !appAnswered.includes(n)).join(", "), "");

// The Api's namespaces in the two type files: the core's in node_modules/@lightstart/harness/harness.d.ts, and lightcode's
// (jobs, code, languages, files, git, peers) merged into the same namespace in lightcode.d.ts; and
// its members typed anywhere (a handle's methods).
const kitDts = read("node_modules/@lightstart/harness/harness.d.ts");
const appDts = read("lightcode.d.ts");
const apiOf = (text: string): string => {
  const at = text.indexOf("interface Api {");
  return at >= 0 ? blockAt(text, text.indexOf("{", at)) : "";
};
const kitApi = apiOf(kitDts);
const appApi = apiOf(appDts);
ok("the Api is typed in both files", kitApi.length > 0 && appApi.length > 0);
const appNamespaces = ["jobs", "code", "languages", "files", "git", "peers"];
const hasNamespace = (block: string, ns: string): boolean => block.search(new RegExp("\\n    " + ns + ": \\{")) >= 0;
eq(
  "lightcode.d.ts types its own namespaces",
  appNamespaces.filter((ns: string) => !hasNamespace(appApi, ns)).join(", "),
  "",
);
eq(
  "the kit's file leaves lightcode's namespaces out",
  appNamespaces.filter((ns: string) => hasNamespace(kitApi, ns)).join(", "),
  "",
);
const untyped: string[] = [];
const misplaced: string[] = [];
for (const name of calls) {
  const dot = name.indexOf(".");
  if (dot < 0) continue;
  const ns = name.slice(0, dot);
  const member = name.slice(dot + 1);
  const isApp = appNamespaces.includes(ns);
  const apiBlock = isApp ? appApi : kitApi;
  const typesFile = isApp ? appDts : kitDts;
  const nsAt = apiBlock.search(new RegExp("\\n    " + ns + ": \\{"));
  const block = nsAt >= 0 ? blockAt(apiBlock, apiBlock.indexOf("{", nsAt)) : "";
  if (nsAt < 0) misplaced.push(name);
  const method = new RegExp("\\b" + member + "\\??\\(");
  if (!method.test(block) && !method.test(typesFile)) untyped.push(name);
}
eq("every call's namespace is typed in its file", misplaced.join(", "), "");
eq("every call's member is typed", untyped.join(", "), "");

// The hooks: the host's table of them, harness.d.ts's Hook union and PLUGINS.md's `on(hook, run)` row name the same ones.
const hostSource = read("node_modules/@lightstart/harness/host/hooks.ts");
const hooks = namesIn(hostSource, /new NamedHook\("([a-zA-Z]+)"/g);
const hookUnion = /type Hook = ([^;]*);/.exec(kitDts);
const typedHooks = hookUnion !== null ? namesIn(hookUnion[1], /"([a-zA-Z]+)"/g) : [];
const docRow = /\| `on\(hook, run\)` \|([^\n]*)/.exec(read("PLUGINS.md"));
const documented = docRow !== null ? namesIn(docRow[1], /`([a-zA-Z]+)`/g).filter((n: string) => hooks.includes(n) || /Changed$|Loaded$|Opened$|Shown$|Sending$/.test(n)) : [];
ok("the host names its hooks", hooks.length > 5);
eq("harness.d.ts types them", typedHooks.join(","), hooks.join(","));
eq("PLUGINS.md documents them", documented.join(","), hooks.join(","));
// Each hook a built-in plugin listens to is one of them.
const listened: string[] = [];
for (const dir of ["node_modules/@lightstart/harness/plugins", "plugins"]) {
  for (const id of readdirSync(join(root, dir)).sort()) {
    const file = join(dir, id, "index.ts");
    if (!existsSync(join(root, file))) continue;
    for (const name of namesIn(read(file), /\bapi\.on\("([a-zA-Z]+)"/g)) if (!hooks.includes(name)) listened.push(id + ": " + name);
  }
}
eq("the built-in plugins listen to those hooks alone", listened.join(", "), "");

eq(
  "the agent functions reach the core in the table's order",
  inOrder(NAMESPACE_AGENTS.source, /\ba\.(\w+)/g, AGENT_SLOTS).join(","),
  AGENT_SLOTS.join(","),
);
// The app's functions are the panel's `app.<name>`, in the slots `app<Name>`.
const panelSource = NAMESPACE_UI.source.replace(/\bapp\.([a-z])/g, (_all: string, first: string) => "p.app" + first.toUpperCase());
eq(
  "the panel functions reach the core in the table's order",
  inOrder(panelSource, /\bp\.(\w+)/g, PANEL_SLOTS).join(","),
  PANEL_SLOTS.join(","),
);

// The agent API's three sides agree: the light agent prelude's agentFor and ctxOf, and harness.d.ts's
// AgentApi, AgentContext and AgentUi.
const interfaceNames = (name: string): string[] => {
  const at = kitDts.indexOf("interface " + name + " {");
  return at >= 0 ? namesIn(blockAt(kitDts, kitDts.indexOf("{", at)), /^ {4}([a-zA-Z]\w*)\??[(:]/gm) : [];
};
const agentAt = EXT_PRELUDE.indexOf("const agentFor =");
ok("the light agent prelude defines agentFor and ctxOf", agentAt >= 0 && EXT_PRELUDE.indexOf("const ctxOf =") >= 0);
const agentFor = blockAt(EXT_PRELUDE, EXT_PRELUDE.indexOf("{", EXT_PRELUDE.indexOf("=> (", agentAt)));
const apiNames = namesIn(agentFor, /^ {4}([a-zA-Z]\w*)\s*:/gm);
const ctxAt = EXT_PRELUDE.indexOf("const ctxOf =");
const ctxAtReturn = EXT_PRELUDE.indexOf("return {", ctxAt);
const ctxObject = blockAt(EXT_PRELUDE, EXT_PRELUDE.indexOf("{", ctxAtReturn));
const ctxNames = namesIn(ctxObject, /^ {4}([a-zA-Z]\w*)\s*[:,]/gm);
const uiObject = blockAt(ctxObject, ctxObject.indexOf("{", ctxObject.indexOf("ui: {")));
const uiNames = namesIn(uiObject, /^ {6}([a-zA-Z]\w*)\s*:/gm);
ok("agentFor, ctxOf and its ui have members", apiNames.length > 5 && ctxNames.length > 5 && uiNames.length > 5);
eq("AgentApi types agentFor's members", interfaceNames("AgentApi").join(","), apiNames.join(","));
eq("AgentContext types ctxOf's members", interfaceNames("AgentContext").join(","), ctxNames.join(","));
eq("AgentUi types ctxOf's ui members", interfaceNames("AgentUi").join(","), uiNames.join(","));

done();
