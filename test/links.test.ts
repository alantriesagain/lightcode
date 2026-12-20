// ffi: @lightstart/plugins/native/ffi.json
// The saved links: the metadata parser over fixture HTML; the hub over a temp store with a local
// page server (add, the page read's later revision, cover download and route, non-image cover,
// unreachable page, duplicate url merging tags and adding a note, archived url adding new, notes
// added, edited and removed, refused url and state, removal for good with its cover deleted, a
// removed link hidden and refused, its url added again as new, a late fetch not resurrecting it,
// one line per revision, 401 without the token, HubClient); and the links plugin through the app
// as tasks.test.ts drives it.
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { LinkChange } from "@lightstart/harness/hub/protocol.ts";
import { parseLinkMeta } from "@lightstart/harness/hub/link-meta.ts";
import { LinkNote, LinkRecord } from "@lightstart/harness/conversation/journal-types.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const waitFor = async (what: () => Promise<boolean>, ms = 8000): Promise<boolean> => {
  const start = Date.now();
  while (!(await what()) && Date.now() - start < ms) await new Promise<void>((resolve) => setTimeout(resolve, 20));
  return what();
};

const IMAGE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3, 255, 254]);

const sameBytes = (a: Buffer, b: Buffer): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

class PageServer {
  port = 0;
  private server: ReturnType<typeof createServer> | null = null;

  get base(): string {
    return "http://127.0.0.1:" + String(this.port);
  }

  static async start(): Promise<PageServer> {
    const made = new PageServer();
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/page") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          '<!doctype html><html><head><title>Fallback Title</title>' +
            '<meta content="Fetched &amp; Title" property="og:title">' +
            "<meta name='og:description' content='A &quot;good&quot; page'>" +
            '<meta property="og:image" content="/cover.png">' +
            '<meta property="og:site_name" content="Local Site">' +
            "</head><body>hi</body></html>",
        );
        return;
      }
      if (path === "/bad-cover") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end('<html><head><meta property="og:title" content="Bad Cover Page"><meta property="og:image" content="/cover.txt"></head></html>');
        return;
      }
      if (path === "/simple") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end('<html><head><meta property="og:title" content="Simple Page"></head></html>');
        return;
      }
      if (path === "/slow") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/html" });
          res.end('<html><head><meta property="og:title" content="Slow Page"></head></html>');
        }, 300);
        return;
      }
      if (path === "/cover.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(IMAGE);
        return;
      }
      if (path === "/cover.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("this is not an image");
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve(address !== null && typeof address === "object" ? address.port : 0);
      });
    });
    made.port = port;
    made.server = server;
    return made;
  }

  stop(): void {
    const server = this.server;
    this.server = null;
    if (server !== null) server.close();
  }
}

