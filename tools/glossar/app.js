import { docxProperties, docxTables, tableDocx, DocxError } from "./docx.js";
import { buildGlossary, exportTable, insertEntry, keepAdded, newEntry, search, sortEntries, LANGS } from "./glossary.js";
import { RATING_LABEL, schedule, sessionQueue, srsStats } from "./srs.js";
import { decodeList, shareLink, LINK_LIMIT, ShareError } from "./share.js";

const app = document.getElementById("app");

// ---------- storage (localStorage; nothing leaves this device) ----------
// glossar:v1:lists          [{ id, name, file, imported, columns, count }]
// glossar:v1:list:<id>      { columns, sections, entries: [{ id, cells, section, added? }] }  (added: typed in here, not from the file; kept when a new version of the file is read)
// glossar:v1:progress:<id>  { "<from>><to>": { cards: { <entry id>: srs state }, sessions } }
// glossar:v1:prefs          { practice: { <id>: { from, to, maxNew } }, sort: { <id>: col } }

const KEY = "glossar:v1";

class StorageFull extends Error {}

function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem(`${KEY}:${key}`)) ?? fallback; } catch { return fallback; }
}
function write(key, value) {
  try {
    localStorage.setItem(`${KEY}:${key}`, JSON.stringify(value));
  } catch (e) {
    if (e?.name === "QuotaExceededError" || e?.code === 22) throw new StorageFull();
    throw e;
  }
}
function drop(key) {
  try { localStorage.removeItem(`${KEY}:${key}`); } catch { /* nothing stored */ }
}

const lists = () => read("lists", []);
const prefs = () => read("prefs", { practice: {}, sort: {} });
function setPref(kind, id, value) {
  const p = prefs();
  p[kind] = { ...(p[kind] ?? {}), [id]: value };
  try { write("prefs", p); } catch { /* a preference is not worth an error */ }
}

let cache = null; // the open list: { id, data }
function loadList(id) {
  if (cache?.id === id) return cache.data;
  const data = read(`list:${id}`, null);
  cache = data ? { id, data } : null;
  return data;
}

function saveList(meta, data, replaceId) {
  const id = replaceId ?? (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  write(`list:${id}`, data);
  const all = lists().filter((l) => l.id !== id);
  all.unshift({ ...meta, id, columns: data.columns, count: data.entries.length });
  write("lists", all);
  cache = { id, data };
  // Ask the browser not to clear this site's storage when space runs low (granted silently or not at all).
  navigator.storage?.persist?.().catch(() => {});
  return id;
}

/** Saves a changed list in place (the order of the lists stays as it is). */
function updateList(id, data) {
  write(`list:${id}`, data);
  write("lists", lists().map((l) => (l.id === id ? { ...l, count: data.entries.length } : l)));
  cache = { id, data };
}

function deleteList(id) {
  drop(`list:${id}`);
  drop(`progress:${id}`);
  write("lists", lists().filter((l) => l.id !== id));
  const p = prefs();
  delete p.practice?.[id];
  delete p.sort?.[id];
  try { write("prefs", p); } catch { /* ignore */ }
  if (cache?.id === id) cache = null;
}

// ---------- small helpers ----------

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "style" && typeof v === "object") for (const [n, x] of Object.entries(v)) el.style.setProperty(n.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), x);
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

