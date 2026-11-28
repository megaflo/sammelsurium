import test from "node:test";
import assert from "node:assert/strict";
import {
  sealParticipant, openParticipant, sealOrganizer, openOrganizer, toBase64Url, fromBase64Url, LinkError,
} from "../tools/wichteln/crypto.js";
import {
  derangement, isDerangement, splitNames, nameProblem, allDistinct, isExpired, defaultExpiry, dateString,
} from "../tools/wichteln/draw.js";

const flip = (blob, at) => {
  const b = fromBase64Url(blob);
  b[at] ^= 1;
  return toBase64Url(b);
};

test("base64url round trip and rejection of junk", () => {
  for (let n = 0; n < 40; n++) {
    const bytes = crypto.getRandomValues(new Uint8Array(n + 1));
    const s = toBase64Url(bytes);
    assert.match(s, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(fromBase64Url(s), bytes);
  }
  assert.throws(() => fromBase64Url("abc+def"), LinkError);
  assert.throws(() => fromBase64Url("abcde"), LinkError);
});

test("derangements: nobody draws themselves, everyone is drawn once", () => {
  for (let n = 2; n <= 30; n++) {
    for (let k = 0; k < 20; k++) assert.ok(isDerangement(derangement(n), n));
  }
  assert.throws(() => derangement(1));
  assert.ok(!isDerangement([0, 2, 1], 3));
  assert.ok(!isDerangement([1, 1, 0], 3));
});

test("derangements of 3 are both possible cycles, roughly equally often", () => {
  const counts = {};
  for (let k = 0; k < 2000; k++) {
    const key = derangement(3).join("");
    counts[key] = (counts[key] ?? 0) + 1;
  }
  assert.deepEqual(Object.keys(counts).sort(), ["120", "201"]);
  for (const c of Object.values(counts)) assert.ok(c > 850 && c < 1150, `skewed: ${JSON.stringify(counts)}`);
});

test("derangements of 4 include two-person swaps", () => {
  const seen = new Set();
  for (let k = 0; k < 500; k++) seen.add(derangement(4).join(""));
  assert.equal(seen.size, 9);
});

test("participant links round trip and every link is different", async () => {
  const a = await sealParticipant({ name: "Jürgen 🎅", expires: "2026-12-31" });
  const b = await sealParticipant({ name: "Jürgen 🎅", expires: "2026-12-31" });
  assert.notEqual(a, b);
  assert.ok(a.length < 120, `link payload is ${a.length} chars`);
  assert.deepEqual(await openParticipant(a), { name: "Jürgen 🎅", expires: "2026-12-31" });
  assert.ok(!new TextDecoder().decode(fromBase64Url(a)).includes("Jürgen"));
});

test("edited or cut participant links are rejected", async () => {
  const blob = await sealParticipant({ name: "Ben", expires: "2026-12-31" });
  const len = fromBase64Url(blob).length;
  for (const at of [1, 20, 30, len - 1]) {
    await assert.rejects(openParticipant(flip(blob, at)), (e) => e.code === "damaged");
  }
  await assert.rejects(openParticipant(blob.slice(0, 30)), (e) => e.code === "damaged");
  await assert.rejects(openParticipant(flip(blob, 0)), (e) => e.code === "version");
});

test("organizer list round trips with the password and fails without it", async () => {
  const data = { names: ["Anna", "Ben", "Carla"], assignment: [2, 0, 1], expires: "2026-12-31", created: "2026-11-28" };
  const blob = await sealOrganizer(data, "tannenbaum");
  assert.deepEqual(await openOrganizer(blob, "tannenbaum"), data);
  await assert.rejects(openOrganizer(blob, "Tannenbaum"), (e) => e.code === "password");
  await assert.rejects(openOrganizer(flip(blob, 40), "tannenbaum"), (e) => e.code === "password");
  const text = new TextDecoder().decode(fromBase64Url(blob));
  assert.ok(!text.includes("Anna"));
});

test("an organizer list with an invalid assignment is rejected", async () => {
  const blob = await sealOrganizer({ names: ["A", "B", "C"], assignment: [0, 1, 2], expires: "2026-12-31", created: "2026-11-28" }, "password1");
  await assert.rejects(openOrganizer(blob, "password1"), (e) => e.code === "damaged");
});

test("participant and organizer payloads can't be swapped", async () => {
  const p = await sealParticipant({ name: "Ben", expires: "2026-12-31" });
  await assert.rejects(openOrganizer(p, "whatever"), LinkError);
});

test("names: splitting, duplicates and length", () => {
  assert.deepEqual(splitNames(" Anna,  Ben\nCarla ;; Dieter  Paul "), ["Anna", "Ben", "Carla", "Dieter Paul"]);
  assert.equal(nameProblem("Ben", ["Anna"]), null);
  assert.match(nameProblem("anna", ["Anna"]), /schon/);
  assert.match(nameProblem("x".repeat(41), []), /höchstens/);
  assert.match(nameProblem("", []), /eingeben/);
});

test("names that only look different count as the same person", () => {
  const composed = "J\u00fcrgen", decomposed = "Ju\u0308rgen";
  assert.deepEqual(splitNames(decomposed), [composed]);
  assert.match(nameProblem(splitNames(decomposed)[0], [composed]), /schon/);
  assert.deepEqual(splitNames("Anna\u200b, \u00a0Ben\u00a0"), ["Anna", "Ben"]);
  assert.match(nameProblem(splitNames("Anna\u200b")[0], ["Anna"]), /schon/);
  assert.ok(!allDistinct(["Anna", "Ben", "anna\u200b"]));
  assert.ok(allDistinct(["Anna", "Ben", "Carla"]));
});

test("expiry: valid through the whole day, sensible default", () => {
  assert.ok(!isExpired("2026-12-31", new Date(2026, 11, 31, 23, 59)));
  assert.ok(isExpired("2026-12-31", new Date(2027, 0, 1, 0, 1)));
  assert.equal(defaultExpiry(new Date(2026, 10, 28)), "2026-12-31");
  assert.equal(defaultExpiry(new Date(2026, 11, 20)), dateString(new Date(2027, 0, 31)));
});
