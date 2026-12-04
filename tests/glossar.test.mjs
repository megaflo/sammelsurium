import test from "node:test";
import assert from "node:assert/strict";
import { docxProperties, docxTables, readTables, tableDocx, unzipFile, DocxError } from "../tools/glossar/docx.js";
import { buildGlossary, exportTable, insertEntry, keepAdded, newEntry, search, sortEntries, fold, keyOf, langOf } from "../tools/glossar/glossary.js";
import { schedule, sessionQueue, srsStats, isDue } from "../tools/glossar/srs.js";
import { decodeList, encodeList, shareLink, LINK_LIMIT, ShareError } from "../tools/glossar/share.js";

// ---------- a tiny zip writer, to build .docx files in the test ----------

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
async function deflateRaw(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function zip(files, { store = false } = {}) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = enc.encode(text);
    const data = store ? raw : await deflateRaw(raw);
    const nm = enc.encode(name);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(8, store ? 0 : 8, true);
    head.setUint32(14, crc32(raw), true);
    head.setUint32(18, data.length, true);
    head.setUint32(22, raw.length, true);
    head.setUint16(26, nm.length, true);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(10, store ? 0 : 8, true);
    cd.setUint32(16, crc32(raw), true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, raw.length, true);
    cd.setUint16(28, nm.length, true);
    cd.setUint32(42, offset, true);
    parts.push(new Uint8Array(head.buffer), nm, data);
    central.push(new Uint8Array(cd.buffer), nm);
    offset += 30 + nm.length + data.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Object.keys(files).length, true);
  end.setUint16(10, Object.keys(files).length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}

// ---------- WordprocessingML builders ----------

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// A paragraph with tab stops in its properties (formatting, not text) and the text split over two runs.
const p = (text) => {
  const mid = Math.ceil(text.length / 2);
  return `<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>` +
    `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${esc(text.slice(0, mid))}</w:t></w:r>` +
    `<w:r><w:t>${esc(text.slice(mid))}</w:t></w:r></w:p>`;
};
const tc = (inner, props = "") => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/>${props}</w:tcPr>${inner}</w:tc>`;
const cellOf = (c) => (Array.isArray(c) ? c.map(p).join("") : c === "" ? "<w:p/>" : p(c));
const tr = (cells, spanFirst = false) => `<w:tr>${cells.map((c, i) => tc(cellOf(c), i === 0 && spanFirst ? '<w:gridSpan w:val="2"/>' : "")).join("")}</w:tr>`;
const doc = (body) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${NS}><w:body>${body}<w:sectPr/></w:body></w:document>`;
const tbl = (rows) => `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="1000"/><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>${rows.join("")}</w:tbl>`;

const sample = () => doc(p("Glossar Ärztetag") + tbl([
  tr(["Français", "Deutsch", "English"], true),
  tr(["Médecin généraliste (omnipraticien)", "Allgemeinarzt / Arzt für Allgemeinmedizin", "General Practitioner (GP)"], true),
  tr(["", "", ""]),
  tr(["JÄGER DE", "", ""], true),
  tr(["Le trésorier", "Der Schatzmeister", "Treasurer"]),
  tr(["EANA Bureau", ["EANA Vorstand", "Präsident: X", "", "Hauptversammlung"], ["EANA Board", "President"]]),
  tr(["Contraintes budgétaires", "Budgetzwänge & Budgetbeschränkungen", "Budgetary constraints"]),
  tr(["Orientation médicale électronique", "E-Überweisung", "e-referral"]),
  tr(["Le trésorier", "Der Schatzmeister", "Treasurer"]),
]));