let toastTimer;
function toast(text) {
  const t = document.getElementById("toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}

// Listeners of the current view; removed when another view starts (views register them before or after show()).
let cleanup = [];
function leave() {
  cleanup.forEach((f) => f());
  cleanup = [];
}
function show(...nodes) {
  app.replaceChildren(...nodes.filter(Boolean));
}
function onKey(handler) {
  const f = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    handler(e);
  };
  document.addEventListener("keydown", f);
  cleanup.push(() => document.removeEventListener("keydown", f));
}
const typing = (e) => e.target instanceof HTMLElement && e.target.matches("input, select, textarea");

const plural = (n, one, many) => `${n.toLocaleString("de-DE")} ${n === 1 ? one : many}`;
const colName = (c) => c.label || (c.lang ? LANGS[c.lang] : "Spalte");
const short = (c) => (c.lang ? c.lang.toUpperCase() : colName(c).slice(0, 3));
const fmtDate = (iso) => new Date(iso).toLocaleDateString("de-DE", { day: "numeric", month: "short", year: "numeric" });

function langSelect(value, onChange) {
  return h("select", { onchange: (e) => onChange(e.target.value || null) },
    h("option", { value: "", selected: !value }, "Sprache: –"),
    Object.entries(LANGS).sort((a, b) => a[1].localeCompare(b[1], "de")).map(([code, name]) =>
      h("option", { value: code, selected: code === value }, name)));
}

// ---------- routing: #/ · #/l/<id>?q=… · #/l/<id>/ueben · #/teilen/<list in the link> ----------

function route() {
  leave();
  const hash = location.hash.replace(/^#\/?/, "");
  const [path, query = ""] = hash.split("?");
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "l" && parts[1]) {
    const data = loadList(parts[1]);
    const meta = lists().find((l) => l.id === parts[1]);
    if (!data || !meta) { location.hash = "#/"; return; }
    if (parts[2] === "ueben") return practiceView(meta, data);
    return searchView(meta, data, new URLSearchParams(query).get("q") ?? "");
  }
  if (parts[0] === "teilen") return importLink(parts[1]);
  return homeView();
}
window.addEventListener("hashchange", route);

// ---------- home ----------

function homeView(error) {
  const all = lists();
  const input = h("input", { type: "file", accept: ".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document", onchange: (e) => e.target.files[0] && importFile(e.target.files[0]) });
  const drop = h("label", { class: "drop" },
    input,
    h("strong", {}, "Word-Datei mit Glossar-Tabelle wählen"),
    h("span", { class: "muted" }, "oder hierher ziehen · .docx mit einer Tabelle: eine Spalte je Sprache"),
  );
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    const f = e.dataTransfer.files[0];
    if (f) importFile(f);
  });

  show(h("div", { class: "narrow" },
    h("div", { class: "top" }, h("div", { class: "title" }, h("h1", {}, "Glossy"), h("p", { class: "muted" }, "Durchsuchen und üben."))),
    error && h("p", { class: "panel error", role: "alert" }, error),
    all.length > 0 && h("div", { class: "panel" },
      h("h2", {}, "Ihre Listen"),
      h("ul", { class: "lists" }, all.map((l) => h("li", {},
        h("a", { class: "open", href: `#/l/${l.id}` },
          h("strong", {}, l.name),
          h("span", { class: "faint" }, `${plural(l.count, "Eintrag", "Einträge")} · ${l.columns.map(short).join(" · ")} · ${fmtDate(l.imported)}`)),
        h("div", { class: "actions" },
          h("a", { class: "btn", href: `#/l/${l.id}/ueben` }, "Üben"),
          h("button", { type: "button", class: "ghost small", title: "Umbenennen", onclick: () => rename(l) }, "Umbenennen"),
          h("button", { type: "button", class: "ghost small danger", title: "Löschen", onclick: () => remove(l) }, "Löschen")))))),
    drop,
    h("p", { class: "note" },
      "Die Datei wird nur in diesem Browser gelesen und hier gespeichert; sie wird nirgendwohin hochgeladen. ",
      "Auf ein anderes Gerät (z. B. das Handy) kommt eine Liste über „Teilen“ als Link, oder dort die Datei ebenfalls öffnen. Eine neue Fassung derselben Datei ersetzt die Liste und behält den Lernstand."),
    /iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone && h("p", { class: "note" },
      "iPhone/iPad: Über „Teilen → Zum Home-Bildschirm“ hinzufügen. Sonst löscht Safari die gespeicherten Listen, wenn die Seite einige Tage nicht geöffnet wurde."),
  ));
}

function rename(l) {
  const name = prompt("Neuer Name der Liste:", l.name)?.trim();
  if (!name) return;
  write("lists", lists().map((x) => (x.id === l.id ? { ...x, name } : x)));
  homeView();
}

function remove(l) {
  if (!confirm(`„${l.name}“ mit allem Lernstand löschen?`)) return;
  deleteList(l.id);
  homeView();
}

// ---------- import ----------

async function importFile(file) {
  leave();
  show(h("div", { class: "narrow" }, h("div", { class: "top" }, h("h1", {}, "Wird gelesen …"))));
  let g;
  let listId;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const tables = await docxTables(bytes);
    listId = (await docxProperties(bytes))[LIST_PROPERTY];
    if (!tables.length) return homeView("In der Datei ist keine Tabelle. Das Glossar muss als Word-Tabelle vorliegen (eine Spalte je Sprache).");
    g = buildGlossary(tables);
    if (!g.entries.length) return homeView("In der Tabelle wurden keine Einträge mit mindestens zwei ausgefüllten Spalten gefunden.");
  } catch (e) {
    console.error(e);
    return homeView(e instanceof DocxError ? e.message : "Die Datei konnte nicht gelesen werden.");
  }
  importView({ name: file.name.replace(/\.docx$/i, ""), file: file.name, listId }, g);
}

/** A list someone shared as a link. The link stays in the address bar until the list is saved or dropped. */
async function importLink(payload) {
  show(h("div", { class: "narrow" }, h("div", { class: "top" }, h("h1", {}, "Wird gelesen …"))));
  let list;
  try {
    list = await decodeList(payload);
  } catch (e) {
    if (!(e instanceof ShareError)) console.error(e);
    history.replaceState(null, "", "#/");
    return homeView(e instanceof ShareError ? e.message : "Der Link konnte nicht gelesen werden.");
  }
  if (!location.hash.startsWith("#/teilen/")) return; // gone elsewhere while reading
  importView({ name: list.name, link: true }, { ...list, header: true });
}

/**
 * Before a list is saved: its name, the columns' labels and languages, and whether it replaces a list.
 * source: { name, file, listId } for a Word file (listId: the list a file exported from here came from,
 * so it is offered for replacing), { name, link: true } for a shared link (a list of the same name is offered).
 */