const main = async (): Promise<void> => {
  // The parser: og first, then twitter, then the title tag and meta description; entities decoded;
  // attribute order and quoting varied; the image resolved against the page's URL.
  const m1 = parseLinkMeta(
    '<html><head><title>Fallback &amp; Co</title>' +
      "<META property='og:description' content='An &#39;odd&#39; &amp; nice page'>" +
      '<meta content="/img/cover.png" property = "og:image">' +
      '<meta content="Example Site" property="og:site_name">' +
      '<meta content="OG Title" property="og:title">' +
      '<meta name="twitter:title" content="Twitter Title">' +
      '<meta name="description" content="Meta desc">' +
      "</head></html>",
    "http://example.test/articles/one.html",
  );
  eq("og: fields win over twitter and the fallbacks", [m1.title, m1.description, m1.siteName].join(" | "), "OG Title | An 'odd' & nice page | Example Site");
  eq("a root-relative image resolves against the page", m1.image, "http://example.test/img/cover.png");

  const m2 = parseLinkMeta(
    '<html><head><title>Fallback Title</title>' +
      '<meta content="Twitter &amp; Title" name="twitter:title">' +
      "<meta content='Twitter desc' name='twitter:description'>" +
      '<meta content="../img/pic.jpg" name="twitter:image">' +
      '<meta content="Twitter Site" name="twitter:site_name">' +
      '<meta name="description" content="Meta desc">' +
      "</head></html>",
    "http://example.test/a/b/page.html",
  );
  eq("twitter: fields are next", [m2.title, m2.description, m2.siteName].join(" | "), "Twitter & Title | Twitter desc | Twitter Site");
  eq("a relative image resolves against the page's folder", m2.image, "http://example.test/a/img/pic.jpg");

  const m3 = parseLinkMeta('<html><head><title>Tag &amp; Title</title><meta name="description" content="Meta &lt;desc&gt;"></head></html>', "http://example.test/x");
  eq("the title tag and meta description are the fallback", [m3.title, m3.description, m3.image, m3.siteName].join(" | "), "Tag & Title | Meta <desc> |  | ");

  const m4 = parseLinkMeta('<meta property="og:image" content="//cdn.example.test/pic.png">', "https://example.test/x");
  eq("a protocol-relative image keeps the page's scheme", m4.image, "https://cdn.example.test/pic.png");

  const base = mkdtempSync(join(tmpdir(), "lightcode-links-"));
  const store = join(base, "store");
  const records = join(base, "records");
  mkdirSync(store, { recursive: true });
  mkdirSync(records, { recursive: true });
  const pages = await PageServer.start();

  const options = new HubOptions();
  options.recordsRoot = records;
  const hub = await startHub(store, options);
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(store);
  const hubBase = "http://127.0.0.1:" + String(hub.port);

  eq("links need the hub's token", String((await fetch(hubBase + "/api/links")).status), "401");

  const add = new LinkChange();
  add.url = pages.base + "/page";
  add.note = "first note";
  add.tags = ["read-later"];
  add.by = "user";
  const added = await client.addLink(add);
  ok(
    "add answers before the page read, with its first note",
    added !== null && added.rev === 1 && added.fetchedMs === 0 && added.title === "" && added.notes.length === 1 && added.notes[0].id.startsWith("n-") && added.notes[0].text === "first note",
  );
  const firstId = added !== null ? added.id : "";
  const latest = async (id: string): Promise<LinkRecord | null> => {
    for (const l of await client.links()) if (l.id === id) return l;
    return null;
  };
  let first = added;
  ok(
    "the page read appends a later revision",
    await waitFor(async () => {
      const l = await latest(firstId);
      if (l !== null) first = l;
      return l !== null && l.fetchedMs > 0;
    }),
  );
  ok(
    "the page fills the empty title, description, siteName, image and cover",
    first !== null &&
      first.rev === 2 &&
      first.title === "Fetched & Title" &&
      first.description === 'A "good" page' &&
      first.siteName === "Local Site" &&
      first.image === pages.base + "/cover.png" &&
      first.cover === firstId + ".png" &&
      first.fetchedMs > 0 &&
      first.notes.length === 1 &&
      first.tags.join(",") === "read-later",
  );
  ok("the cover is saved as a file under records/links", first !== null && sameBytes(readFileSync(join(records, "links", first.cover)), IMAGE));

  const cover = await new Promise<{ status: number; type: string; body: Buffer }>((resolve) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: hub.port, path: "/api/links/cover?id=" + encodeURIComponent(firstId), method: "GET", headers: { authorization: "Bearer " + hub.token } },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", () => resolve({ status: 0, type: "", body: Buffer.alloc(0) }));
    req.end();
  });
  ok("the cover route answers the saved image's bytes and type", cover.status === 200 && cover.type === "image/png" && sameBytes(cover.body, IMAGE));
  eq("the cover route needs the hub's token", String((await fetch(hubBase + "/api/links/cover?id=" + encodeURIComponent(firstId))).status), "401");

  const badCover = new LinkChange();
  badCover.url = pages.base + "/bad-cover";
  badCover.by = "user";
  const badAdded = await client.addLink(badCover);
  const badId = badAdded !== null ? badAdded.id : "";
  await waitFor(async () => {
    const l = await latest(badId);
    return l !== null && l.fetchedMs > 0;
  });
  const badPage = await latest(badId);
  ok(
    "a non-image cover is refused while the page metadata is kept",
    badPage !== null && badPage.title === "Bad Cover Page" && badPage.image === pages.base + "/cover.txt" && badPage.cover === "",
  );

  const unreachable = new LinkChange();
  unreachable.url = "http://127.0.0.1:1/unreachable";
  unreachable.title = "Kept title";
  unreachable.by = "user";
  const unreachableAdded = await client.addLink(unreachable);
  const unreachableId = unreachableAdded !== null ? unreachableAdded.id : "";
  await waitFor(async () => {
    const l = await latest(unreachableId);
    return l !== null && l.fetchedMs > 0;
  });
  const failed = await latest(unreachableId);
  ok(
    "an unreachable url leaves fetchedMs set and nothing else changed",
    failed !== null && failed.rev === 2 && failed.title === "Kept title" && failed.description === "" && failed.image === "" && failed.siteName === "" && failed.cover === "",
  );

  const again = new LinkChange();
  again.url = pages.base + "/page";
  again.tags = ["tag-a", "read-later"];
  again.note = "second note";
  again.by = "user";
  const merged = await client.addLink(again);
  ok(
    "the same url merges tags and adds the note without a duplicate",
    merged !== null &&
      merged.id === firstId &&
      merged.tags.join(",") === "read-later,tag-a" &&
      merged.notes.length === 2 &&
      merged.notes[0].text === "first note" &&
      merged.notes[1].text === "second note" &&
      merged.notes[1].id.startsWith("n-") &&
      merged.title === "Fetched & Title",
  );

  const simple = new LinkChange();
  simple.url = pages.base + "/simple";
  simple.by = "user";
  const simpleAdded = await client.addLink(simple);
  const simpleId = simpleAdded !== null ? simpleAdded.id : "";
  await waitFor(async () => {
    const l = await latest(simpleId);
    return l !== null && l.fetchedMs > 0;
  });
  const archive = new LinkChange();
  archive.id = simpleId;
  archive.state = "archived";
  archive.by = "user";
  ok("a link can be archived", (await client.updateLink(archive)) !== null);
  const readd = new LinkChange();
  readd.url = pages.base + "/simple";
  readd.by = "user";
  const newOne = await client.addLink(readd);
  ok("an archived url's add makes a new link", newOne !== null && newOne.id !== simpleId && newOne.state === "unread" && newOne.rev === 1);
  const newId = newOne !== null ? newOne.id : "";
  await waitFor(async () => {
    const l = await latest(newId);
    return l !== null && l.fetchedMs > 0;
  });

  const addNote = new LinkChange();
  addNote.id = firstId;
  addNote.addNote = "third note";
  addNote.hasAddNote = true;
  addNote.by = "user";
  const noted = await client.updateLink(addNote);
  const thirdId = noted !== null && noted.notes.length === 3 ? noted.notes[2].id : "";
  ok("a note is added", noted !== null && noted.notes.length === 3 && noted.notes[2].text === "third note" && thirdId.length > 0);
  const editNote = new LinkChange();
  editNote.id = firstId;
  editNote.editNoteId = thirdId;
  editNote.editNoteText = "third note edited";
  editNote.hasEditNote = true;
  editNote.by = "user";
  const edited = await client.updateLink(editNote);
  ok("a note is edited in place", edited !== null && edited.notes.length === 3 && edited.notes[2].id === thirdId && edited.notes[2].text === "third note edited");
  const removeNote = new LinkChange();
  removeNote.id = firstId;
  removeNote.removeNote = thirdId;
  removeNote.hasRemoveNote = true;
  removeNote.by = "user";
  const removed = await client.updateLink(removeNote);
  ok("a note is removed", removed !== null && removed.notes.length === 2 && removed.notes[0].text === "first note" && removed.notes[1].text === "second note");

  const badUrl = new LinkChange();
  badUrl.url = "ftp://example.test/file";
  badUrl.by = "user";
  ok("a bad url is refused", (await client.addLink(badUrl)) === null);
  const badState = new LinkChange();
  badState.id = firstId;
  badState.state = "somewhere";
  badState.by = "user";
  ok("a bad state is refused", (await client.updateLink(badState)) === null);

  const all = await client.links();
  let expected = 0;
  for (const l of all) expected += l.rev;
  const lines = readFileSync(join(records, "links.jsonl"), "utf8").split("\n").filter((line: string) => line.length > 0);
  eq("the file holds one line per revision", String(lines.length), String(expected));
  const raw = JSON.parse((await (await fetch(hubBase + "/api/links", { headers: { authorization: "Bearer " + hub.token } })).text()) as string) as { links?: unknown };
  const rawList = Array.isArray(raw.links) ? raw.links : [];
  const rawFirst = recordOf(rawList.find((v: unknown) => recordOf(v)?.["id"] === firstId));
  ok("the links route answers every link's latest revision in a links list", rawList.length === all.length && rawFirst !== null && Array.isArray(rawFirst["notes"]) && typeof rawFirst["fetchedMs"] === "number");
  ok("links are newest first", all.length >= 2 && all[0].createdMs >= all[all.length - 1].createdMs);

  // Removal for good: one last revision with removed true, the cover deleted, hidden and refused.
  const coverName = first !== null ? first.cover : "";
  const beforeRemove = await latest(firstId);
  const linesBeforeRemove = readFileSync(join(records, "links.jsonl"), "utf8").split("\n").filter((line: string) => line.length > 0).length;
  eq(
    "removing a link needs the hub's token",
    String((await fetch(hubBase + "/api/links/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: firstId, by: "user" }) })).status),
    "401",
  );
  const removeRes = await fetch(hubBase + "/api/links/remove", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ id: firstId, by: "user" }),
  });
  const removeJson = recordOf(JSON.parse(await removeRes.text()));
  ok("remove answers { ok: true, id }", removeRes.status === 200 && removeJson !== null && removeJson["ok"] === true && removeJson["id"] === firstId);
  ok("a removed link is left out of the list", !(await client.links()).some((l: LinkRecord) => l.id === firstId));
  const afterRemoveLines = readFileSync(join(records, "links.jsonl"), "utf8").split("\n").filter((line: string) => line.length > 0);
  const lastOfFirst = recordOf(JSON.parse(afterRemoveLines[afterRemoveLines.length - 1]));
  ok(
    "removal writes one revision with removed true",
    afterRemoveLines.length === linesBeforeRemove + 1 && beforeRemove !== null && lastOfFirst !== null && lastOfFirst["id"] === firstId && lastOfFirst["removed"] === true && lastOfFirst["rev"] === beforeRemove.rev + 1,
  );
  ok("removal deletes the cover file", coverName.length > 0 && !existsSync(join(records, "links", coverName)));
  const updateRemoved = new LinkChange();
  updateRemoved.id = firstId;
  updateRemoved.title = "Nope";
  updateRemoved.by = "user";
  ok("updating a removed link is refused", (await client.updateLink(updateRemoved)) === null);
  const updateRemovedRaw = await fetch(hubBase + "/api/links/update", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify(updateRemoved.toJson()),
  });
  const updateRemovedJson = recordOf(JSON.parse(await updateRemovedRaw.text()));
  ok("the refusal says the link was removed", updateRemovedRaw.status === 400 && updateRemovedJson !== null && String(updateRemovedJson["error"] ?? "").includes("removed"));
  const removeAgainRes = await fetch(hubBase + "/api/links/remove", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ id: firstId, by: "user" }),
  });
  const removeAgainJson = recordOf(JSON.parse(await removeAgainRes.text()));
  ok("removing a removed link answers 404 { error }", removeAgainRes.status === 404 && removeAgainJson !== null && String(removeAgainJson["error"] ?? "").includes("removed"));
  const coverAfterRemove = await fetch(hubBase + "/api/links/cover?id=" + encodeURIComponent(firstId), { headers: { authorization: "Bearer " + hub.token } });
  eq("the cover route answers 404 for a removed link", String(coverAfterRemove.status), "404");
  const readdRemoved = new LinkChange();
  readdRemoved.url = pages.base + "/page";
  readdRemoved.by = "user";
  const fresh = await client.addLink(readdRemoved);
  ok("adding a removed link's url makes a new link", fresh !== null && fresh.id !== firstId && fresh.rev === 1 && !fresh.removed);
  const freshId = fresh !== null ? fresh.id : "";
  await waitFor(async () => {
    const l = await latest(freshId);
    return l !== null && l.fetchedMs > 0;
  });
  const slow = new LinkChange();
  slow.url = pages.base + "/slow";
  slow.title = "Slow kept";
  slow.by = "user";
  const slowAdded = await client.addLink(slow);
  const slowId = slowAdded !== null ? slowAdded.id : "";
  ok("a slow page's link can be removed before its fetch finishes", slowId.length > 0 && (await client.removeLink(slowId, "user")));
  await new Promise<void>((resolve) => setTimeout(resolve, 700));
  const slowAfter = readFileSync(join(records, "links.jsonl"), "utf8")
    .split("\n")
    .filter((line: string) => line.length > 0)
    .map((line: string) => recordOf(JSON.parse(line)))
    .filter((r: Record<string, unknown> | null) => r !== null && r["id"] === slowId);
  ok(
    "a late fetch does not resurrect a removed link",
    !(await client.links()).some((l: LinkRecord) => l.id === slowId) && slowAfter.length === 2 && slowAfter[slowAfter.length - 1]?.["removed"] === true && slowAfter[slowAfter.length - 1]?.["fetchedMs"] === 0,
  );

  // The plugin through the app, as tasks.test.ts drives it: seeded links over an in-process hub.
  hub.stop();
  const plugBase = mkdtempSync(join(tmpdir(), "lightcode-links-plugin-"));
  const plugRoot = join(plugBase, "records");
  const plugHub = join(plugBase, "hub-store");
  const plugFolder = join(plugBase, "alpha");
  const plugHome = join(plugBase, "home");
  mkdirSync(plugRoot, { recursive: true });
  mkdirSync(plugHub, { recursive: true });
  mkdirSync(plugFolder, { recursive: true });
  mkdirSync(plugHome, { recursive: true });

  const seedLink = (id: string, url: string, title: string, description: string, state: string, list: string, tags: string[], notes: string[], createdMs: number): LinkRecord => {
    const l = new LinkRecord();
    l.id = id;
    l.rev = 1;
    l.url = url;
    l.title = title;
    l.description = description;
    l.state = state;
    l.list = list;
    l.tags = tags;
    l.by = "user";
    l.cover = "";
    l.fetchedMs = createdMs;
    l.createdMs = createdMs;
    l.updatedMs = createdMs;
    let n = 0;
    for (const text of notes) {
      const note = new LinkNote();
      n++;
      note.id = "n-" + String(createdMs) + "-" + String(n);
      note.text = text;
      note.createdMs = createdMs;
      note.updatedMs = createdMs;
      l.notes.push(note);
    }
    return l;
  };
  const seeded = [
    seedLink("l-1", "https://example.test/alpha", "Alpha", "An alpha page", "unread", "Inbox", ["work", "reading"], ["note about widgets"], 1000),
    seedLink("l-2", "https://example.test/beta", "Beta", "A beta page", "archived", "Inbox", ["work"], [], 2000),
    seedLink("l-3", "https://example.test/gamma", "Gamma", "Other page", "read", "Later", ["work"], [], 3000),
  ];
  const seedLines: string[] = [];
  for (const l of seeded) seedLines.push(JSON.stringify(l.toJson()));
  writeFileSync(join(plugRoot, "links.jsonl"), seedLines.join("\n") + "\n");

  const plugOptions = new HubOptions();
  plugOptions.recordsRoot = plugRoot;
  const ph = await startHub(plugHub, plugOptions);
  if (typeof ph === "string") throw new Error(ph);

  const w = await openLightcode({ folder: plugFolder, recordsRoot: plugRoot, hubRoot: plugHub });
  await w.host.session.useStore(new Store(plugHome));
  const url = await w.js.mcp.start();
  const token = w.js.mcp.tokenFor("claude");
  let rpc = 0;
  const post = (body: string): Promise<string> =>
    new Promise((resolve) => {
      const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
      const req = httpRequest(
        { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token } },
        (res: IncomingMessage) => {
          let text = "";
          res.on("data", (c: Buffer) => {
            text += c.toString("utf8");
          });
          res.on("end", () => resolve(text));
        },
      );
      req.on("error", (e: Error) => resolve("error " + e.message));
      req.end(body);
    });
  const call = async (name: string, args: unknown): Promise<{ text: string; error: boolean }> => {
    const answer = await post(JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }));
    const line = answer.split("\n").find((l) => l.startsWith("data: "));
    if (line === undefined) return { text: answer, error: true };
    const v = JSON.parse(line.slice(6)) as { result?: { content: { text: string }[]; isError: boolean } };
    return { text: (v.result?.content ?? []).map((part) => part.text).join(""), error: v.result?.isError === true };
  };
  const tools = await post('{"jsonrpc":"2.0","id":99,"method":"tools/list"}');
  for (const name of ["Links", "AddLink", "UpdateLink", "RemoveLink"]) ok("the " + name + " tool is offered by every harness", tools.includes('"name":"' + name + '"'));

  const listed = await call("Links", {});
  ok("Links lists every link that is not archived with its fields and note count", listed.text.includes("l-1 unread list=Inbox tags=work,reading Alpha https://example.test/alpha notes=1") && listed.text.includes("l-3 read list=Later tags=work Gamma https://example.test/gamma notes=0") && !listed.text.includes("l-2"));
  const archived = await call("Links", { state: "archived" });
  ok("Links filters by state", archived.text.includes("l-2 archived") && !archived.text.includes("l-1"));
  const byTag = await call("Links", { tag: "reading" });
  ok("Links filters by tag", byTag.text.includes("l-1") && !byTag.text.includes("l-3"));
  const byList = await call("Links", { list: "Later" });
  ok("Links filters by list", byList.text.includes("l-3") && !byList.text.includes("l-1"));
  const byNote = await call("Links", { text: "widgets" });
  ok("Links text finds a note's text", byNote.text.includes("l-1") && !byNote.text.includes("l-3"));
  const byDesc = await call("Links", { text: "other page" });
  ok("Links text finds the description", byDesc.text.includes("l-3") && !byDesc.text.includes("l-1"));

  const addedTool = await call("AddLink", { url: "file:///plugin-test", title: "Gamma", note: "a first note", tags: ["work"], list: "Inbox" });
  const plugNewId = /^Link (\S+)/.exec(addedTool.text)?.[1] ?? "";
  ok("AddLink saves a link and answers it with notes and fields", plugNewId.length > 0 && addedTool.text.includes("list=Inbox tags=work notes=1 Gamma file:///plugin-test"));
  const againTool = await call("AddLink", { url: "file:///plugin-test", tags: ["more"], note: "second note" });
  ok("AddLink on the same url merges tags and adds the note", againTool.text.startsWith("Link " + plugNewId + " ") && againTool.text.includes("tags=work,more notes=2"));

  const plugClient = new HubClient(plugHub);
  const currentNew = async (): Promise<LinkRecord | null> => {
    for (const l of await plugClient.links()) if (l.id === plugNewId) return l;
    return null;
  };
  const afterAdd = await currentNew();
  const addNoteTool = await call("UpdateLink", { id: plugNewId, addNote: "third note" });
  ok("UpdateLink adds a note", addNoteTool.text.includes("notes=3"));
  const withThree = await currentNew();
  const noteId = withThree !== null && withThree.notes.length === 3 ? withThree.notes[2].id : "";
  const editTool = await call("UpdateLink", { id: plugNewId, editNote: { id: noteId, text: "third note edited" } });
  ok("UpdateLink edits a note", editTool.text.includes("notes=3") && editTool.text.includes("third note edited"));
  const removedTool = await call("UpdateLink", { id: plugNewId, removeNote: noteId });
  ok("UpdateLink removes a note", removedTool.text.includes("notes=2") && !removedTool.text.includes("third note"));
  const changed = await call("UpdateLink", { id: plugNewId, title: "Gamma 2", list: "Later", state: "read", tags: ["done"] });
  ok("UpdateLink changes fields", changed.text.includes("read list=Later tags=done notes=2 Gamma 2"));
  const badStateTool = await call("UpdateLink", { id: plugNewId, state: "bogus" });
  ok("UpdateLink refuses a bad state", badStateTool.text.includes("not updated") && badStateTool.text.includes("state must be one of unread, read, archived"));
  const badUrlTool = await call("AddLink", { url: "nope" });
  ok("AddLink refuses a bad url", badUrlTool.text.includes("not added") && badUrlTool.text.includes("http://, https:// or file://"));
  const afterAll = await currentNew();
  ok("the plugin's changes reached the hub", afterAdd !== null && afterAll !== null && afterAll.title === "Gamma 2" && afterAll.state === "read" && afterAll.list === "Later" && afterAll.tags.join(",") === "done");
  const removeLinkTool = await call("RemoveLink", { id: plugNewId });
  ok("RemoveLink removes the link for good", removeLinkTool.text.includes("Removed link " + plugNewId) && (await currentNew()) === null && !(await call("Links", { state: "read" })).text.includes(plugNewId));
  const removeLinkAgain = await call("RemoveLink", { id: plugNewId });
  ok("RemoveLink refuses a removed link", removeLinkAgain.text.includes("not removed"));

  closeLightcode(w);
  ph.stop();
  rmSync(plugBase, { recursive: true, force: true });
  pages.stop();
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
