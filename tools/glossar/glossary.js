// From Word tables to a glossary, and searching it.

// ---------- languages ----------

export const LANGS = {
  de: "Deutsch", en: "Englisch", fr: "Französisch", es: "Spanisch", it: "Italienisch", nl: "Niederländisch",
  pt: "Portugiesisch", pl: "Polnisch", cs: "Tschechisch", sk: "Slowakisch", hu: "Ungarisch", ro: "Rumänisch",
  bg: "Bulgarisch", hr: "Kroatisch", sl: "Slowenisch", da: "Dänisch", sv: "Schwedisch", no: "Norwegisch",
  fi: "Finnisch", el: "Griechisch", tr: "Türkisch", ru: "Russisch", uk: "Ukrainisch", ar: "Arabisch",
  zh: "Chinesisch", ja: "Japanisch",
};

// Header words (folded) → language code. Native names, German, English and French names.
const LANG_WORDS = {
  de: "deutsch german allemand de ger",
  en: "english englisch anglais en eng",
  fr: "francais franzosisch french fr fra",
  es: "espanol spanisch spanish espagnol es spa",
  it: "italiano italienisch italian italien it ita",
  nl: "nederlands niederlandisch dutch neerlandais nl",
  pt: "portugues portugiesisch portuguese portugais pt",
  pl: "polski polnisch polish polonais pl",
  cs: "cestina tschechisch czech tcheque cs cz",
  sk: "slovencina slowakisch slovak slovaque sk",
  hu: "magyar ungarisch hungarian hongrois hu",
  ro: "romana rumanisch romanian roumain ro",
  bg: "bulgarisch bulgarian bulgare bg",
  hr: "hrvatski kroatisch croatian croate hr",
  sl: "slovenscina slowenisch slovenian slovene sl",
  da: "dansk danisch danish danois da",
  sv: "svenska schwedisch swedish suedois sv",
  no: "norsk norwegisch norwegian norvegien no",
  fi: "suomi finnisch finnish finnois fi",
  el: "griechisch greek grec el",
  tr: "turkce turkisch turkish turc tr",
  ru: "russisch russian russe ru",
  uk: "ukrainisch ukrainian ukrainien uk",
  ar: "arabisch arabic arabe ar",
  zh: "chinesisch chinese chinois zh",
  ja: "japanisch japanese japonais ja",
};
const LANG_OF = new Map(Object.entries(LANG_WORDS).flatMap(([code, words]) => words.split(" ").map((w) => [w, code])));

/** The language a header cell names ("Français", "EN", "Deutsch (DE)"), or null. */
export function langOf(label) {
  const f = fold(label).replace(/[^a-z ]+/g, " ").trim();
  if (LANG_OF.has(f)) return LANG_OF.get(f);
  for (const w of f.split(/\s+/)) if (w.length > 2 && LANG_OF.has(w)) return LANG_OF.get(w);
  return null;
}

// ---------- folding ----------

const MARKS = /[̀-ͯ]/g;
const SPECIAL = { "ß": "ss", "œ": "oe", "æ": "ae", "ø": "o", "ł": "l", "đ": "d", "ı": "i", "’": "'", "‘": "'", "‚": "'", "“": '"', "”": '"', "„": '"', "–": "-", "—": "-", "‑": "-" };

function foldChar(c) {
  const l = c.toLowerCase();
  if (SPECIAL[l]) return SPECIAL[l];
  if (/\s/.test(l)) return " ";
  return l.normalize("NFD").replace(MARKS, "");
}

/** Lower case, without accents, ß → ss, œ → oe, one kind of quote and dash, whitespace as single spaces. */
export function fold(s) {
  let out = "";
  for (const c of String(s ?? "")) out += foldChar(c);
  return out.replace(/ +/g, " ").trim();
}

/** fold() with, for every folded character, the index of the original character it came from.
 *  No collapsing or trimming, so the two stay aligned. */
function foldMapped(s) {
  let text = "";
  const map = [];
  let i = 0;
  for (const c of s) {
    const f = foldChar(c);
    text += f;
    for (let k = 0; k < f.length; k++) map.push(i);
    i += c.length;
  }
  map.push(i);
  return { text, map };
}