function importView(source, g) {
  const baseName = source.name || "Glossar";
  const existing = lists();
  const same = source.link
    ? existing.find((l) => l.name === source.name)
    : existing.find((l) => l.id === source.listId) ?? existing.find((l) => l.file === source.file);
  // A shared link is replaced in the history by the list (or the start page), so Back does not offer it again.
  const go = (hash) => (source.link ? location.replace(hash) : (location.hash = hash));
  const cancel = () => (source.link ? location.replace("#/") : homeView());
  const columns = g.columns.map((c) => ({ ...c }));
  let target = same?.id ?? "";

  const name = h("input", { type: "text", value: same?.name ?? baseName });
  const preview = h("table", { class: "preview" });
  const drawPreview = () => preview.replaceChildren(
    h("thead", {}, h("tr", {}, columns.map((c) => h("th", {}, colName(c))))),
    h("tbody", {}, g.entries.slice(0, 5).map((e) => h("tr", {}, e.cells.map((c, i) => h("td", { lang: columns[i].lang ?? undefined }, c || "–"))))));
  drawPreview();

  const colFields = columns.map((c, i) => h("div", { class: "field" },
    h("label", { class: "field" }, `Spalte ${i + 1}`,
      h("input", { type: "text", value: c.label, oninput: (e) => { c.label = e.target.value; drawPreview(); } })),
    langSelect(c.lang, (v) => { c.lang = v; })));

  const targetSel = existing.length > 0 && h("label", { class: "field" }, "Speichern als",
    h("select", { onchange: (e) => { target = e.target.value; } },
      h("option", { value: "", selected: !target }, "neue Liste"),
      existing.map((l) => h("option", { value: l.id, selected: l.id === target }, `neue Fassung von „${l.name}“ (Lernstand bleibt)`))));

  const save = () => {
    const meta = { name: name.value.trim() || baseName, file: source.file ?? null, imported: new Date().toISOString() };
    const next = { columns, sections: g.sections, entries: g.entries };
    const old = target ? loadList(target) : null;
    if (old) next.entries = keepAdded(old, next);
    const kept = next.entries.length - g.entries.length;
    try {
      const id = saveList(meta, next, target || undefined);
      if (target) pruneProgress(id, next.entries);
      go(`#/l/${id}`);
      toast(`${plural(g.entries.length, "Eintrag", "Einträge")} gespeichert${kept ? ` · ${plural(kept, "eigener Eintrag", "eigene Einträge")} übernommen` : ""}`);
    } catch (e) {
      if (e instanceof StorageFull) toast("Der Speicher dieses Browsers ist voll. Bitte eine andere Liste löschen.");
      else throw e;
    }
  };

  const skipped = source.link ? 0 : g.sections.length;
  show(h("div", { class: "narrow" },
    h("div", { class: "top" }, h("div", { class: "title" }, h("a", { class: "back", href: "#/", onclick: (e) => { e.preventDefault(); cancel(); } }, "← Abbrechen"), h("h1", {}, source.link ? "Geteilte Liste übernehmen" : "Glossar einlesen"))),
    h("div", { class: "panel" },
      h("p", {}, h("strong", {}, plural(g.entries.length, "Eintrag", "Einträge")), ` in ${plural(columns.length, "Spalte", "Spalten")}`,
        source.link ? " · aus einem geteilten Link" : g.header ? " · Kopfzeile erkannt" : " · keine Kopfzeile erkannt: bitte die Spalten benennen"),
      skipped > 0 && h("p", { class: "muted" }, `${plural(skipped, "Zeile", "Zeilen")} mit nur einer ausgefüllten Spalte als Abschnitt übernommen: `,
        g.sections.slice(0, 8).join(" · "), g.sections.length > 8 ? " …" : ""),
      h("label", { class: "field", style: { marginTop: "12px" } }, "Name der Liste", name),
      h("div", { class: "cols" }, colFields),
      targetSel,
      h("p", { class: "faint", style: { marginTop: "14px" } }, "Vorschau"),
      h("div", { style: { overflowX: "auto" } }, preview),
      h("div", { class: "row-actions" },
        h("button", { type: "button", onclick: cancel }, "Abbrechen"),
        h("button", { type: "button", class: "primary", onclick: save }, "Speichern"))),
    source.link && h("p", { class: "note" }, "Die Liste steckt im Link selbst und wird nur in diesem Browser gespeichert."),
  ));
}

/** After a new version: drop the progress of entries that no longer exist. */
function pruneProgress(id, entries) {
  const ids = new Set(entries.map((e) => e.id));
  const prog = read(`progress:${id}`, {});
  for (const dir of Object.values(prog)) {
    for (const k of Object.keys(dir.cards ?? {})) if (!ids.has(k)) delete dir.cards[k];
  }
  try { write(`progress:${id}`, prog); } catch { /* keep what is there */ }
}

// ---------- search ----------

const LIMIT = 300;

