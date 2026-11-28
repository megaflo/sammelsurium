// Drawing names, validating names and date helpers. No DOM access, so tests can import it.

export const MIN_PEOPLE = 3;
export const MAX_PEOPLE = 100;
export const MAX_NAME = 40;

// Uniform random integer in [0, n), from the platform CSPRNG, without modulo bias.
export function randomInt(n) {
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % n;
}

// Uniformly random permutation of 0..n-1 (Fisher–Yates).
export function permutation(n) {
  const p = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [p[i], p[j]] = [p[j], p[i]];
  }
  return p;
}

// Uniformly random derangement: result[i] is whom person i gives to, never i itself.
// Rejection sampling needs about e ≈ 2.7 tries on average.
export function derangement(n) {
  if (n < 2) throw new Error("need at least two people");
  for (;;) {
    const p = permutation(n);
    if (p.every((v, i) => v !== i)) return p;
  }
}

export function isDerangement(a, n) {
  return Array.isArray(a) && a.length === n &&
    new Set(a).size === n && a.every((v, i) => Number.isInteger(v) && v >= 0 && v < n && v !== i);
}

// One canonical spelling per name: composed Unicode (NFC), no invisible format characters
// such as zero-width spaces, single spaces. Without this, "Jürgen" pasted in two encodings
// would count as two people, and one person could draw their own name.
export function cleanName(s) {
  return s.normalize("NFC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
}

// Splits pasted input ("Anna, Ben\nCarla") into cleaned names.
export function splitNames(text) {
  return text.split(/[,;\n]+/).map(cleanName).filter(Boolean);
}

const nameKey = (s) => cleanName(s).toLocaleLowerCase("de");

// True if no two names are the same person by the rules above.
export function allDistinct(names) {
  return new Set(names.map(nameKey)).size === names.length;
}

// Returns a problem description, or null if the name can be added.
export function nameProblem(name, existing) {
  if (!name) return "Bitte einen Namen eingeben.";
  if (name.length > MAX_NAME) return `Ein Name darf höchstens ${MAX_NAME} Zeichen haben.`;
  const key = nameKey(name);
  const twin = existing.find((n) => nameKey(n) === key);
  if (twin) return `${twin} steht schon auf der Liste.`;
  if (existing.length >= MAX_PEOPLE) return `Es können höchstens ${MAX_PEOPLE} Personen mitmachen.`;
  return null;
}

// Local calendar date as YYYY-MM-DD.
export function dateString(d = new Date()) {
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// A link is valid through the whole expiry day.
export function isExpired(expires, now = new Date()) {
  return dateString(now) > expires;
}

// 31 December of this year, or six weeks from now if that is less than two weeks away.
export function defaultExpiry(now = new Date()) {
  const endOfYear = new Date(now.getFullYear(), 11, 31);
  if (endOfYear - now < 14 * 864e5) return dateString(new Date(now.getTime() + 42 * 864e5));
  return dateString(endOfYear);
}

export function formatDate(s) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("de-DE", { day: "numeric", month: "long", year: "numeric" });
}
