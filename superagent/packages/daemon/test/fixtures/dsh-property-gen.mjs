// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Deterministic property-test support. A seeded PRNG makes every case
// reproducible from the seed alone; the runner reports the failing seed and a
// shrunk counterexample, so a red property is actionable without a debugger.
//
// No random source other than `makeRng(seed)` is used: two runs with the same
// seed produce the same cases, and shrinking re-runs the same `check` on
// progressively simpler inputs (never on product state).

// mulberry32: 32-bit state, deterministic across platforms and Node versions.
export function makeRng(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(min, max) { return min + Math.floor(next() * (max - min + 1)); },
    pick(list) { return list[Math.floor(next() * list.length)]; },
    bool(probability = 0.5) { return next() < probability; },
    chance(probability) { return next() < probability; },
    shuffle(list) {
      const copy = [...list];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    },
    string(alphabet, min = 1, max = 6) {
      const length = min + Math.floor(next() * (max - min + 1));
      let text = '';
      for (let i = 0; i < length; i += 1) text += alphabet[Math.floor(next() * alphabet.length)];
      return text;
    },
  };
}

/** Stable per-run seed: the same property run is reproducible from one number. */
export function runSeed(seed, run) {
  return ((Number(seed) >>> 0) + Math.imul(run + 1, 0x9e3779b1)) >>> 0;
}

function describe(value) {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value, (_key, item) => {
      if (item instanceof Error) return { name: item.name, message: item.message };
      return item;
    });
  } catch {
    return String(value);
  }
}

/**
 * Run one property over deterministic cases.
 *
 * `gen(rng)` returns a plain-data input (JSON-able, so a failure can print it).
 * `check(input)` runs the property with a *fresh* world each time: it must
 * reject (throw) when the invariant is violated.
 * `shrink(input)` returns simpler candidate inputs; the runner keeps the
 * smallest candidate that still fails.
 */
export async function checkProperty({
  name, seed = 0x5eed1234, runs = 24, gen, check, shrink = null,
}) {
  for (let run = 0; run < runs; run += 1) {
    const caseSeed = runSeed(seed, run);
    const input = gen(makeRng(caseSeed), run);
    let failure = null;
    try {
      await check(input, { seed: caseSeed, run });
    } catch (error) {
      failure = error;
    }
    if (!failure) continue;

    let minimal = input;
    if (shrink) {
      let changed = true;
      let rounds = 0;
      while (changed && rounds < 80) {
        changed = false;
        rounds += 1;
        for (const candidate of shrink(minimal)) {
          try {
            await check(candidate, { seed: caseSeed, run });
          } catch {
            minimal = candidate;
            changed = true;
            break;
          }
        }
      }
    }

    const message = [
      `property "${name}" failed`,
      `seed=${caseSeed} (base=${seed} run=${run})`,
      `minimal counterexample: ${describe(minimal)}`,
      failure instanceof Error ? failure.message : String(failure),
    ].join('\n');
    const wrapped = new Error(message);
    wrapped.seed = caseSeed;
    wrapped.counterexample = minimal;
    wrapped.cause = failure;
    throw wrapped;
  }
}

/** Drop elements from an array, one at a time, as shrink candidates. */
export function dropOne(list) {
  const candidates = [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    candidates.push([...list.slice(0, i), ...list.slice(i + 1)]);
  }
  return candidates;
}

/** Candidate shrinkers for a small enum-ish object: move one field to a simpler value. */
export function simplifyFields(value, domains) {
  const candidates = [];
  for (const [field, order] of Object.entries(domains)) {
    const index = order.indexOf(value[field]);
    for (let i = 0; i < index; i += 1) candidates.push({ ...value, [field]: order[i] });
  }
  return candidates;
}