function highlighted(text, ranges) {
  if (!ranges?.length) return text;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out = [];
  let at = 0;
  for (const [s, e] of sorted) {
    if (s < at) continue;
    out.push(text.slice(at, s), h("mark", {}, text.slice(s, e)));
    at = e;
  }
  out.push(text.slice(at));
  return out;
}

/** A trash can, drawn so it looks the same on every system (the emoji does not). */
function trashIcon() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", width: "16", height: "16", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
  for (const d of ["M4 7h16", "M10 11v6", "M14 11v6", "M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12", "M9 7V4h6v3"]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function entryRow(entry, columns, marks, sectionLabel, onEdit, onDelete) {
  return h("div", { class: "entry", "data-id": entry.id },
    entry.cells.map((c, i) => h("div", { class: "cell", lang: columns[i].lang ?? undefined },
      h("span", { class: "lab", "aria-hidden": "true" }, short(columns[i])),
      c ? h("span", {}, highlighted(c, marks?.[i])) : h("span", { class: "empty" }, "–"))),
    h("div", { class: "act" },
      h("button", { type: "button", class: "ghost edit", title: "Bearbeiten", "aria-label": `Bearbeiten: ${entry.cells.find(Boolean)}`, onclick: () => onEdit(entry) }, "✎"),
      h("button", { type: "button", class: "ghost edit danger", title: "Löschen", "aria-label": `Löschen: ${entry.cells.find(Boolean)}`, onclick: () => onDelete(entry) }, trashIcon())),
    sectionLabel && h("div", { class: "sec" }, h("span", { class: "chip" }, sectionLabel)));
}

/**
 * The form for an entry typed in by hand: one field per column, and the section when the list has sections.
 * onSave(cells, section) returns an error message, or nothing when it saved.
 */
function entryDialog({ columns, sections, entry, prefill = "", onSave, onDelete }) {
  const fields = columns.map((c, i) => h("input", {
    type: "text", value: entry ? entry.cells[i] : i === 0 ? prefill : "", lang: c.lang ?? undefined, autocomplete: "off",
  }));
  const sectionSel = sections.length > 0 && h("select", {},
    h("option", { value: "", selected: entry?.section == null }, "ohne Abschnitt"),
    sections.map((name, i) => h("option", { value: i, selected: entry?.section === i }, name)));
  const error = h("p", { class: "error", role: "alert", hidden: true });
  const fail = (text) => { error.textContent = text; error.hidden = false; };

  const dialog = h("dialog", { class: "sheet", "aria-labelledby": "entry-title" });
  const form = h("form", { method: "dialog", onsubmit: (e) => {
    e.preventDefault();
    const cells = fields.map((f) => f.value.trim());
    if (cells.filter(Boolean).length < 2) return fail("Bitte mindestens zwei Spalten ausfüllen.");
    const section = sectionSel && sectionSel.value !== "" ? Number(sectionSel.value) : null;
    const problem = onSave(cells, section);
    if (problem) return fail(problem);
    dialog.close();
  } },
  h("h2", { id: "entry-title" }, entry ? "Eintrag bearbeiten" : "Neuer Eintrag"),
  h("div", { class: "cols" }, columns.map((c, i) => h("label", { class: "field" }, colName(c), fields[i]))),
  sectionSel && h("label", { class: "field" }, "Abschnitt", sectionSel),
  error,
  h("div", { class: "row-actions" },
    entry && onDelete && h("button", { type: "button", class: "ghost danger start", onclick: () => { if (onDelete()) dialog.close(); } }, "Löschen"),
    h("button", { type: "button", onclick: () => dialog.close() }, "Abbrechen"),
    h("button", { type: "submit", class: "primary" }, entry ? "Speichern" : "Hinzufügen")));
  dialog.append(form);
  dialog.addEventListener("close", () => dialog.remove());
  // A click on the backdrop (outside the form) closes it.
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
  document.body.append(dialog);
  dialog.showModal();
  const first = fields.find((f) => !f.value) ?? fields[0];
  first.focus();
  return dialog;
}

function searchView(meta, data, initial) {
  const { columns, sections } = data;
  const sortCol = prefs().sort?.[meta.id];
  let sortBy = Number.isInteger(sortCol) && sortCol < columns.length ? sortCol : null;

  const input = h("input", { type: "search", value: initial, placeholder: `Suchen in ${columns.map(colName).join(", ")} …`, "aria-label": "Suchen", autocomplete: "off", spellcheck: false, enterkeyhint: "search" });
  const sortSel = h("select", { "aria-label": "Reihenfolge", onchange: (e) => {
    sortBy = e.target.value === "" ? null : Number(e.target.value);
    setPref("sort", meta.id, sortBy);
    draw();
  } },
  h("option", { value: "", selected: sortBy == null }, "Reihenfolge wie in der Datei"),
  columns.map((c, i) => h("option", { value: i, selected: sortBy === i }, `Alphabetisch: ${colName(c)}`)));
  const addBtn = h("button", { type: "button", class: "add", title: "Eintrag hinzufügen (+)", onclick: () => openEntry(null, input.value.trim() && !search(data.entries, input.value, sections).length ? input.value.trim() : "") },
    h("span", { "aria-hidden": "true" }, "+"), " Eintrag");
  const count = h("div", { class: "count tnum", "aria-live": "polite" });
  const table = h("div", { class: "table", style: { "--cols": columns.length } });
  const head = h("div", { class: "thead" }, columns.map((c) => h("span", {}, colName(c))), h("span", {}));

  // ---------- adding, editing and deleting entries ----------

  let dialog = null;
  cleanup.push(() => dialog?.open && dialog.close());

  function store(entries) {
    try {
      updateList(meta.id, { ...data, entries });
      data.entries = entries;
      return true;
    } catch (e) {
      if (e instanceof StorageFull) toast("Der Speicher dieses Browsers ist voll. Bitte eine andere Liste löschen.");
      else throw e;
      return false;
    }
  }

  function showEntry(id) {
    // Make sure the entry is in view: clear a search that does not find it.
    if (input.value.trim() && !search(data.entries, input.value, sections).some((hit) => hit.entry.id === id)) {
      input.value = "";
      history.replaceState(null, "", `#/l/${meta.id}`);
    }
    draw();
    const row = table.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!row) return;
    row.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    row.classList.add("flash");
  }

  function openEntry(entry, prefill = "") {
    dialog = entryDialog({
      columns, sections, entry, prefill,
      onSave: (cells, section) => {
        const others = entry ? data.entries.filter((e) => e.id !== entry.id) : data.entries;
        const made = newEntry(others, cells, section);
        if (!made) return "Diesen Eintrag gibt es schon.";
        // An edited entry takes the id of its new content, as the import would give it,
        // so its progress survives exporting the list and reading the file back in.
        let entries;
        if (!entry) entries = insertEntry(data.entries, made);
        else if (section === entry.section) entries = data.entries.map((e) => (e.id === entry.id ? { ...entry, id: made.id, cells: made.cells } : e));
        else entries = insertEntry(others, { ...entry, id: made.id, cells: made.cells, section });
        if (!store(entries)) return "Der Speicher dieses Browsers ist voll.";
        if (entry && made.id !== entry.id) moveProgress(entry.id, made.id);
        toast(entry ? "Eintrag gespeichert" : "Eintrag hinzugefügt");
        requestAnimationFrame(() => showEntry(made.id));
        return undefined;
      },
      onDelete: () => deleteEntry(entry),
    });
  }

  /** Asks, then deletes the entry with its practice progress. Returns whether it was deleted. */
  function deleteEntry(entry) {
    if (!confirm(`„${entry.cells.find(Boolean)}“ mit seinem Lernstand löschen?`)) return false;
    if (!store(data.entries.filter((e) => e.id !== entry.id))) return false;
    moveProgress(entry.id, null);
    toast("Eintrag gelöscht");
    draw();
    return true;
  }

  /** Moves the practice progress of an entry to another id, or drops it (to = null). */
  function moveProgress(from, to) {
    const prog = read(`progress:${meta.id}`, {});
    for (const dir of Object.values(prog)) {
      if (!dir.cards?.[from]) continue;
      if (to) dir.cards[to] = dir.cards[from];
      delete dir.cards[from];
    }
    try { write(`progress:${meta.id}`, prog); } catch { /* an orphaned card does no harm */ }
  }

  const draw = () => {
    const { entries } = data;
    const q = input.value;
    const rows = [];
    if (!q.trim()) {
      const list = sortEntries(entries, sortBy, columns[sortBy]?.lang);
      count.textContent = plural(entries.length, "Eintrag", "Einträge");
      let sec = undefined;
      for (const e of list) {
        if (sortBy == null && e.section !== sec) {
          sec = e.section;
          if (sec != null) rows.push(h("div", { class: "section-head" }, sections[sec]));
        }
        rows.push(entryRow(e, columns, null, sortBy != null && e.section != null ? sections[e.section] : null, openEntry, deleteEntry));
      }
    } else {
      const hits = search(entries, q, sections);
      count.textContent = hits.length ? plural(hits.length, "Treffer", "Treffer") : "Keine Treffer";
      for (const hit of hits.slice(0, LIMIT)) {
        rows.push(entryRow(hit.entry, columns, hit.marks, hit.entry.section != null ? sections[hit.entry.section] : null, openEntry, deleteEntry));
      }
      if (hits.length > LIMIT) rows.push(h("div", { class: "more" }, `${hits.length - LIMIT} weitere – bitte genauer suchen`));
      if (!hits.length) rows.push(h("div", { class: "more" },
        h("button", { type: "button", onclick: () => openEntry(null, q.trim()) }, `„${q.trim()}“ als Eintrag hinzufügen`)));
    }
    table.replaceChildren(head, ...rows);
  };

  let timer;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      draw();
      window.scrollTo(0, 0);
      const q = input.value.trim();
      history.replaceState(null, "", `#/l/${meta.id}${q ? `?q=${encodeURIComponent(q)}` : ""}`);
    }, 60);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { input.value = ""; input.dispatchEvent(new Event("input")); }
  });
  onKey((e) => {
    if (typing(e) || dialog?.open) return;
    if (e.key === "+") {
      e.preventDefault();
      addBtn.click();
    } else if (e.key === "/" || (e.key.length === 1 && /\p{L}|\p{N}/u.test(e.key))) {
      // Typing anywhere goes to the search field, as in the booth's jump bar.
      input.focus();
      if (e.key === "/") e.preventDefault();
    }
  });

  show(
    h("div", { class: "top" },
      h("div", { class: "title" }, h("a", { class: "back", href: "#/" }, "← Alle Listen"), h("h1", {}, meta.name)),
      h("button", { type: "button", title: "Die Liste als Link schicken", onclick: () => { dialog = shareDialog(meta, data); } }, "Teilen"),
      h("button", { type: "button", title: "Die Liste als Word-Datei speichern", onclick: () => exportList(meta, data) }, "Word-Datei"),
      h("a", { class: "btn primary", href: `#/l/${meta.id}/ueben` }, "Üben")),
    h("div", { class: "searchbar" }, h("div", { class: "q" }, input), sortSel, addBtn),
    count,
    table,
  );
  draw();
  if (matchMedia("(hover: hover)").matches || initial) input.focus();
}

