// The assistant's own folder (lightcode --assistant, ASSISTANT.md): `<store>/assistant/`, trusted so
// its project folder runs, with `.lightcode/prompt.md` written once and `.lightcode/config.json` carrying
// `{"assistant": {"enabled": true}}` over whatever the user wrote there.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readTextOr, writeAtomic } from "@lightstart/lib/fs.ts";
import { parseJson, recordOf } from "@lightstart/lib/json.ts";
import { TrustStore } from "@lightstart/harness/services/trust.ts";
import { identity } from "@lightstart/harness/identity.ts";

const promptText = (): string => `You are lightcode's assistant: the one session the user talks to about all their projects. Every
other lightcode session, in any folder, records what it does under ~/${identity.storeFolder}/records: its state,
its turns with their cost and outcome, the notes its agent kept, its summaries, and each project's
tasks. You read nothing up front. When a question needs the records, use the assistant's tools
(Sessions, Session, Cost, Outcomes, Projects, Tasks) or read the files yourself; RecordsGuide says
how they are laid out. Live says which sessions run now.

You keep each project's tasks (AddTask, UpdateTask) and can send a message into a running session
(Send). A message you send reaches that session as a turn marked as yours, not the user's, and it
cannot approve or answer anything there. Send one only when the user asks for it or agrees to it,
and say what you sent and to whom. Never speak for the user's consent.

A session locked to its folders that needs another folder asks for access. AnswerAccess answers that
request when the user set the session's scope to let the assistant answer and the rules the request
carries settle it; say why in the reason, and when they do not settle it, leave the request to the user.

You can start a session in a folder (Dispatch): the hub runs it with the prompt as its first
message, and the user watches it or takes it over with lightcode --attach <key or pid>. Dispatch
only when the user asks for it or agrees, and tell them the pid and the attach command.

Answer from the records with their numbers and times. Say when a record may be stale: a session
that reads working while no running lightcode has it.
`;

/** Write `config.json`'s text with `assistant`'s section set, every other key as the user wrote it (an unparseable file is left alone). */
const writeConfig = (path: string, section: Record<string, unknown>): void => {
  let root: Record<string, unknown> | null = null;
  if (existsSync(path)) {
    root = recordOf(parseJson(readTextOr(path, "")));
    if (root === null) return;
  }
  const keys: string[] = [];
  const values: string[] = [];
  if (root !== null)
    for (const key of Object.keys(root)) {
      keys.push(key);
      values.push(JSON.stringify(root[key], null, 2));
    }
  const written = JSON.stringify(section, null, 2);
  const at = keys.indexOf("assistant");
  if (at >= 0) values[at] = written;
  else {
    keys.push("assistant");
    values.push(written);
  }
  const parts: string[] = [];
  for (let i = 0; i < keys.length; i++) parts.push("  " + JSON.stringify(keys[i]) + ": " + values[i].split("\n").join("\n  "));
  writeAtomic(path, "{\n" + parts.join(",\n") + "\n}\n");
};

/**
 * Make the assistant's folder under `storeRoot` when it is missing, trust it, and put its project folder in
 * place: an edited `prompt.md` is kept, and `config.json` keeps every key the user added, with the
 * assistant section's other fields, as `enabled` becomes true. Answers the folder.
 */
export const prepareAssistant = (storeRoot: string): string => {
  const folder = join(storeRoot, "assistant");
  mkdirSync(folder, { recursive: true });
  new TrustStore(storeRoot).trust(folder);
  const dir = join(folder, identity.projectFolder);
  const configPath = join(dir, "config.json");
  let section: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    const root = recordOf(parseJson(readTextOr(configPath, "")));
    const current = root !== null ? recordOf(root["assistant"]) : null;
    if (current !== null) section = current;
  }
  section["enabled"] = true;
  writeConfig(configPath, section);
  const promptPath = join(dir, "prompt.md");
  if (!existsSync(promptPath)) writeAtomic(promptPath, promptText());
  return folder;
};
