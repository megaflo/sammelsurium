// Spaced repetition: SM-2-lite, a simplified SuperMemo-2 (the same scheduler as the EPA trainer).
// A card's state: { ease, interval_days, due (ISO time), reps }.

/** Rating 1 = Nochmal, 2 = Schwer, 3 = Gut, 4 = Leicht */
export const RATING_LABEL = { 1: "Nochmal", 2: "Schwer", 3: "Gut", 4: "Leicht" };

const DAY = 86_400_000;
export const MIN_EASE = 1.3;
export const START_EASE = 2.5;

const round = (n) => Math.round(n * 100) / 100;

export function newCardState(now) {
  return { ease: START_EASE, interval_days: 0, due: now.toISOString(), reps: 0 };
}

/**
 * - "Nochmal" resets reps, shows again in 1 minute (same session), ease -0.2
 * - first success → 1 day, second → 3 days (Leicht: 4), then interval × ease (×1.3 bonus for Leicht, ×1.2 for Schwer)
 */
export function schedule(prev, rating, now = new Date()) {
  const s = prev ?? newCardState(now);
  let ease = s.ease;
  let reps = s.reps;
  let interval;
  if (rating === 1) {
    ease = Math.max(MIN_EASE, ease - 0.2);
    return { ease: round(ease), interval_days: 0, due: new Date(now.getTime() + 60_000).toISOString(), reps: 0 };
  }
  if (rating === 2) ease = Math.max(MIN_EASE, ease - 0.15);
  if (rating === 4) ease = ease + 0.15;
  reps += 1;
  if (reps === 1) interval = rating === 4 ? 2 : 1;
  else if (reps === 2) interval = rating === 4 ? 4 : rating === 2 ? 2 : 3;
  else {
    const factor = rating === 2 ? 1.2 : rating === 4 ? ease * 1.3 : ease;
    interval = Math.max(s.interval_days + 1, Math.round(s.interval_days * factor));
  }
  return { ease: round(ease), interval_days: interval, due: new Date(now.getTime() + interval * DAY).toISOString(), reps };
}

export function isDue(s, now = new Date()) {
  return !s || new Date(s.due).getTime() <= now.getTime();
}

/** Order of a session: due cards first (oldest due first), then up to `maxNew` new cards in list order. */
export function sessionQueue(cards, state, now = new Date(), maxNew = Infinity) {
  const st = state?.cards ?? {};
  const due = cards.filter((c) => st[c.id] && isDue(st[c.id], now)).sort((a, b) => st[a.id].due.localeCompare(st[b.id].due));
  const fresh = cards.filter((c) => !st[c.id]).slice(0, maxNew);
  return [...due, ...fresh];
}

export function srsStats(cards, state, now = new Date()) {
  const st = state?.cards ?? {};
  let learned = 0;
  let due = 0;
  let fresh = 0;
  for (const c of cards) {
    const s = st[c.id];
    if (!s) fresh++;
    else if (isDue(s, now)) due++;
    else learned++;
  }
  return { learned, due, fresh, total: cards.length };
}