// ---------- export ----------

// Custom document property with the id of the exported list: reading the file back in offers to replace that list.
const LIST_PROPERTY = "Glossar-Liste";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** The list as a .docx File with one table, in the form the import reads (header, section rows, entries); null if that failed. */
async function listDocx(meta, data) {
  try {
    const bytes = await tableDocx({ title: meta.name, width: data.columns.length, properties: { [LIST_PROPERTY]: meta.id }, ...exportTable(data) });
    // The name of the file the list was read from.
    const name = meta.file || `${meta.name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "Glossar"}.docx`;
    return new File([bytes], name, { type: DOCX });
  } catch (e) {
    console.error(e);
    toast("Die Word-Datei konnte nicht erstellt werden.");
    return null;
  }
}

/** Saves the list as a .docx. */
async function exportList(meta, data) {
  const file = await listDocx(meta, data);
  if (!file) return;
  const name = file.name;
  const url = URL.createObjectURL(file);
  const a = h("a", { href: url, download: name, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  toast(`${name} gespeichert`);
}

// ---------- sharing ----------

async function copyText(text, field) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Without the clipboard API (an old browser, or not https): copy from the selected field.
    field.select();
    try { return document.execCommand("copy"); } catch { return false; }
  }
}

/** The sheet for sending a list to someone: a link with the whole list in it, or the Word file when it is too big. */
function shareDialog(meta, data) {
  const dialog = h("dialog", { class: "sheet", "aria-labelledby": "share-title" });
  const body = h("div", {}, h("p", { class: "muted" }, "Link wird erstellt …"));
  const close = h("button", { type: "button", onclick: () => dialog.close() }, "Schließen");
  dialog.append(h("h2", { id: "share-title" }, "Liste teilen"), body);
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
  document.body.append(dialog);
  dialog.showModal();

  const about = h("p", { class: "note" },
    "Die Liste steckt im Link selbst; sie wird nirgendwohin hochgeladen. Wer den Link hat, hat die Liste. ",
    "Der Lernstand bleibt hier. Spätere Änderungen erreichen den Empfänger nicht: dann einen neuen Link schicken.");

  shareLink(location.href, meta.name, data).then((link) => {
    if (!dialog.open) return;
    const what = h("p", {}, `Ein Link mit allen ${plural(data.entries.length, "Eintrag", "Einträgen")}. Wer ihn öffnet, kann die Liste in seinem Browser speichern.`);
    if (link.length > LINK_LIMIT) return body.replaceChildren(...tooBig(link.length));

    const field = h("input", { type: "text", readOnly: true, value: link, "aria-label": "Link", onfocus: (e) => e.target.select() });
    const copy = h("button", { type: "button", class: "primary", onclick: async () => {
      toast(await copyText(link, field) ? "Link kopiert" : "Bitte den Link markieren und kopieren.");
    } }, "Link kopieren");
    const send = navigator.share && h("button", { type: "button", onclick: () => navigator.share({ title: meta.name, url: link }).catch(() => {}) }, "Senden …");
    body.replaceChildren(h("div", {},
      what,
      h("label", { class: "field" }, field),
      link.length > 2000 && h("p", { class: "faint" }, `Ein langer Link (${link.length.toLocaleString("de-DE")} Zeichen): am besten kopieren und einfügen. Manche E-Mail-Programme kürzen lange Links.`),
      about,
      h("div", { class: "row-actions" }, close, send, copy)));
  }).catch((e) => {
    console.error(e);
    if (dialog.open) body.replaceChildren(h("p", { class: "error", role: "alert" }, "Der Link konnte nicht erstellt werden."), ...tooBig(0).slice(1));
  });

  function tooBig(length) {
    const sendFile = async () => {
      const file = await listDocx(meta, data);
      if (!file) return;
      if (navigator.canShare?.({ files: [file] })) navigator.share({ files: [file], title: meta.name }).catch(() => {});
      else exportList(meta, data);
    };
    return [
      h("p", {}, `Die Liste ist zu groß für einen Link (${length.toLocaleString("de-DE")} Zeichen, höchstens ${LINK_LIMIT.toLocaleString("de-DE")}). `,
        "Stattdessen die Word-Datei schicken: Der Empfänger öffnet sie in Glossy."),
      h("div", { class: "row-actions" }, close,
        h("button", { type: "button", class: "primary", onclick: sendFile }, navigator.share ? "Word-Datei senden …" : "Word-Datei speichern")),
    ];
  }
  return dialog;
}

