// Reads the tables of a Word file (.docx) in the browser, without libraries, and writes a glossary table as one.
// A .docx is a zip archive; the text lives in word/document.xml (WordprocessingML).
// Works in Node too (tests): it needs only (De)CompressionStream and TextDecoder/TextEncoder.

export class DocxError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---------- zip ----------

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** One file out of a zip archive, or null if the archive has no such file. */
export async function unzipFile(bytes, wanted) {
  if (u32(bytes, 0) === 0xe011cfd0) {
    throw new DocxError("old-format", "Das ist eine ältere Word-Datei (.doc). Bitte in Word als .docx speichern und erneut wählen.");
  }
  if (u32(bytes, 0) !== 0x04034b50) throw new DocxError("not-docx", "Die Datei ist keine Word-Datei (.docx).");
  // End of central directory: 22 bytes plus a comment of up to 64 KiB, at the very end.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (u32(bytes, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new DocxError("broken", "Die Datei ist beschädigt oder unvollständig.");
  const count = u16(bytes, eocd + 10);
  let at = u32(bytes, eocd + 16);
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (u32(bytes, at) !== 0x02014b50) throw new DocxError("broken", "Die Datei ist beschädigt oder unvollständig.");
    const method = u16(bytes, at + 10);
    const size = u32(bytes, at + 20);
    const nameLen = u16(bytes, at + 28);
    const extraLen = u16(bytes, at + 30);
    const commentLen = u16(bytes, at + 32);
    const local = u32(bytes, at + 42);
    const name = dec.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    at += 46 + nameLen + extraLen + commentLen;
    if (name !== wanted) continue;
    if (size === 0xffffffff || local === 0xffffffff) throw new DocxError("too-large", "Die Datei ist zu groß.");
    const start = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
    const data = bytes.subarray(start, start + size);
    if (method === 0) return data.slice();
    if (method === 8) return inflateRaw(data);
    throw new DocxError("broken", "Die Datei ist auf eine unbekannte Art komprimiert.");
  }
  return null;
}

// ---------- WordprocessingML ----------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e] ?? m);

const attr = (attrs, name) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? m[1] : null;
};

function cleanCell(paragraphs) {
  const lines = paragraphs.map((p) => p.replace(/[  ]+$/g, "").replace(/^[  ]+/g, ""));
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * The top-level tables of a document.xml, as tables → rows → cell texts.
 * Paragraphs within a cell are joined with "\n". Tables nested in a cell add their text to that cell.
 * Cells continued from the row above (vertical merge) repeat the text above.
 */
export function readTables(xml) {
  const tables = [];
  let depth = 0;           // table nesting
  let table = null;
  let row = null;
  let cell = null;         // { paras: [], para: string|null, cont: bool }
  let inRun = false;
  let inText = false;
  let skip = 0;            // inside content that would repeat or is not shown: mc:Fallback, w:txbxContent, w:moveFrom
  const re = /<([?!][^>]*)>|<(\/?)([\w:.-]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[1] !== undefined) continue; // declarations, comments
    if (m[6] !== undefined) {
      if (inText && !skip && cell && cell.para !== null) cell.para += decodeEntities(m[6]);
      continue;
    }
    const close = m[2] === "/";
    const tag = m[3];
    const self = m[5] === "/";
    const attrs = m[4];
    if (tag === "mc:Fallback" || tag === "w:txbxContent" || tag === "w:moveFrom") {
      if (!self) skip += close ? -1 : 1;
      continue;
    }
    if (skip) continue;
    switch (tag) {
      case "w:tbl":
        if (close) {
          depth--;
          if (depth === 0) { tables.push(table); table = null; }
        } else if (!self) {
          depth++;
          if (depth === 1) table = [];
        }
        break;
      case "w:tr":
        if (depth !== 1) break;
        if (close) { table.push(row); row = null; } else if (!self) row = [];
        break;
      case "w:tc":
        if (depth !== 1) break;
        if (close) {
          if (cell.para !== null) cell.paras.push(cell.para);
          const above = table.at(-1)?.[row.length];
          row.push(cell.cont && above !== undefined ? above : cleanCell(cell.paras));
          cell = null;
        } else if (!self) cell = { paras: [], para: null, cont: false };
        else row?.push("");
        break;
      case "w:vMerge":
        if (cell && depth === 1 && !close) {
          const v = attr(attrs, "w:val");
          cell.cont = v === null || v === "continue";
        }
        break;
      case "w:p":
        if (!cell) break;
        if (self) cell.paras.push("");
        else if (close) { if (cell.para !== null) cell.paras.push(cell.para); cell.para = null; }
        else cell.para = "";
        break;
      case "w:r":
        if (!self) inRun = !close;
        break;
      case "w:t":
        if (!self) inText = !close;
        break;
      default:
        if (!cell || cell.para === null || !inRun || close) break;
        // Tab stops (w:pPr/w:tabs/w:tab) are formatting; only a w:tab inside a run is a character.
        if (tag === "w:tab") cell.para += " ";
        else if (tag === "w:br" || tag === "w:cr") cell.para += "\n";
        else if (tag === "w:noBreakHyphen") cell.para += "-";
    }
  }
  return tables;
}