test("reads the table of a .docx: cells in order, paragraphs as lines, tab stops are not text", async () => {
  const bytes = await zip({ "[Content_Types].xml": "<Types/>", "word/document.xml": sample() });
  const tables = await docxTables(bytes);
  assert.equal(tables.length, 1);
  const rows = tables[0];
  assert.equal(rows.length, 9);
  assert.deepEqual(rows[0], ["Français", "Deutsch", "English"]);
  assert.deepEqual(rows[2], ["", "", ""]);
  assert.deepEqual(rows[5][1], "EANA Vorstand\nPräsident: X\n\nHauptversammlung");
  assert.equal(rows[6][1], "Budgetzwänge & Budgetbeschränkungen");
  // stored (uncompressed) entries work too
  const stored = await zip({ "word/document.xml": sample() }, { store: true });
  assert.deepEqual(await docxTables(stored), tables);
});

test("run-level tabs and breaks, vertical merges, nested tables, deletions and fallbacks", () => {
  const xml = doc(`<w:tbl>
    <w:tr>${tc('<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/><w:t>c</w:t></w:r></w:p>')}${tc('<w:p><w:r><w:t>x</w:t><w:noBreakHyphen/><w:t>y</w:t></w:r></w:p>', '<w:vMerge w:val="restart"/>')}</w:tr>
    <w:tr>${tc(p("zwei"))}${tc("<w:p/>", "<w:vMerge/>")}</w:tr>
    <w:tr>${tc(p("außen") + `<w:tbl><w:tr>${tc(p("innen"))}</w:tr></w:tbl>`)}${tc('<w:p><w:del><w:r><w:delText>alt</w:delText></w:r></w:del><w:r><w:t>neu</w:t></w:r></w:p>')}</w:tr>
    <w:tr>${tc('<w:p><w:r><mc:AlternateContent><mc:Choice><w:t>eins</w:t></mc:Choice><mc:Fallback><w:t>eins</w:t></mc:Fallback></mc:AlternateContent></w:r></w:p>')}${tc("<w:p><w:r><w:t>&lt;Tom &amp; Jerry&gt; &#233;t&#xE9;</w:t></w:r></w:p>")}</w:tr>
  </w:tbl>`.replace(/>\s+</g, "><"));
  const [rows] = readTables(xml);
  assert.deepEqual(rows[0], ["a b\nc", "x-y"]);
  assert.deepEqual(rows[1], ["zwei", "x-y"]);
  assert.deepEqual(rows[2], ["außen\ninnen", "neu"]);
  assert.deepEqual(rows[3], ["eins", "<Tom & Jerry> été"]);
});

test("explains files that are not .docx", async () => {
  const doc97 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
  await assert.rejects(docxTables(doc97), (e) => e instanceof DocxError && e.code === "old-format");
  await assert.rejects(docxTables(new TextEncoder().encode("hello world, not a zip")), (e) => e instanceof DocxError && e.code === "not-docx");
  const noDoc = await zip({ "xl/workbook.xml": "<x/>" });
  await assert.rejects(docxTables(noDoc), (e) => e instanceof DocxError && e.code === "not-docx");
  assert.equal(await unzipFile(noDoc, "missing.xml"), null);
});

test("glossary: header languages, sections from one-cell rows, stable ids", async () => {
  const tables = await docxTables(await zip({ "word/document.xml": sample() }));
  const g = buildGlossary(tables);
  assert.equal(g.header, true);
  assert.deepEqual(g.columns.map((c) => c.lang), ["fr", "de", "en"]);
  assert.deepEqual(g.sections, ["JÄGER DE"]);
  assert.equal(g.entries.length, 6);
  assert.equal(g.entries[0].section, null);
  assert.equal(g.entries[1].section, 0);
  // the duplicate row gets its own id; ids do not depend on position or formatting
  const ids = g.entries.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[5], `${ids[1]}-1`);
  const again = buildGlossary([[["Français", "Deutsch", "English"], ["X", "Y", "Z"], ["Le  Trésorier ", "der schatzmeister", "TREASURER"]]]);
  assert.equal(again.entries[1].id, ids[1]);
});

