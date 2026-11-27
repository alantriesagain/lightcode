// The RequestAccess tool for every agent (ASSISTANT.md, Folders and access): an agent that needs
// to write outside the session's folders asks, the request opens in the panel as category "access",
// and a grant adds the folder for the next turn. With the user's setting "assistant", the user's
// assistant is asked too, through the hub; whichever answers first settles the request.

const GRANT = "Grant write access";
const DENY = "Deny";

const { str } = lightcode.util;

const INPUT = {
  type: "object",
  properties: {
    path: { type: "string", description: "The folder, absolute or relative to the session's first folder." },
    reason: { type: "string", description: "Why you need to write there." },
  },
  required: ["path", "reason"],
};

lightcode.plugin({
  id: "access",
  activate(api) {
    /** Whether `path` is an existing folder (a file, or nothing there, is not). */
    const isFolder = (path: string): boolean => {
      if (path === "/") return true;
      if (api.fs.stat(path) === null) return false;
      const at = path.lastIndexOf("/");
      const parent = at <= 0 ? "/" : path.slice(0, at);
      const name = path.slice(at + 1);
      for (const entry of api.fs.list(parent)) if (entry.name === name) return !entry.file;
      return false;
    };

    /** Ask the user's assistant about the request; nothing without the setting or a hub. */
    const offerToAssistant = async (key: string, path: string, reason: string): Promise<void> => {
      const rules = api.scope.state().rules;
      let target = "";
      for (const live of await api.hub.live()) {
        if (live.assistant && live.key.length > 0) {
          target = live.key;
          break;
        }
      }
      if (target.length === 0) return;
      const listed = rules.length > 0 ? rules.map((rule) => "- " + rule).join("\n") : "- none";
      const text =
        "Access request from " +
        key +
        " for write access to " +
        path +
        ".\nWhy: " +
        reason +
        "\nThe user's rules:\n" +
        listed +
        "\nAnswer with AnswerAccess for " +
        key +
        " and " +
        path +
        ", or leave it to the user.";
      await api.hub.send(target, text);
    };

    api.tools.add({
      name: "RequestAccess",
      category: "access",
      description:
        "You are locked to this session's folders: you may read anywhere, but you may write only inside them. When you need to write somewhere else, call RequestAccess with the folder and why, then wait for the answer. Never work around the lock.",
      input: INPUT,
      call: async (args) => {
        const typed = str(args.path).trim();
        const reason = str(args.reason).trim();
        if (typed.length === 0) throw new Error("it needs a path");
        if (reason.length === 0) throw new Error("it needs a reason");
        const home = api.fs.home();
        const expanded = typed === "~" ? home : typed.startsWith("~/") ? home + typed.slice(1) : typed;
        const first = api.folders.list()[0] ?? "";
        const wanted = expanded.startsWith("/") ? expanded : first + "/" + expanded;
        const path = api.fs.realpath(wanted);
        if (api.folders.list().includes(path)) return "The folder " + path + " is already writable: it is one of this session's folders.";
        if (!isFolder(path)) return "The folder " + path + " does not exist, so it was not requested.";

        const session = api.agent.info().id + "-" + api.agent.sessionId();
        const pending = api.conversation.ask({
          category: "access",
          name: "RequestAccess",
          input: { path: path, reason: reason },
          questions: [
            {
              question: "Grant write access to " + path + "? " + reason,
              header: "Access",
              options: [
                { label: GRANT, description: "The folder is added, and the agent gets it when this turn ends." },
                { label: DENY, description: "The agent keeps working inside the folders it has." },
              ],
            },
          ],
        });
        if (api.scope.state().answers === "assistant") await offerToAssistant(session, path, reason);
        const reply = await pending;
        if (reply.state === "cancelled") return "The request for write access to " + path + " was withdrawn before an answer.";
        const labels = reply.answers.length > 0 ? reply.answers[0].labels : [];
        if (reply.state === "answered" && labels.includes(GRANT)) {
          api.folders.add(path);
          return "Write access to " + path + " is granted. The folder is added, and you get it when this turn ends.";
        }
        const why = reply.message.trim();
        return "Write access to " + path + " was denied." + (why.length > 0 ? " The answer: " + why : "");
      },
    });
  },
});

export {};