/** The custom document properties of a .docx (File → Properties in Word), as { name: text }. */
export async function docxProperties(bytes) {
  const xml = await unzipFile(bytes, "docProps/custom.xml");
  const out = {};
  if (!xml) return out;
  const re = /<property\b([^>]*)>\s*<vt:\w+>([^<]*)<\/vt:\w+>/g;
  for (const m of new TextDecoder().decode(xml).matchAll(re)) {
    const name = attr(m[1], "name");
    if (name) out[decodeEntities(name)] = decodeEntities(m[2]);
  }
  return out;
}

/** All top-level tables of a .docx file (bytes), as tables → rows → cell texts. */
export async function docxTables(bytes) {
  const xml = await unzipFile(bytes, "word/document.xml");
  if (!xml) throw new DocxError("not-docx", "Die Datei ist keine Word-Datei (.docx).");
  return readTables(new TextDecoder().decode(xml));
}

// ---------- writing a zip ----------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Deflated bytes, or null where the browser cannot compress (the file is then stored as is). */
async function deflateRaw(bytes) {
  if (typeof CompressionStream === "undefined") return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

/** A zip archive of { name: text }. */
async function zip(files, date = new Date()) {
  const enc = new TextEncoder();
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = enc.encode(text);
    const packed = await deflateRaw(raw);
    const method = packed && packed.length < raw.length ? 8 : 0;
    const data = method ? packed : raw;
    const nm = enc.encode(name);
    const fields = (v, at) => {
      v.setUint16(at, 20, true);            // version needed
      v.setUint16(at + 4, method, true);
      v.setUint16(at + 6, time, true);
      v.setUint16(at + 8, day, true);
      v.setUint32(at + 10, crc32(raw), true);
      v.setUint32(at + 14, data.length, true);
      v.setUint32(at + 18, raw.length, true);
      v.setUint16(at + 22, nm.length, true);
    };
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    fields(local, 4);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);              // version made by
    fields(cd, 6);
    cd.setUint32(42, offset, true);
    parts.push(new Uint8Array(local.buffer), nm, data);
    central.push(new Uint8Array(cd.buffer), nm);
    offset += 30 + nm.length + data.length;
  }
  const size = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, central.length / 2, true);
  end.setUint16(10, central.length / 2, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}

// ---------- writing a .docx ----------

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
// Characters XML 1.0 does not allow; tabs become spaces (the reader turns a Word tab into one anyway).
const xmlText = (s) => String(s).replace(/\t/g, " ").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const PAGE = { width: 11906, height: 16838, margin: 1134 }; // A4, 2 cm margins (twentieths of a point)

