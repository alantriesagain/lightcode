// The plugin API's JS side as lightcode gives it: the kit's core namespaces plus lightcode's own
// (git, peers, files, languages, code, jobs), each beside its answers (src/api/<namespace>.ts).
// @lightstart/plugins builds the prelude around them.
import { PreludePart } from "@lightstart/plugins/prelude.ts";
import { ApiNamespace, CORE_NAMESPACES, CORE_PARTS, NAMESPACE_ACTIONS } from "@lightstart/harness/api/namespaces.ts";
import { NAMESPACE_JOBS, answerJobs } from "../api/jobs.ts";
import { NAMESPACE_GIT, answerGit } from "../api/git.ts";
import { NAMESPACE_PEERS, answerPeers } from "../api/peers.ts";
import { NAMESPACE_LANGUAGES, answerLanguages } from "../api/languages.ts";
import { NAMESPACE_FILES, answerFiles } from "../api/files.ts";
import { NAMESPACE_CODE, answerCode } from "../api/code.ts";

/** The members of the api object a plugin gets, in order. */
const parts: PreludePart[] = CORE_PARTS.slice();
const insertAfter = (name: string, add: PreludePart[]): void => {
  let pos = parts.findIndex((p: PreludePart) => p.name === name) + 1;
  for (const p of add) parts.splice(pos++, 0, p);
};
insertAfter("fs", [NAMESPACE_JOBS]);
insertAfter("actions", [NAMESPACE_CODE]);
insertAfter("widgets", [NAMESPACE_LANGUAGES, NAMESPACE_FILES, NAMESPACE_GIT, NAMESPACE_PEERS]);
export const PARTS: PreludePart[] = parts;

/** Lightcode's own namespaces: every namespace a lightcode file answers. */
export const LIGHTCODE_NAMESPACES: ApiNamespace[] = [
  new ApiNamespace(["code", "widgets"], answerCode),
  new ApiNamespace(["languages"], answerLanguages),
  new ApiNamespace(["files"], answerFiles),
  new ApiNamespace(["git"], answerGit),
  new ApiNamespace(["peers"], answerPeers),
  new ApiNamespace(["jobs"], answerJobs),
];

/** Every namespace a file answers; runtime.ts walks this instead of keeping its own prefix list. */
export const API_ANSWERS: ApiNamespace[] = [...CORE_NAMESPACES, ...LIGHTCODE_NAMESPACES];

export { ApiNamespace, NAMESPACE_ACTIONS };