/** Without spaces and punctuation, so "e-Überweisung", "E Überweisung" and "eÜberweisung" meet. */
export const keyOf = (s) => fold(s).replace(/[\s.\-_()/,:;'"[\]!?*+&]/g, "");

/** keyOf() with umlauts written out (ä → ae), for people who type "Ueberweisung". */
const keyOfSpelled = (s) => keyOf(String(s ?? "").replace(/[äÄ]/g, "ae").replace(/[öÖ]/g, "oe").replace(/[üÜ]/g, "ue"));

// Folded forms of every cell, computed once per entry and kept while the entry lives.
const prepared = new WeakMap();
function prep(entry) {
  let p = prepared.get(entry);
  if (!p) {
    p = entry.cells.map((c) => (c ? { ...foldMapped(c), key: keyOf(c), spelled: keyOfSpelled(c) } : null));
    prepared.set(entry, p);
  }
  return p;
}

// ---------- import ----------

/** FNV-1a, as a short base-36 string. */
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

export const isHeaderRow = (cells) => {
  const filled = cells.filter(Boolean);
  return filled.length >= 2 && filled.every((c) => c.length <= 40 && !c.includes("\n")) && filled.some((c) => langOf(c));
};

/**
 * Turns the tables of a document into a glossary.
 * - columns: the widest row decides how many; labels and languages come from a header row if there is one
 *   (cells naming languages: "Français | Deutsch | English").
 * - Rows with one filled cell are section headings (e.g. a speaker or a topic); the entries below belong to it.
 * - Empty rows are dropped.
 * - Entry ids come from the folded content, so a new version of the file keeps the practice progress of
 *   unchanged entries.
 */
export function buildGlossary(tables) {
  const all = tables.flat().map((r) => r.map((c) => c ?? ""));
  const content = all.filter((r) => r.some(Boolean));
  const width = Math.max(0, ...content.map((r) => r.length));
  if (!content.length || width < 2) return { columns: [], entries: [], sections: [], header: false };

  let columns = Array.from({ length: width }, (_, i) => ({ label: `Spalte ${i + 1}`, lang: null }));
  let header = false;
  const rows = [];
  for (const r of content) {
    const cells = Array.from({ length: width }, (_, i) => r[i] ?? "");
    if (!header && !rows.length && isHeaderRow(cells)) {
      header = true;
      columns = cells.map((c, i) => ({ label: c || `Spalte ${i + 1}`, lang: langOf(c) }));
      continue;
    }
    // A table that repeats the header (one table per page, or a second table) is not an entry.
    if (header && cells.every((c, i) => fold(c) === fold(columns[i].label))) continue;
    rows.push(cells);
  }

  const sections = [];
  const found = [];
  for (const cells of rows) {
    const filled = cells.filter(Boolean);
    if (filled.length === 1) {
      sections.push(filled[0].replace(/\s+/g, " "));
      continue;
    }
    found.push({ cells, section: sections.length ? sections.length - 1 : null });
  }
  return { columns, entries: withIds(found), sections, header };
}

/** Entries ({ cells, section }) with the ids an import gives them: from the content, numbered when it repeats. */
export function withIds(entries) {
  const seen = new Map();
  return entries.map((e) => {
    const base = contentKey(e.cells);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { ...e, id: n ? `${base}-${n}` : base };
  });
}

const contentKey = (cells) => hash(cells.map(fold).join("\u0001"));

// ---------- entries added by hand ----------

/** An entry typed in by the user ({ added: true }), or null if the list has one with the same content.
 *  The id is made like an imported one, so practice progress works the same way. */
export function newEntry(entries, cells, section = null) {
  const base = contentKey(cells);
  if (entries.some((e) => contentKey(e.cells) === base)) return null;
  const taken = new Set(entries.map((e) => e.id));
  let id = base;
  for (let n = 1; taken.has(id); n++) id = `${base}-${n}`;
  return { id, cells: [...cells], section, added: true };
}

/** The entries with one more, placed after the last entry of its section (or of the part before the first section). */
export function insertEntry(entries, entry) {
  let at = -1;
  entries.forEach((e, i) => { if (e.section === entry.section) at = i; });
  if (at < 0) {
    // No entry in that section yet: before the first entry of a later section.
    at = entries.findIndex((e) => entry.section == null ? e.section != null : e.section != null && e.section > entry.section) - 1;
    if (at < -1) at = entries.length - 1;
  }
  return [...entries.slice(0, at + 1), entry, ...entries.slice(at + 1)];
}

/**
 * A new version of a file replaces the list: the entries added by hand to the old version are carried over,
 * into the section of the same name, unless the new file now has an entry with the same content.
 */
export function keepAdded(old, next) {
  const have = new Set(next.entries.map((e) => contentKey(e.cells)));
  const ids = new Set(next.entries.map((e) => e.id));
  let entries = next.entries;
  for (const e of old.entries) {
    if (!e.added || have.has(contentKey(e.cells))) continue;
    const name = e.section != null ? old.sections[e.section] : null;
    const section = name != null && next.sections.includes(name) ? next.sections.indexOf(name) : null;
    const cells = Array.from({ length: next.columns.length }, (_, i) => e.cells[i] ?? "");
    if (cells.filter(Boolean).length < 2) continue;
    let id = e.id;
    for (let n = 1; ids.has(id); n++) id = `${e.id}-${n}`;
    ids.add(id);
    have.add(contentKey(cells));
    entries = insertEntry(entries, { ...e, id, cells, section });
  }
  return entries;
}

// ---------- search ----------

const WORD = /[\p{L}\p{N}]/u;

function tierIn(p, q) {
  if (!p) return null;
  const { text, map } = p;
  const at = text.indexOf(q);
  if (at < 0) return null;
  const end = at + q.length;
  const range = [map[at], map[end]];
  const before = at > 0 ? text[at - 1] : "";
  const trimmed = text.trim();
  if (trimmed === q) return { tier: 0, range };
  if (text.trimStart().startsWith(q)) return { tier: 1, range };
  if (!WORD.test(before)) return { tier: 2, range };
  return { tier: 3, range };
}

/** Where each token first occurs in a cell, as [start, end) ranges in the original text. */
function tokenRanges(p, tokens) {
  if (!p) return [];
  const { text, map } = p;
  const out = [];
  for (const t of tokens) {
    const at = text.indexOf(t);
    if (at >= 0) out.push([map[at], map[at + t.length]]);
  }
  return out;
}

/**
 * Entries matching a query, best first. Like the booth's term search (folded, in every language column),
 * with a ranking for a whole glossary:
 *   0 a cell is the query · 1 a cell starts with it · 2 a word starts with it · 3 it occurs inside a word ·
 *   4 it matches when spaces and punctuation are ignored · 5 every word of the query occurs in the entry.
 * Ties: the earlier column, then the shorter cell, then document order.
 * Each hit carries highlight ranges per cell: { entry, tier, marks: [[[start, end], ...] per cell] }.
 */
export function search(entries, query, sections = []) {
  const q = fold(query);
  if (!q) return entries.map((entry) => ({ entry, tier: 0, marks: entry.cells.map(() => []) }));
  const qKey = keyOf(query);
  const tokens = [...new Set(q.split(" ").filter(Boolean))];
  const hits = [];
  entries.forEach((entry, order) => {
    let best = null;
    const p = prep(entry);
    const marks = entry.cells.map(() => []);
    p.forEach((c, col) => {
      const t = tierIn(c, q);
      if (!t) return;
      marks[col].push(t.range);
      if (!best || t.tier < best.tier) best = { tier: t.tier, col, len: entry.cells[col].length };
    });
    if (!best && qKey.length >= 3) {
      p.forEach((c, col) => {
        if (!best && c && (c.key.includes(qKey) || c.spelled.includes(qKey))) best = { tier: 4, col, len: entry.cells[col].length };
      });
    }
    if (!best && tokens.length > 1) {
      const section = entry.section != null ? fold(sections[entry.section] ?? "") : "";
      const hay = p.map((c) => c?.text ?? "").join(" \u0001 ") + " \u0001 " + section;
      if (tokens.every((t) => hay.includes(t))) {
        best = { tier: 5, col: 0, len: entry.cells.join("").length };
        p.forEach((c, col) => { marks[col] = tokenRanges(c, tokens); });
      }
    }
    if (best) hits.push({ entry, tier: best.tier, col: best.col, len: best.len, order, marks });
  });
  hits.sort((a, b) => a.tier - b.tier || a.col - b.col || a.len - b.len || a.order - b.order);
  return hits.map(({ entry, tier, marks }) => ({ entry, tier, marks }));
}

/** Entries sorted by one column (empty cells last), or in document order when col is null. */
export function sortEntries(entries, col, lang) {
  if (col == null) return entries;
  const coll = new Intl.Collator(lang || undefined, { sensitivity: "base", numeric: true });
  return [...entries].sort((a, b) => {
    const x = a.cells[col];
    const y = b.cells[col];
    if (x && y) return coll.compare(x, y);
    return x ? -1 : y ? 1 : 0;
  });
}

// ---------- export ----------

/**
 * The glossary as the rows of a Word table, in the shape buildGlossary reads back to the same list:
 * a header row that names each column's language, a one-cell row per section, the entries below their section.
 * Labels that do not name their column's language get the language name added ("Begriff (Deutsch)").
 * Without any language the header row is left out, as in a file without one.
 * Returns { header: [label] | null, rows: [{ section: name } | { cells: [text] }] }.
 */
export function exportTable({ columns, sections, entries }) {
  const labels = columns.map((c, i) => {
    const label = (c.label ?? "").replace(/\s+/g, " ").trim();
    const fits = (l) => l && l.length <= 40;
    if (!c.lang) return fits(label) ? label : label.slice(0, 40).trim() || `Spalte ${i + 1}`;
    const name = LANGS[c.lang];
    const generic = !label || /^spalte \d+$/i.test(label);
    const candidates = generic ? [name] : [label, `${label} (${name})`, name];
    return candidates.find((l) => fits(l) && langOf(l) === c.lang) ?? name;
  });
  const header = isHeaderRow(labels) ? labels : null;

  const bySection = new Map();
  for (const e of entries) {
    const k = e.section ?? -1;
    if (!bySection.has(k)) bySection.set(k, []);
    bySection.get(k).push({ cells: columns.map((_, i) => e.cells[i] ?? "") });
  }
  const rows = [...(bySection.get(-1) ?? [])];
  sections.forEach((name, i) => rows.push({ section: name }, ...(bySection.get(i) ?? [])));
  return { header, rows };
}