function para(text, { bold = false, size } = {}) {
  if (!text) return "<w:p/>";
  const rPr = bold || size ? `<w:rPr>${bold ? "<w:b/>" : ""}${size ? `<w:sz w:val="${size}"/>` : ""}</w:rPr>` : "";
  return `<w:p><w:r>${rPr}<w:t xml:space="preserve">${xmlText(text)}</w:t></w:r></w:p>`;
}

function cell(text, width, { bold = false, shade = null, span = 1 } = {}) {
  const props = `<w:tcW w:w="${width * span}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ""}` +
    (shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${shade}"/>` : "");
  const lines = String(text ?? "").split("\n");
  return `<w:tc><w:tcPr>${props}</w:tcPr>${lines.map((l) => para(l, { bold })).join("")}</w:tc>`;
}

/**
 * A Word document with a title and one table: an optional header row (repeated on every page),
 * section rows as one cell across the table, and one row per entry with a paragraph per line.
 * rows: [{ section: name } | { cells: [text] }] (see exportTable in glossary.js).
 * properties: { name: text }, stored as custom document properties (Word keeps them when it saves the file).
 */
export function tableDocx({ title, header, rows, width, properties = {} }) {
  const n = width ?? header?.length ?? Math.max(1, ...rows.map((r) => r.cells?.length ?? 1));
  const col = Math.floor((PAGE.width - 2 * PAGE.margin) / n);
  const border = (side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`;
  const tblPr = `<w:tblPr><w:tblW w:w="${col * n}" w:type="dxa"/><w:tblLayout w:type="fixed"/>` +
    `<w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("")}</w:tblBorders>` +
    `<w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr>`;
  const grid = `<w:tblGrid>${`<w:gridCol w:w="${col}"/>`.repeat(n)}</w:tblGrid>`;
  const trs = [];
  if (header) trs.push(`<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${header.map((h) => cell(h, col, { bold: true, shade: "E7E6E2" })).join("")}</w:tr>`);
  for (const r of rows) {
    trs.push(r.section != null
      ? `<w:tr><w:trPr><w:cantSplit/></w:trPr>${cell(r.section, col, { bold: true, shade: "F3F2EE", span: n })}</w:tr>`
      : `<w:tr><w:trPr><w:cantSplit/></w:trPr>${Array.from({ length: n }, (_, i) => cell(r.cells[i] ?? "", col)).join("")}</w:tr>`);
  }
  const body = (title ? para(title, { bold: true, size: 32 }) : "") + `<w:tbl>${tblPr}${grid}${trs.join("")}</w:tbl>` +
    `<w:p/><w:sectPr><w:pgSz w:w="${PAGE.width}" w:h="${PAGE.height}"/>` +
    `<w:pgMar w:top="${PAGE.margin}" w:right="${PAGE.margin}" w:bottom="${PAGE.margin}" w:left="${PAGE.margin}" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr>`;

  return zip({
    "[Content_Types].xml": `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/></Types>',
    "_rels/.rels": `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/>` +
      `<Relationship Id="rId2" Type="${REL}/custom-properties" Target="docProps/custom.xml"/></Relationships>`,
    "docProps/custom.xml": `${XML_HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" ` +
      'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
      Object.entries(properties).map(([name, value], i) =>
        `<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="${i + 2}" name="${xmlText(name).replace(/"/g, "&quot;")}"><vt:lpwstr>${xmlText(value)}</vt:lpwstr></property>`).join("") +
      "</Properties>",
    "word/_rels/document.xml.rels": `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/></Relationships>`,
    "word/styles.xml": `${XML_HEAD}<w:styles xmlns:w="${W}"><w:docDefaults>` +
      '<w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:rPrDefault>' +
      '<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="252" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>',
    "word/document.xml": `${XML_HEAD}<w:document xmlns:w="${W}" xmlns:r="${REL}"><w:body>${body}</w:body></w:document>`,
  });
}
