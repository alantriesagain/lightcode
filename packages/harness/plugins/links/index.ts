// The shared saved links' tools (ASSISTANT.md, Links): Links, AddLink, UpdateLink and RemoveLink,
// offered by every harness. Links live in the user's records and are written by the hub.

const { str, list } = harness.util;

const STATES = ["unread", "read", "archived"];

const recordOf = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const cut = (text: string, max = 300): string => {
  const one = text.replace(/[ \t\r\n]+/g, " ").trim();
  return one.length > max ? one.slice(0, max) + "..." : one;
};

const linkLine = (link: harness.RecordLink): string => {
  return link.id + " " + link.state + " list=" + link.list + " tags=" + link.tags.join(",") + " " + link.title + " " + link.url + " notes=" + String(link.notes.length);
};

const linkAnswer = (link: harness.RecordLink): string => {
  let line = "Link " + link.id + " (rev " + String(link.rev) + "): " + link.state + " list=" + link.list + " tags=" + link.tags.join(",") + " notes=" + String(link.notes.length) + " " + link.title + " " + link.url;
  if (link.notes.length > 0) {
    const notes: string[] = [];
    for (const note of link.notes) notes.push(note.id + ": " + cut(note.text, 80));
    line += " | " + notes.join("; ");
  }
  return line;
};

const LINKS = {
  type: "object",
  properties: {
    list: { type: "string", description: "Only links in this list." },
    tag: { type: "string", description: "Only links with this tag." },
    state: { type: "string", enum: STATES, description: "unread, read or archived; left out, every link that is not archived." },
    text: { type: "string", description: "Only links whose url, title, description or notes contain this text." },
  },
};

const ADD_LINK = {
  type: "object",
  properties: {
    url: { type: "string", description: "The address, starting with http://, https:// or file://." },
    title: { type: "string", description: "What the link is called." },
    note: { type: "string", description: "A first note about it." },
    tags: { type: "array", items: { type: "string" }, description: "Tags for the link." },
    list: { type: "string", description: "The list it belongs to; left out for none." },
  },
  required: ["url"],
};

const REMOVE_LINK = {
  type: "object",
  properties: {
    id: { type: "string", description: "The link id." },
  },
  required: ["id"],
};

const UPDATE_LINK = {
  type: "object",
  properties: {
    id: { type: "string", description: "The link id." },
    url: { type: "string", description: "A new address, starting with http://, https:// or file://." },
    title: { type: "string", description: "A new title; empty clears it." },
    tags: { type: "array", items: { type: "string" }, description: "The tags, replacing the list." },
    list: { type: "string", description: "The list it belongs to; empty clears it." },
    state: { type: "string", enum: STATES, description: "unread, read or archived." },
    addNote: { type: "string", description: "Text of a new note to add." },
    editNote: {
      type: "object",
      properties: { id: { type: "string", description: "The note id." }, text: { type: "string", description: "The new note text." } },
      required: ["id", "text"],
      description: "Change one note's text.",
    },
    removeNote: { type: "string", description: "The id of a note to remove." },
  },
  required: ["id"],
};