// ---------- practice ----------

function practiceView(meta, data) {
  const { columns, sections, entries } = data;
  const saved = prefs().practice?.[meta.id] ?? {};
  const pick = (v, fallback) => (Number.isInteger(v) && v >= 0 && v < columns.length ? v : fallback);
  // Default direction: from the first foreign language into German, if there is a German column.
  const de = columns.findIndex((c) => c.lang === "de");
  let to = pick(saved.to, de >= 0 ? de : 1);
  let from = pick(saved.from, to === 0 ? 1 : 0);
  if (from === to) from = to === 0 ? 1 : 0;
  // null means "alle" (Infinity does not survive JSON)
  let maxNew = "maxNew" in saved ? (saved.maxNew ?? Infinity) : 20;

  const progress = read(`progress:${meta.id}`, {});
  const dirKey = () => `${from}>${to}`;
  const state = () => (progress[dirKey()] ??= { cards: {}, sessions: 0 });
  const saveProgress = () => {
    try { write(`progress:${meta.id}`, progress); } catch (e) {
      if (e instanceof StorageFull) toast("Speicher voll: Lernstand konnte nicht gesichert werden.");
    }
  };

  let cards = [];
  let queue = [];
  let reviewed = 0;
  let flipped = false;

  const stage = h("div");
  const statsBox = h("div", { class: "stats" });

  const fromSel = h("select", { onchange: (e) => setDir(Number(e.target.value), to) });
  const toSel = h("select", { onchange: (e) => setDir(from, Number(e.target.value)) });
  const newSel = h("select", { onchange: (e) => { maxNew = e.target.value === "all" ? Infinity : Number(e.target.value); remember(); restart(false); } },
    [10, 20, 50].map((n) => h("option", { value: n, selected: maxNew === n }, String(n))),
    h("option", { value: "all", selected: maxNew === Infinity }, "alle"));

  function remember() {
    setPref("practice", meta.id, { from, to, maxNew: maxNew === Infinity ? null : maxNew });
  }
  function fillDirs() {
    fromSel.replaceChildren(...columns.map((c, i) => h("option", { value: i, selected: i === from }, colName(c))));
    toSel.replaceChildren(...columns.map((c, i) => h("option", { value: i, selected: i === to, disabled: i === from }, colName(c))));
  }
  function setDir(f, t) {
    if (f === t) t = columns.findIndex((_, i) => i !== f);
    from = f;
    to = t;
    fillDirs();
    remember();
    restart(false);
  }

  function restart(all) {
    cards = entries.filter((e) => e.cells[from] && e.cells[to]);
    queue = all ? [...cards].sort(() => Math.random() - 0.5) : sessionQueue(cards, state(), new Date(), maxNew);
    reviewed = 0;
    flipped = false;
    draw();
  }

  const speechOk = "speechSynthesis" in window;
  function speak(text, lang) {
    if (!speechOk || !lang) return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/\s*\/\s*/g, ", "));
    u.lang = lang;
    speechSynthesis.speak(u);
  }

  function rate(r) {
    const card = queue[0];
    if (!card || !flipped) return;
    const st = state();
    st.cards[card.id] = schedule(st.cards[card.id], r);
    const rest = queue.slice(1);
    if (rest.length === 0 && r !== 1) st.sessions += 1;
    saveProgress();
    queue = r === 1 ? [...rest.slice(0, 3), card, ...rest.slice(3)] : rest;
    reviewed += 1;
    flipped = false;
    draw();
  }

  function flip() {
    if (!queue[0]) return;
    flipped = !flipped;
    draw();
  }

  function drawStats() {
    const s = srsStats(cards, state());
    statsBox.replaceChildren(
      ...[["new", s.fresh, "neu"], ["due", s.due, "fällig"], ["learned", s.learned, "gelernt"], ["", state().sessions, "Sitzungen"]]
        .map(([cls, n, label]) => h("div", { class: cls }, h("b", {}, n.toLocaleString("de-DE")), h("span", {}, label))));
  }

  function face(back, card) {
    const col = back ? to : from;
    const c = columns[col];
    const text = card.cells[col];
    const others = back
      ? [[from, card.cells[from]], ...card.cells.map((t, i) => [i, t]).filter(([i, t]) => i !== from && i !== to && t)]
      : [];
    const say = speechOk && c.lang && h("button", { type: "button", class: "say ghost", title: "Vorlesen (A)", onclick: (e) => { e.stopPropagation(); speak(text, c.lang); } }, "🔊 vorlesen");
    return h("div", { class: `face${back ? " back" : ""}` },
      h("span", { class: "label" }, `${colName(c)} · ${back ? "Zielsprache" : "Ausgangssprache"}`),
      say,
      h("div", { class: "fit" },
        h("p", { class: "main", lang: c.lang ?? undefined }, text),
        others.map(([i, t]) => h("p", { class: "also", lang: columns[i].lang ?? undefined }, h("b", {}, short(columns[i])), t)),
        back && card.section != null && h("p", { class: "also" }, h("span", { class: "chip" }, sections[card.section]))));
  }

  function fit(box) {
    // The main text starts large and shrinks until the whole face fits the card.
    for (const f of box.querySelectorAll(".fit")) {
      const p = f.querySelector(".main");
      let size = 30;
      p.style.fontSize = `${size}px`;
      while (size > 12 && (f.scrollHeight > f.clientHeight + 1 || p.scrollWidth > p.clientWidth + 1)) {
        size -= 1;
        p.style.fontSize = `${size}px`;
      }
    }
  }

  function draw() {
    drawStats();
    const card = queue[0];
    if (!card) {
      const s = srsStats(cards, state());
      stage.replaceChildren(h("div", { class: "panel done" },
        h("div", { class: "tick" }, "✓"),
        h("h2", {}, cards.length === 0 ? "Keine Karten" : reviewed ? "Sitzung abgeschlossen" : "Keine Karten fällig"),
        h("p", { class: "muted" }, cards.length === 0
          ? "In dieser Richtung hat kein Eintrag beide Spalten ausgefüllt."
          : `${reviewed ? `${plural(reviewed, "Karte", "Karten")} wiederholt. ` : ""}Wiederholte Karten werden in wachsenden Abständen wieder fällig.`),
        cards.length > 0 && h("div", { class: "row-actions" },
          s.fresh > 0 && h("button", { type: "button", class: "primary", onclick: () => restart(false) }, `Weitere neue Karten (${s.fresh.toLocaleString("de-DE")} übrig)`),
          h("button", { type: "button", onclick: () => restart(true) }, "Trotzdem alle üben"))));
      return;
    }
    const total = reviewed + queue.length;
    const box = h("div", { class: `flip${flipped ? " on" : ""}`, role: "button", tabIndex: 0, "aria-label": flipped ? "Vorderseite zeigen" : "Rückseite zeigen", onclick: flip },
      h("div", { class: "inner" }, face(false, card), face(true, card)));
    stage.replaceChildren(
      h("div", { class: "progress" },
        h("span", { class: "tnum" }, `Karte ${reviewed + 1} von ${total}`),
        h("div", { class: "bar" }, h("i", { style: { width: `${(reviewed / Math.max(1, total)) * 100}%` } })),
        h("button", { type: "button", onclick: () => restart(true) }, "⇄ alle mischen")),
      box,
      flipped
        ? h("div", { class: "ratings" }, [1, 2, 3, 4].map((r) => h("button", { type: "button", class: `r${r}`, onclick: () => rate(r) }, RATING_LABEL[r], h("kbd", {}, String(r)))))
        : h("div", { class: "below" }, h("button", { type: "button", class: "primary", onclick: flip }, "Umdrehen ", h("kbd", {}, "Leertaste"))),
    );
    requestAnimationFrame(() => fit(box));
  }

  const onResize = () => { const b = stage.querySelector(".flip"); if (b) fit(b); };
  window.addEventListener("resize", onResize);
  cleanup.push(() => window.removeEventListener("resize", onResize), () => speechOk && speechSynthesis.cancel());

  onKey((e) => {
    if (typing(e)) return;
    if (e.key === " " || e.key === "Enter") {
      if (e.target instanceof Element && e.target.closest("button, a")) return; // the focused control acts itself
      e.preventDefault();
      flip();
    }
    else if (["1", "2", "3", "4"].includes(e.key)) rate(Number(e.key));
    else if (e.key.toLowerCase() === "a" && queue[0]) {
      const col = flipped ? to : from;
      speak(queue[0].cells[col], columns[col].lang);
    }
  });

  fillDirs();
  show(
    h("div", { class: "narrow" },
      h("div", { class: "top" },
        h("div", { class: "title" }, h("a", { class: "back", href: `#/l/${meta.id}` }, `← ${meta.name}`), h("h1", {}, "Üben"))),
      h("div", { class: "config" },
        h("label", { class: "field" }, "Von", fromSel),
        h("button", { type: "button", class: "ghost swap", title: "Richtung tauschen", "aria-label": "Richtung tauschen", onclick: () => setDir(to, from) }, "⇄"),
        h("label", { class: "field" }, "Nach", toSel),
        h("label", { class: "field" }, "Neue Karten je Sitzung", newSel)),
      statsBox,
      stage),
  );
  restart(false);
}

// ---------- start ----------

route();

if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