test("glossary without a header row, and tables that repeat the header", () => {
  const g = buildGlossary([[["Haus", "house"], ["Baum", "tree", "arbre"]]]);
  assert.equal(g.header, false);
  assert.deepEqual(g.columns.map((c) => c.label), ["Spalte 1", "Spalte 2", "Spalte 3"]);
  assert.deepEqual(g.entries[0].cells, ["Haus", "house", ""]);
  const two = buildGlossary([[["DE", "EN"], ["Haus", "house"]], [["DE", "EN"], ["Baum", "tree"]]]);
  assert.equal(two.entries.length, 2);
  assert.equal(langOf("Français"), "fr");
  assert.equal(langOf("Deutsch (DE)"), "de");
  assert.equal(langOf("Bemerkung"), null);
  assert.equal(buildGlossary([[["nur eine Spalte"]]]).entries.length, 0);
});

test("fold and keyOf", () => {
  assert.equal(fold("  Straße  Œuvre Médecin\nGÉNÉRAL "), "strasse oeuvre medecin general");
  assert.equal(fold("„Doctor time“ – l’arrivée"), "\"doctor time\" - l'arrivee");
  assert.equal(keyOf("e-Überweisung (eÜW)"), "euberweisungeuw");
});

const entries = buildGlossary([[
  ["FR", "DE", "EN"],
  ["Médecin", "Arzt", "Doctor"],
  ["Médecin généraliste", "Allgemeinarzt", "General practitioner"],
  ["Cabinet médical", "Arztpraxis", "Medical practice"],
  ["Orientation électronique", "E-Überweisung", "e-referral"],
  ["Prescription (e-Überweisung)", "eÜberweisung", "Electronic referral"],
  ["Rogner", "kürzen", "to cut back"],
  ["Contraintes budgétaires", "Budgetzwänge / Budgetbeschränkungen", "Budgetary constraints"],
]]).entries;
const titles = (hits) => hits.map((h) => h.entry.cells[1]);

test("search ranks whole cells, then starts, then word starts, then inside words", () => {
  assert.deepEqual(titles(search(entries, "arzt")), ["Arzt", "Arztpraxis", "Allgemeinarzt"]);
  assert.deepEqual(search(entries, "arzt").map((h) => h.tier), [0, 1, 3]);
  assert.deepEqual(titles(search(entries, "médecin")), ["Arzt", "Allgemeinarzt"]);
  assert.deepEqual(search(entries, "practice").map((h) => [h.entry.cells[1], h.tier]), [["Arztpraxis", 2]]);
});

test("search ignores accents, punctuation and written-out umlauts", () => {
  assert.deepEqual(titles(search(entries, "uberweisung")), ["eÜberweisung", "E-Überweisung"]);
  assert.deepEqual(titles(search(entries, "euberweisung")).sort(), ["E-Überweisung", "eÜberweisung"]);
  assert.deepEqual(titles(search(entries, "Ueberweisung")).sort(), ["E-Überweisung", "eÜberweisung"]);
  assert.deepEqual(titles(search(entries, "KURZEN")), ["kürzen"]);
  assert.deepEqual(titles(search(entries, "budget zwange")), ["Budgetzwänge / Budgetbeschränkungen"]);
  assert.equal(search(entries, "zzz").length, 0);
  assert.equal(search(entries, "  ").length, entries.length);
});

test("search marks point into the original text", () => {
  const [hit] = search(entries, "zwange");
  const cell = hit.entry.cells[1];
  const [[s, e]] = hit.marks[1];
  assert.equal(cell.slice(s, e), "zwänge");
  const [gen] = search(entries, "generaliste");
  const [[a, b]] = gen.marks[0];
  assert.equal(gen.entry.cells[0].slice(a, b), "généraliste");
  const strasse = buildGlossary([[["Straße", "street"], ["x", "y"]]]).entries;
  const [st] = search(strasse, "strasse");
  assert.equal(st.entry.cells[0].slice(...st.marks[0][0]), "Straße");
});

test("sorting by a column puts empty cells last", () => {
  const list = ["Birne", "", "Ärger", "Apfel"].map((w) => ({ cells: [w, "x"] }));
  assert.deepEqual(sortEntries(list, 0, "de").map((e) => e.cells[0]), ["Apfel", "Ärger", "Birne", ""]);
  assert.equal(sortEntries(list, null), list);
});

