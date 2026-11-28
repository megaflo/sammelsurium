// Link payloads. Everything travels in the URL fragment, which browsers never send to the server.
//
// Participant link  #g=<blob>   blob = 0x01 | key(16) | iv(12) | AES-128-GCM ciphertext
//   The key is in the link, so this hides the name from casual view and detects edited links;
//   it does not protect against whoever holds the link. Plaintext: {"n": name, "x": expiry}.
//
// Organizer link    #o=<blob>   blob = 0x01 | salt(16) | iv(12) | AES-256-GCM ciphertext
//   The key comes from the organizer's password (PBKDF2-SHA256), so the link alone reveals nothing.
//   Plaintext: {"names": [...], "assignment": [...], "expires": "YYYY-MM-DD", "created": "YYYY-MM-DD"}.

import { isDerangement } from "./draw.js";

export const VERSION = 1;
export const PBKDF2_ITERATIONS = 600000;
const AAD_PARTICIPANT = new TextEncoder().encode("wichteln/participant/1");
const AAD_ORGANIZER = new TextEncoder().encode("wichteln/organizer/1");
const enc = new TextEncoder();
const dec = new TextDecoder();

export class LinkError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function toBase64Url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(str) {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) throw new LinkError("damaged", "Der Link enthält ungültige Zeichen.");
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  let bin;
  try { bin = atob(s + "===".slice((s.length + 3) % 4)); } catch { throw new LinkError("damaged", "Der Link ist unvollständig."); }
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

function header(bytes, saltLen) {
  if (bytes.length < 1 + saltLen + 12 + 16) throw new LinkError("damaged", "Der Link ist unvollständig.");
  if (bytes[0] !== VERSION) throw new LinkError("version", "Der Link stammt aus einer anderen Version.");
  return { a: bytes.slice(1, 1 + saltLen), iv: bytes.slice(1 + saltLen, 13 + saltLen), ct: bytes.slice(13 + saltLen) };
}

// ---------- participant ----------

export async function sealParticipant({ name, expires }) {
  const raw = random(16), iv = random(12);
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: AAD_PARTICIPANT }, key, enc.encode(JSON.stringify({ n: name, x: expires }))));
  return toBase64Url(concat([VERSION], raw, iv, ct));
}

export async function openParticipant(blob) {
  const { a: raw, iv, ct } = header(fromBase64Url(blob), 16);
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  let data;
  try {
    data = JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: AAD_PARTICIPANT }, key, ct)));
  } catch {
    throw new LinkError("damaged", "Der Link ist beschädigt.");
  }
  if (typeof data?.n !== "string" || !data.n || data.n.length > 100 || !isDate(data.x)) {
    throw new LinkError("damaged", "Der Link ist beschädigt.");
  }
  return { name: data.n, expires: data.x };
}

// ---------- organizer ----------

async function passwordKey(password, salt, usage) {
  const base = await crypto.subtle.importKey("raw", enc.encode(password.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, [usage]);
}

export async function sealOrganizer(data, password) {
  const salt = random(16), iv = random(12);
  const key = await passwordKey(password, salt, "encrypt");
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: AAD_ORGANIZER }, key, enc.encode(JSON.stringify(data))));
  return toBase64Url(concat([VERSION], salt, iv, ct));
}

export async function openOrganizer(blob, password) {
  const { a: salt, iv, ct } = header(fromBase64Url(blob), 16);
  const key = await passwordKey(password, salt, "decrypt");
  let data;
  try {
    data = JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: AAD_ORGANIZER }, key, ct)));
  } catch {
    throw new LinkError("password", "Das Passwort stimmt nicht. Bitte noch einmal versuchen.");
  }
  const { names, assignment, expires, created } = data ?? {};
  if (!Array.isArray(names) || !names.every((n) => typeof n === "string" && n) ||
      !isDerangement(assignment, names.length) || !isDate(expires) || !isDate(created)) {
    throw new LinkError("damaged", "Die Übersicht ist beschädigt.");
  }
  return { names, assignment, expires, created };
}
