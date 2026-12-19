// A page's link metadata, parsed from its HTML and its URL with no DOM and no URL class: the title,
// description, cover image (resolved against the page's URL) and site name. og: first, then
// twitter's, then <title> and the meta description; HTML entities decoded; attribute order and
// quoting varied. The URL is parsed by hand (the native runtime has no URL class the daemon relies on).

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", copy: "©", reg: "®", trade: "™",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", bull: "•", middot: "·", laquo: "«", raquo: "»", times: "×", deg: "°", euro: "€", pound: "£",
};

const charOf = (n: number): string => {
  if (!(n > 0) || n > 0x10ffff) return "";
  if (n < 0x10000) return String.fromCharCode(n);
  const m = n - 0x10000;
  return String.fromCharCode(0xd800 + (m >> 10), 0xdc00 + (m & 0x3ff));
};

/** `s` with its character references decoded. */
export const decodeEntities = (s: string): string => {
  if (!s.includes("&")) return s;
  const refs = /&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g;
  const out: string[] = [];
  let from = 0;
  for (let m = refs.exec(s); m !== null; m = refs.exec(s)) {
    out.push(s.slice(from, m.index));
    const ref = m[1];
    if (ref.startsWith("#x") || ref.startsWith("#X")) out.push(charOf(parseInt(ref.slice(2), 16)));
    else if (ref.startsWith("#")) out.push(charOf(parseInt(ref.slice(1), 10)));
    else {
      const named = NAMED[ref];
      out.push(named !== undefined ? named : m[0]);
    }
    from = m.index + m[0].length;
  }
  out.push(s.slice(from));
  return out.join("");
};

/** `href` against the page at `base`: an absolute address, or "" when it leads nowhere. */
export const resolveUrl = (base: string, href: string): string => {
  const h = href.trim();
  if (h.length === 0 || h.startsWith("#")) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(h)) return h;
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)/.exec(base);
  if (m === null) return h;
  if (h.startsWith("//")) return m[1] + h;
  if (h.startsWith("/")) return m[1] + "//" + m[2] + h;
  if (h.startsWith("?")) return m[1] + "//" + m[2] + m[3] + h;
  const parts = m[3].slice(0, m[3].lastIndexOf("/") + 1).split("/").filter((p) => p.length > 0);
  for (const p of h.split("/")) {
    if (p === "..") parts.pop();
    else if (p !== ".") parts.push(p);
  }
  return m[1] + "//" + m[2] + "/" + parts.join("/");
};

const clean = (text: string): string => decodeEntities(text).replace(/\s+/g, " ").trim();

const attrsOf = (tag: string): Map<string, string> => {
  const attrs = new Map<string, string>();
  const re = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (let m = re.exec(tag); m !== null; m = re.exec(tag)) {
    const key = m[1].toLowerCase();
    if (attrs.has(key)) continue;
    attrs.set(key, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return attrs;
};

/** A page's link metadata: its title, description, cover's original URL (resolved) and site name. */
export class LinkMeta {
  title = "";
  description = "";
  image = "";
  siteName = "";
}

/** `html` (the page at `pageUrl`) as link metadata; each field "" when the page gives none. */
export const parseLinkMeta = (html: string, pageUrl: string): LinkMeta => {
  const meta = new LinkMeta();
  const props = new Map<string, string>();
  const tags = /<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  for (let m = tags.exec(html); m !== null; m = tags.exec(html)) {
    const attrs = attrsOf(m[0]);
    const content = attrs.get("content") ?? "";
    if (content.length === 0) continue;
    let key = attrs.get("property") ?? "";
    if (key.length === 0) key = attrs.get("name") ?? "";
    if (key.length === 0) key = attrs.get("itemprop") ?? "";
    key = key.trim().toLowerCase();
    if (key.length === 0 || props.has(key)) continue;
    props.set(key, clean(content));
  }
  const first = (keys: string[]): string => {
    for (const key of keys) {
      const v = props.get(key);
      if (v !== undefined && v.length > 0) return v;
    }
    return "";
  };
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  meta.title = first(["og:title", "twitter:title"]);
  if (meta.title.length === 0 && titleTag !== null) meta.title = clean(titleTag[1]);
  meta.description = first(["og:description", "twitter:description", "description"]);
  meta.siteName = first(["og:site_name", "twitter:site_name", "twitter:site"]);
  const image = first(["og:image", "twitter:image", "twitter:image:src"]);
  meta.image = image.length > 0 ? resolveUrl(pageUrl, image) : "";
  return meta;
};