test("spaced repetition: intervals grow, Nochmal comes back in a minute", () => {
  const t0 = new Date("2026-01-01T10:00:00Z");
  let s = schedule(undefined, 3, t0);
  assert.equal(s.interval_days, 1);
  s = schedule(s, 3, t0);
  assert.equal(s.interval_days, 3);
  s = schedule(s, 3, t0);
  assert.equal(s.interval_days, 8);
  const again = schedule(s, 1, t0);
  assert.equal(again.reps, 0);
  assert.equal(new Date(again.due) - t0, 60_000);
  assert.ok(isDue(again, new Date(t0.getTime() + 61_000)));
});

test("sessions: due cards first, new cards capped", () => {
  const now = new Date("2026-01-10T00:00:00Z");
  const cards = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}` }));
  const state = { cards: {
    c5: { ease: 2.5, interval_days: 1, due: "2026-01-09T00:00:00.000Z", reps: 1 },
    c2: { ease: 2.5, interval_days: 1, due: "2026-01-08T00:00:00.000Z", reps: 1 },
    c9: { ease: 2.5, interval_days: 9, due: "2026-01-20T00:00:00.000Z", reps: 3 },
  } };
  const q = sessionQueue(cards, state, now, 10);
  assert.deepEqual(q.slice(0, 2).map((c) => c.id), ["c2", "c5"]);
  assert.equal(q.length, 12);
  assert.ok(!q.some((c) => c.id === "c9"));
  assert.equal(sessionQueue(cards, state, now).length, 29);
  assert.deepEqual(srsStats(cards, state, now), { learned: 1, due: 2, fresh: 27, total: 30 });
});

test("entries added by hand: no duplicates, placed in their section, kept by a new version of the file", () => {
  const g = buildGlossary([[["Français", "Deutsch"], ["banque", "Bank"], ["Wirtschaft", ""], ["bourse", "Börse"], ["Recht", ""], ["loi", "Gesetz"]]]);
  assert.equal(newEntry(g.entries, ["Banque", "bank"], null), null, "same content when folded");
  const a = newEntry(g.entries, ["action", "Aktie"], 0);
  assert.equal(a.added, true);
  assert.deepEqual(insertEntry(g.entries, a).map((e) => e.cells[0]), ["banque", "bourse", "action", "loi"]);
  const b = newEntry(g.entries, ["crédit", "Kredit"], null);
  assert.deepEqual(insertEntry(g.entries, b).map((e) => e.cells[0]), ["banque", "crédit", "bourse", "loi"]);
  // A section without entries yet: before the next section's entries.
  const empty = buildGlossary([[["Français", "Deutsch"], ["A", ""], ["B", ""], ["loi", "Gesetz"]]]);
  assert.deepEqual(insertEntry(empty.entries, newEntry(empty.entries, ["x", "y"], 0)).map((e) => e.cells[0]), ["x", "loi"]);

  const old = { ...g, entries: insertEntry(insertEntry(g.entries, a), newEntry(g.entries, ["loi", "Recht"], 1)) };
  // The new version has "Recht" first, no "Wirtschaft", and now contains "loi | Recht" itself.
  const next = buildGlossary([[["Français", "Deutsch"], ["Recht", ""], ["loi", "Gesetz"], ["loi", "Recht"]]]);
  const kept = keepAdded(old, next);
  assert.deepEqual(kept.map((e) => [e.cells.join("|"), e.section, !!e.added]), [
    ["action|Aktie", null, true],
    ["loi|Gesetz", 0, false],
    ["loi|Recht", 0, false],
  ]);
  assert.equal(kept[0].id, a.id, "the id stays, and with it the practice progress");
});

// ---------- export ----------

/** A list written as .docx and read back by the import. */
async function roundTrip(data) {
  const bytes = await tableDocx({ title: "Liste", width: data.columns.length, ...exportTable(data) });
  return buildGlossary(await docxTables(bytes));
}
const shape = (g) => ({
  columns: g.columns.map((c) => c.lang),
  sections: g.sections,
  entries: g.entries.map((e) => ({ id: e.id, cells: e.cells, section: e.section })),
});

test("export: a list read back from its Word file is the same list", async () => {
  const g = buildGlossary(await docxTables(await zip({ "word/document.xml": sample() })));
  // Changes made in the app: an entry with odd characters and lines, one in a section, an empty section at the end.
  let entries = insertEntry(g.entries, newEntry(g.entries, ["L'« État » & <co>", "Der Staat\n\nzweite Zeile\twith tab", ""], null));
  entries = insertEntry(entries, newEntry(entries, ["action", "Aktie", "share"], 0));
  const data = { columns: g.columns, sections: [...g.sections, "Leer"], entries };
  const back = await roundTrip(data);
  assert.equal(back.header, true);
  assert.deepEqual(back.columns.map((c) => c.label), ["Français", "Deutsch", "English"]);
  const want = shape(data);
  want.entries[1].cells = ["L'« État » & <co>", "Der Staat\n\nzweite Zeile with tab", ""]; // a tab comes back as a space
  want.entries[1].id = back.entries[1].id;
  assert.deepEqual(shape(back), want);
  assert.equal(back.entries[1].id, newEntry([], want.entries[1].cells).id, "same id as the entry had: tabs fold to spaces");
});

test("export: columns whose labels do not name the language, and lists without languages", async () => {
  const data = {
    columns: [{ label: "Begriff", lang: "de" }, { label: "Spalte 2", lang: "fr" }, { label: "Englisch", lang: "it" }, { label: "Notiz", lang: null }],
    sections: ["Teil 1"],
    entries: [{ id: "x", cells: ["Haus", "maison", "casa", "n"], section: 0 }],
  };
  const { header } = exportTable(data);
  assert.deepEqual(header, ["Begriff (Deutsch)", "Französisch", "Italienisch", "Notiz"]);
  const back = await roundTrip(data);
  assert.deepEqual(back.columns.map((c) => c.lang), ["de", "fr", "it", null]);
  assert.deepEqual(back.sections, ["Teil 1"]);
  assert.deepEqual(back.entries.map((e) => e.cells), [["Haus", "maison", "casa", "n"]]);

  const plain = { columns: [{ label: "Spalte 1", lang: null }, { label: "Spalte 2", lang: null }], sections: [], entries: buildGlossary([[["Haus", "house"], ["Baum", "tree"]]]).entries };
  assert.equal(exportTable(plain).header, null);
  const again = await roundTrip(plain);
  assert.equal(again.header, false);
  assert.deepEqual(shape(again), shape(plain));
});

test("export: custom document properties are written and read back", async () => {
  const bytes = await tableDocx({ title: "T", header: ["DE", "EN"], rows: [{ cells: ["Haus", "house"] }], properties: { "Glossar-Liste": "a&b-1" } });
  assert.deepEqual(await docxProperties(bytes), { "Glossar-Liste": "a&b-1" });
  assert.deepEqual(await docxProperties(await zip({ "word/document.xml": sample() })), {});
});

// ---------- sharing as a link ----------

async function packed(json) {
  const s = new Blob([new TextEncoder().encode(json)]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return "1" + Buffer.from(await new Response(s).arrayBuffer()).toString("base64url");
}

test("share: a list comes back from its link with the same content and ids", async () => {
  const g = buildGlossary([[
    ["Deutsch", "Français", "Русский", "Notiz"],
    ["Allgemeines"],
    ["Überweisung", "virement", "перевод", ""],
    ["Haus", "maison", "", "n. 🏠"],
    ["Haus", "maison", "", "n. 🏠"],
    ["Recht"],
    ["Gesetz „neu“", "loi « nouvelle »", "закон", "Zeile 1\nZeile 2"],
  ]]);
  g.columns[3].label = "Notiz";
  const list = await decodeList(await encodeList("Wirtschaft & Recht", g));
  assert.equal(list.name, "Wirtschaft & Recht");
  assert.deepEqual(list.columns, g.columns);
  assert.deepEqual(list.sections, ["Allgemeines", "Recht"]);
  assert.deepEqual(shape(list), shape(g));
  assert.deepEqual(list.entries.map((e) => e.id), g.entries.map((e) => e.id), "ids from the content, duplicates numbered as on import");
});

test("share: the link opens the list on this page, whatever the address was", async () => {
  const g = buildGlossary([[["DE", "EN"], ["Haus", "house"]]]);
  const link = await shareLink("https://example.org/glossar/?x=1#/l/abc?q=haus", "L", g);
  assert.match(link, /^https:\/\/example\.org\/glossar\/#\/teilen\/1[A-Za-z0-9_-]+$/);
  const list = await decodeList(link.split("#/teilen/")[1]);
  assert.deepEqual(list.entries.map((e) => e.cells), [["Haus", "house"]]);
});

test("share: broken, cut and foreign links are explained", async () => {
  const g = buildGlossary([[["DE", "EN"], ...Array.from({ length: 40 }, (_, i) => [`Wort ${i}`, `word ${i}`])]]);
  const good = await encodeList("L", g);
  const fails = async (payload, pattern) => {
    const e = await decodeList(payload).then(() => null, (x) => x);
    assert.ok(e instanceof ShareError, `${payload.slice(0, 20)}: ${e}`);
    assert.match(e.message, pattern);
  };
  await fails("", /keine Liste/);
  await fails("2abc", /neueren Fassung/);
  await fails(good.slice(0, Math.floor(good.length / 2)), /abgeschnitten/);
  await fails("1ab+c", /beschädigt/);
  await fails(await packed("{}"), /keine gültige Liste/);
  await fails(await packed('["L", [["a"]], [], [[-1, "x", "y"]]]'), /keine gültige Liste/);
  await fails(await packed('["L", [["a"], ["b"]], [], [[3, "x", "y"]]]'), /keine gültige Liste/);
  await fails(await packed('["L", [["a"], ["b"]], [], [[-1, "x", 5]]]'), /keine gültige Liste/);
  await fails(await packed('["L", [["a"], ["b"]], [], [[-1, "x"]]]'), /keine Einträge/);
  await fails(await packed(JSON.stringify(["L", [["a"], ["b"]], [], [[-1, "x".repeat(17e6), "y"]]])), /zu groß/);
  // Unknown languages are dropped, short rows filled up.
  const list = await decodeList(await packed('["L", [["a", "xx"], ["b", "fr"], ["c"]], [], [[-1, "x", "y"]]]'));
  assert.deepEqual(list.columns.map((c) => c.lang), [null, "fr", null]);
  assert.deepEqual(list.entries[0].cells, ["x", "y", ""]);
});

test("share: link length of a large list", async () => {
  // Made-up words from syllables: they compress less than a real glossary's repeated words.
  let seed = 1;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const syl = { de: "ver ung schaft be ge keit an trag recht lich ein aus stell wirt haft zu ab", fr: "con tion ment re de pro é ité pré sur vel ais ance eur", en: "con tion ment re pro ate in ex ance port er ing al" };
  const word = (l) => { const s = syl[l].split(" "); return Array.from({ length: 2 + Math.floor(rnd() * 3) }, () => s[Math.floor(rnd() * s.length)]).join(""); };
  const term = (l) => Array.from({ length: 1 + Math.floor(rnd() * 2.5) }, () => word(l)).join(" ");
  const sizeOf = async (n) => {
    const rows = Array.from({ length: n }, () => ["de", "fr", "en"].map(term));
    return (await shareLink("https://example.org/sammelsurium/glossar/", "Liste", buildGlossary([[["DE", "FR", "EN"], ...rows]]))).length;
  };
  const small = await sizeOf(50);
  const big = await sizeOf(500);
  assert.ok(small < 2500, `50 entries: ${small} characters`);
  assert.ok(big < LINK_LIMIT, `500 entries: ${big} characters`);
});
