// Reads the tables of a Word file (.docx) in the browser, without libraries.
// A .docx is a zip archive; the text lives in word/document.xml (WordprocessingML).
// Works in Node too (tests): it needs only DecompressionStream and TextDecoder.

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

/** All top-level tables of a .docx file (bytes), as tables → rows → cell texts. */
export async function docxTables(bytes) {
  const xml = await unzipFile(bytes, "word/document.xml");
  if (!xml) throw new DocxError("not-docx", "Die Datei ist keine Word-Datei (.docx).");
  return readTables(new TextDecoder().decode(xml));
}
