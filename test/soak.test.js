// The verdicts of scripts/soak.js (the soak itself runs with npm run soak,
// not in the tests: it needs node --expose-gc, bash and /proc).
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { slope, median, summarize, verdict, BYTES_PER_ROUND_LIMIT } =
  require('../scripts/soak.js');

test('slope is the least-squares slope per round', () => {
  assert.strictEqual(slope([5, 5, 5, 5]), 0);
  assert.strictEqual(slope([1, 3, 5, 7, 9]), 2);
  assert.strictEqual(slope([10, 8, 6]), -2);
  assert.strictEqual(slope([4, 4, 6, 6]), 0.8);
  assert.strictEqual(median([3, 1, 2]), 2);
  assert.strictEqual(median([4, 1, 3, 2]), 2.5);
});

test('a byte measure grows only above the limit, and only in the second half', () => {
  const rounds = (f) => Float64Array.from({ length: 200 }, (_, i) => f(i));
  // Warm-up in the first half does not count.
  const warm = summarize(rounds((i) => 4e6 + Math.min(i, 100) * 5000), 'bytes');
  assert.strictEqual(warm.slope, 0);
  assert.strictEqual(verdict(warm, 'bytes'), 'flat');
  const under = summarize(rounds((i) => 4e6 + i * (BYTES_PER_ROUND_LIMIT - 1)), 'bytes');
  assert.strictEqual(under.grows, false);
  const over = summarize(rounds((i) => 4e6 + i * 3 * BYTES_PER_ROUND_LIMIT), 'bytes');
  assert.strictEqual(over.grows, true);
  assert.match(verdict(over, 'bytes'), /^grows by 3072 B per round/);
});

test('a count grows when any round ends above its first round', () => {
  assert.strictEqual(verdict(summarize([2, 2, 2, 2, 1, 2], 'count'), 'count'), 'flat');
  const once = summarize([0, 0, 1, 0, 0, 0], 'count');
  assert.strictEqual(once.grows, true);
  assert.strictEqual(verdict(once, 'count'), 'rose from 0 to 1 (first in round 3)');
  const each = summarize([2, 3, 4, 5, 6, 7], 'count');
  assert.strictEqual(verdict(each, 'count'),
    'grows by 1.000 per round; rose from 2 to 7 (first in round 2)');
});
