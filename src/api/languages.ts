// The plugin API's `languages` calls, answered for the runtime (runtime.ts dispatches by namespace):
// a language colored by one of the core's tokenizers.
import { PreludePart } from "@lightstart/plugins/prelude.ts";
import type { JsRuntime } from "@lightstart/harness/runtime/runtime.ts";
import { Language, addLanguage } from "@lightstart/highlight/registry.ts";
import type { Peek } from "@lightstart/highlight";
import { HlState, Token } from "@lightstart/highlight";
import { cssToken } from "@lightstart/highlight/css.ts";
import { htmlToken } from "@lightstart/highlight/html.ts";
import { jsToken } from "@lightstart/highlight/javascript.ts";
import { fencedLine, streamLine } from "@lightstart/highlight/line.ts";
import { markdownLine } from "@lightstart/highlight/markdown.ts";
import { HostAnswer } from "@lightstart/plugins/engine.ts";
import { str, strs, json, answer, refuse } from "@lightstart/harness/api/values.ts";

const TOKENIZERS = ["javascript", "typescript", "css", "html", "markdown"];

type Tokenize = (text: string, state: HlState, peek: Peek) => Token[];

const tokenizerFor = (name: string): Tokenize | null => {
  if (name === "javascript") return (text: string, state: HlState, _peek: Peek): Token[] => streamLine(text, state, (stream, current) => jsToken(stream, current, false));
  if (name === "typescript") return (text: string, state: HlState, _peek: Peek): Token[] => streamLine(text, state, (stream, current) => jsToken(stream, current, true));
  if (name === "css") return (text: string, state: HlState, _peek: Peek): Token[] => streamLine(text, state, cssToken);
  if (name === "html") return (text: string, state: HlState, _peek: Peek): Token[] => streamLine(text, state, htmlToken);
  if (name === "markdown") return (text: string, state: HlState, peek: Peek): Token[] => markdownLine(text, state, fencedLine, peek).tokens;
  return null;
};

/** Plugin call `name` with its arguments `a`, answered; null for a call of another namespace. */
export const answerLanguages = (_rt: JsRuntime, name: string, a: unknown[]): HostAnswer | null => {
  switch (name) {
    case "languages.add": {
      // A language colored by one of the core's tokenizers.
      const tokenize = tokenizerFor(str(a[4]));
      if (tokenize === null) return refuse("languages.add: no tokenizer named " + json(str(a[4])) + " (the core has " + TOKENIZERS.join(", ") + ")");
      const l = new Language(str(a[1]), strs(a[2]).map((e: string) => e.toLowerCase()), strs(a[3]).map((f: string) => f.toLowerCase()), tokenize);
      l.owner = str(a[0]);
      addLanguage(l);
      return answer(null);
    }
  }
  return null;
};

/** The `languages` namespace of the plugin API, its JS side: the calls these answers take. */
export const NAMESPACE_LANGUAGES = new PreludePart("languages", `        add: (l) => call("languages.add", id, String(l.id), Array.from(l.extensions ?? [], String), Array.from(l.fences ?? [], String), String(l.tokenizer)),
`);
