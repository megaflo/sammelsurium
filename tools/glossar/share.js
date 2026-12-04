// A list packed into a link: #/teilen/<payload>. The part after # never reaches a server,
// so a shared list goes from one browser to the other without being uploaded anywhere.
//
// payload = "1" + base64url(deflate-raw(JSON)), the leading digit being the format version.
// JSON: [name, [[label, lang], …], [section name, …], [[section index or -1, cell, …], …]]
// Ids and practice progress are left out: the ids come back from the content, as on import.

import { LANGS, withIds } from "./glossary.js";

const VERSION = "1";

// Links longer than this are not offered: some mail programs and messengers cut or break them.
export const LINK_LIMIT = 60_000;

// A link never unpacks to more than this, whatever it claims to hold.
const MAX_JSON = 16 * 1024 * 1024;

export class ShareError extends Error {}

// ---------- base64url ----------

function toBase64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new ShareError("Der Link ist beschädigt.");
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// ---------- compression ----------

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflate(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_JSON) {
      reader.cancel().catch(() => {});
      throw new ShareError("Die Liste im Link ist zu groß.");
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------- the list ----------

/** The payload for a list ({ columns, sections, entries }) under a name. */
export async function encodeList(name, { columns, sections, entries }) {
  const rows = entries.map((e) => {
    const cells = columns.map((_, i) => e.cells[i] ?? "");
    while (cells.length && !cells[cells.length - 1]) cells.pop();
    return [e.section ?? -1, ...cells];
  });
  const json = JSON.stringify([name, columns.map((c) => (c.lang ? [c.label, c.lang] : [c.label])), sections, rows]);
  return VERSION + toBase64url(await deflate(new TextEncoder().encode(json)));
}

/** The link to open a list on another device, from the address of this page. */
export async function shareLink(base, name, data) {
  const url = new URL(base);
  url.search = "";
  url.hash = `#/teilen/${await encodeList(name, data)}`;
  return url.href;
}

const isText = (v) => typeof v === "string";

/** The list in a payload: { name, columns, sections, entries }. Throws a ShareError for anything else. */
export async function decodeList(payload) {
  const text = String(payload ?? "").trim();
  if (!text) throw new ShareError("Der Link enthält keine Liste.");
  if (text[0] !== VERSION) throw new ShareError("Dieser Link stammt aus einer neueren Fassung von Glossy. Bitte die Seite neu laden.");
  let value;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await inflate(fromBase64url(text.slice(1)))));
  } catch (e) {
    if (e instanceof ShareError) throw e;
    throw new ShareError("Der Link ist beschädigt oder unvollständig. Vielleicht wurde er beim Kopieren abgeschnitten.");
  }

  const bad = () => new ShareError("Der Link enthält keine gültige Liste.");
  if (!Array.isArray(value) || value.length < 4) throw bad();
  const [name, cols, sections, rows] = value;
  if (!isText(name) || !Array.isArray(cols) || !Array.isArray(sections) || !Array.isArray(rows)) throw bad();
  if (cols.length < 2 || !sections.every(isText)) throw bad();
  const columns = cols.map((c) => {
    if (!Array.isArray(c) || !isText(c[0])) throw bad();
    return { label: c[0], lang: isText(c[1]) && LANGS[c[1]] ? c[1] : null };
  });
  const found = rows.map((r) => {
    if (!Array.isArray(r) || !Number.isInteger(r[0]) || r[0] < -1 || r[0] >= sections.length) throw bad();
    const cells = r.slice(1);
    if (cells.length > columns.length || !cells.every(isText)) throw bad();
    return { cells: columns.map((_, i) => cells[i] ?? ""), section: r[0] < 0 ? null : r[0] };
  }).filter((e) => e.cells.filter(Boolean).length >= 2);
  if (!found.length) throw new ShareError("Die Liste im Link hat keine Einträge.");
  return { name, columns, sections, entries: withIds(found) };
}