harness.plugin({
  id: "links",
  activate(api) {
    api.tools.add({
      name: "Links",
      category: "links",
      description:
        "List the user's saved links as one line each with id, state, list, tags, title and url and how many notes it has. Every link that is not archived is listed by default; list, tag, state and text (in the url, title, description or notes) filter them.",
      input: LINKS,
      call: async (args) => {
        const wantList = str(args.list).trim();
        const wantTag = str(args.tag).trim();
        const wantState = str(args.state).trim();
        const text = str(args.text).trim().toLowerCase();
        if (wantState.length > 0 && !STATES.includes(wantState)) return "Links needs state one of " + STATES.join(", ") + ".";
        const rows = await api.hub.links();
        const kept: harness.RecordLink[] = [];
        for (const link of rows) {
          if (wantState.length > 0) {
            if (link.state !== wantState) continue;
          } else if (link.state === "archived") continue;
          if (wantList.length > 0 && link.list !== wantList) continue;
          if (wantTag.length > 0 && !link.tags.includes(wantTag)) continue;
          if (text.length > 0) {
            let hit = link.url.toLowerCase().includes(text) || link.title.toLowerCase().includes(text) || link.description.toLowerCase().includes(text);
            if (!hit) {
              for (const note of link.notes) {
                if (note.text.toLowerCase().includes(text)) {
                  hit = true;
                  break;
                }
              }
            }
            if (!hit) continue;
          }
          kept.push(link);
        }
        if (kept.length === 0) return "No links match.";
        const lines: string[] = [];
        for (const link of kept) lines.push(linkLine(link));
        return lines.join("\n");
      },
    });

    api.tools.add({
      name: "AddLink",
      category: "links",
      description:
        "Save a link with a url and optional title, first note, tags and list. A url already saved and not archived answers that link with the new tags merged in and the note added instead of a duplicate. It answers the link (its id included) as it is now, or why not.",
      input: ADD_LINK,
      call: async (args) => {
        const url = str(args.url).trim();
        if (url.length === 0) return "The link was not added: it needs a url.";
        if (!url.startsWith("http://") && !url.startsWith("https://") && !url.startsWith("file://")) return "The link was not added: the url must start with http://, https:// or file://.";
        const change: { url: string; title?: string; note?: string; tags?: string[]; list?: string } = { url };
        if (args.title !== undefined) change.title = str(args.title).trim();
        if (args.note !== undefined) change.note = str(args.note);
        if (args.tags !== undefined) change.tags = list(args.tags).map((v) => String(v));
        if (args.list !== undefined) change.list = str(args.list).trim();
        const link = await api.hub.addLink(change);
        if (link === null) return "The link was not added: no hub answers (start one with lightcode --hub), or the change was refused.";
        return linkAnswer(link);
      },
    });

    api.tools.add({
      name: "UpdateLink",
      category: "links",
      description:
        "Change a saved link's url, title, tags, list or state (unread, read or archived), or its notes with addNote, editNote (an id and new text) and removeNote (an id). Fields left out keep their value; an empty title or list clears it. It answers the link as it is now, or why not.",
      input: UPDATE_LINK,
      call: async (args) => {
        const id = str(args.id).trim();
        if (id.length === 0) return "The link was not updated: it needs a link id.";
        const state = str(args.state).trim();
        if (state.length > 0 && !STATES.includes(state)) return "The link was not updated: state must be one of " + STATES.join(", ") + ".";
        const change: { id: string; url?: string; title?: string; tags?: string[]; list?: string; state?: string; addNote?: string; editNote?: { id: string; text: string }; removeNote?: string } = { id };
        let changed = false;
        if (args.url !== undefined) {
          const url = str(args.url).trim();
          if (url.length === 0) return "The link was not updated: url cannot be empty.";
          change.url = url;
          changed = true;
        }
        if (args.title !== undefined) {
          change.title = str(args.title).trim();
          changed = true;
        }
        if (args.tags !== undefined) {
          change.tags = list(args.tags).map((v) => String(v));
          changed = true;
        }
        if (args.list !== undefined) {
          change.list = str(args.list).trim();
          changed = true;
        }
        if (state.length > 0) {
          change.state = state;
          changed = true;
        }
        if (args.addNote !== undefined) {
          const note = str(args.addNote);
          if (note.length === 0) return "The link was not updated: addNote needs text.";
          change.addNote = note;
          changed = true;
        }
        if (args.editNote !== undefined) {
          const en = recordOf(args.editNote);
          const noteId = en !== null ? str(en["id"]).trim() : "";
          const noteText = en !== null ? str(en["text"]) : "";
          if (noteId.length === 0) return "The link was not updated: editNote needs a note id.";
          change.editNote = { id: noteId, text: noteText };
          changed = true;
        }
        if (args.removeNote !== undefined) {
          const noteId = str(args.removeNote).trim();
          if (noteId.length === 0) return "The link was not updated: removeNote needs a note id.";
          change.removeNote = noteId;
          changed = true;
        }
        if (!changed) return "The link was not updated: give a url, title, tags, list, state, addNote, editNote or removeNote.";
        const link = await api.hub.updateLink(change);
        if (link === null) return "The link was not updated: no hub answers (start one with lightcode --hub), or the change was refused.";
        return linkAnswer(link);
      },
    });

    api.tools.add({
      name: "RemoveLink",
      category: "links",
      description:
        "Remove a saved link for good: its last revision is marked removed and its cover file is deleted, and its url can then be saved again as a new link. Archive (UpdateLink with state archived) keeps the link instead. It answers whether the link was removed, or why not.",
      input: REMOVE_LINK,
      call: async (args) => {
        const id = str(args.id).trim();
        if (id.length === 0) return "The link was not removed: it needs a link id.";
        const ok = await api.hub.removeLink(id);
        if (!ok) return "The link was not removed: no hub answers (start one with lightcode --hub), or the id is unknown or already removed.";
        return "Removed link " + id + ".";
      },
    });
  },
});

export {};
