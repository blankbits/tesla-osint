import { describe, expect, it } from 'vitest';
import {
  SLOT_SEC,
  annotateBucketsAndGaps,
  buildAustinBuckets,
  findBucketIndex,
  formatAustinGapLabel,
  normalizeGranularity,
} from '../../lib/timeBuckets.js';

describe('timeBuckets helpers', () => {
  it('normalizes granularity aliases cleanly', () => {
    expect(normalizeGranularity('hour')).toBe('hour');
    expect(normalizeGranularity('1d')).toBe('day');
    expect(normalizeGranularity('week')).toBe('week');
    expect(normalizeGranularity('unknown')).toBe('hour');
    expect(normalizeGranularity(null)).toBe('hour');
  });

  it('builds continuous zero-filled hourly buckets', () => {
    const start = Math.floor(Date.parse('2026-12-24T18:15:00Z') / 1000); // 12:15 CST
    const end = Math.floor(Date.parse('2026-12-24T21:45:00Z') / 1000);   // 15:45 CST
    const buckets = buildAustinBuckets(start, end, 'hour');

    expect(buckets).toHaveLength(4);
    expect(buckets[0].label).toBe('Dec 24 12:00');
    expect(buckets[0].axisLabel).toBe('Dec 24');
    expect(buckets[0].shortRangeLabel).toBe('Dec 24 12:00–13:00 CT');
    expect(buckets[1].axisLabel).toBe('13:00');
    expect(buckets[3].label).toBe('Dec 24 15:00');
    expect(buckets.every((b) => b.endSec - b.startSec === 3600)).toBe(true);
    expect(findBucketIndex(buckets, start)).toBe(0);
    expect(findBucketIndex(buckets, end)).toBe(3);
    expect(findBucketIndex(buckets, buckets[0].startSec - 1)).toBe(-1);
    expect(findBucketIndex(buckets, buckets[3].endSec)).toBe(-1);
  });

  it('aligns daily buckets to Austin midnight across CST and CDT', () => {
    // Winter CST (-06:00): 2026-12-24 02:00Z is still Dec 23 20:00 CST
    const cstLo = Math.floor(Date.parse('2026-12-24T02:00:00Z') / 1000);
    const cstHi = Math.floor(Date.parse('2026-12-25T15:00:00Z') / 1000); // Dec 25 09:00 CST
    const cstBuckets = buildAustinBuckets(cstLo, cstHi, 'day');

    expect(cstBuckets).toHaveLength(3);
    expect(cstBuckets.map((b) => b.label)).toEqual(['Dec 23', 'Dec 24', 'Dec 25']);
    expect(cstBuckets[0].startIso).toBe('2026-12-23T06:00:00.000Z');
    expect(cstBuckets[1].startIso).toBe('2026-12-24T06:00:00.000Z');
    expect(cstBuckets[2].startIso).toBe('2026-12-25T06:00:00.000Z');
    expect(findBucketIndex(cstBuckets, cstLo)).toBe(0);

    // Summer CDT (-05:00): 2026-07-10 04:00Z is Jul 9 23:00 CDT
    const cdtLo = Math.floor(Date.parse('2026-07-10T04:00:00Z') / 1000);
    const cdtHi = Math.floor(Date.parse('2026-07-10T12:00:00Z') / 1000);
    const cdtBuckets = buildAustinBuckets(cdtLo, cdtHi, 'day');
    expect(cdtBuckets).toHaveLength(2);
    expect(cdtBuckets[0].startIso).toBe('2026-07-09T05:00:00.000Z');
    expect(cdtBuckets[1].startIso).toBe('2026-07-10T05:00:00.000Z');
  });

  it('aligns weekly buckets to Austin Monday midnight', () => {
    // Dec 24, 2026 is a Thursday -> week starts Monday Dec 21, 2026 00:00 CST (06:00Z)
    const lo = Math.floor(Date.parse('2026-12-24T18:00:00Z') / 1000);
    // Dec 29, 2026 is a Tuesday -> week starts Monday Dec 28, 2026 00:00 CST (06:00Z)
    const hi = Math.floor(Date.parse('2026-12-29T18:00:00Z') / 1000);
    const buckets = buildAustinBuckets(lo, hi, 'week');

    expect(buckets).toHaveLength(2);
    expect(buckets[0].label).toBe('Wk Dec 21');
    expect(buckets[0].shortRangeLabel).toBe('Dec 21 – Dec 27 CT');
    expect(buckets[0].startIso).toBe('2026-12-21T06:00:00.000Z');
    expect(buckets[1].label).toBe('Wk Dec 28');
    expect(buckets[1].shortRangeLabel).toBe('Dec 28 – Jan 3 CT');
    expect(buckets[1].startIso).toBe('2026-12-28T06:00:00.000Z');
    expect(findBucketIndex(buckets, lo)).toBe(0);
    expect(findBucketIndex(buckets, hi)).toBe(1);
  });

  it('classifies complete, partial, missing, and in_progress hourly buckets and merges gaps', () => {
    const base = Math.floor(Date.parse('2026-12-26T20:00:00Z') / 1000); // Dec 26 14:00 CST
    // 4 hours: 14:00 (partial), 15:00 (missing), 16:00 (complete), 17:00 (in_progress)
    const nowSec = base + 3 * 3600 + 25 * 60; // 17:25 CST (5 closed slots in 17:00)
    const buckets = buildAustinBuckets(base, nowSec, 'hour');
    const slotCounts = new Map<number, number>();

    // Hour 14:00 -> 9 covered slots, 3 missing slots (15 min)
    for (let i = 0; i < 9; i += 1) slotCounts.set(base + i * SLOT_SEC, 550);
    // Hour 15:00 -> 0 covered slots (all 12 missing)
    // Hour 16:00 -> 11 covered slots, 1 single uncovered slot (5 min < 10 min threshold => complete)
    for (let i = 0; i < 11; i += 1) slotCounts.set(base + 2 * 3600 + i * SLOT_SEC, 550);
    // Hour 17:00 -> all 5 closed slots covered (live current hour => in_progress)
    for (let i = 0; i < 5; i += 1) slotCounts.set(base + 3 * 3600 + i * SLOT_SEC, 550);

    buckets[0].truePositives = 18;
    buckets[2].truePositives = 22;
    const annotations = [
      {
        startSec: base + 9 * SLOT_SEC,
        endSec: base + 2 * 3600,
        category: 'maintenance',
        reason: 'Index fix rollout',
      },
    ];

    const { gaps, totalMissingMinutes } = annotateBucketsAndGaps(
      buckets,
      slotCounts,
      base,
      nowSec,
      'hour',
      annotations
    );

    expect(buckets[0].dataStatus).toBe('partial');
    expect(buckets[0].missingMinutes).toBe(15);
    expect(buckets[0].coveragePct).toBe(0.75);
    expect(buckets[0].gapReason).toBe('Index fix rollout');

    expect(buckets[1].dataStatus).toBe('missing');
    expect(buckets[1].missingMinutes).toBe(60);
    expect(buckets[1].coveragePct).toBe(0);
    expect(buckets[1].gapReason).toBe('Index fix rollout');

    expect(buckets[2].dataStatus).toBe('complete');
    expect(buckets[2].missingMinutes).toBe(5);
    expect(buckets[2].gapReason).toBeNull();

    expect(buckets[3].dataStatus).toBe('in_progress');
    expect(buckets[3].expectedSlots).toBe(5);
    expect(buckets[3].observedSlots).toBe(5);
    expect(buckets[3].coveragePct).toBe(1);

    // Single 5-min dip at 16:55 is excluded (< 10m); 14:45–16:00 merged as one 75-min gap
    expect(gaps).toHaveLength(1);
    expect(gaps[0].durationMin).toBe(75);
    expect(gaps[0].label).toBe('Dec 26 14:45–16:00 CT');
    expect(gaps[0].reason).toBe('Index fix rollout');
    expect(totalMissingMinutes).toBe(75);
  });

  it('computes ratePerObservedHour and clamps current day buckets', () => {
    const dayStart = Math.floor(Date.parse('2026-12-26T06:00:00Z') / 1000); // Dec 26 00:00 CST
    const nextDay = Math.floor(Date.parse('2026-12-27T06:00:00Z') / 1000); // Dec 27 00:00 CST
    const nowSec = nextDay + 6 * 3600; // Dec 27 06:00 CST
    const buckets = buildAustinBuckets(dayStart, nowSec, 'day');
    const slotCounts = new Map<number, number>();

    // Dec 26: 240 of 288 slots covered (20 active hours)
    for (let i = 0; i < 240; i += 1) slotCounts.set(dayStart + i * SLOT_SEC, 600);
    // Dec 27: all 72 elapsed slots covered (in_progress, NOT partial)
    for (let i = 0; i < 72; i += 1) slotCounts.set(nextDay + i * SLOT_SEC, 600);

    buckets[0].truePositives = 300;
    annotateBucketsAndGaps(buckets, slotCounts, dayStart, nowSec, 'day', []);

    expect(buckets[0].dataStatus).toBe('partial');
    expect(buckets[0].missingMinutes).toBe(240);
    expect(buckets[0].ratePerObservedHour).toBe(15); // 300 / 20h
    expect(buckets[1].dataStatus).toBe('in_progress');
    expect(buckets[1].coveragePct).toBe(1);
  });

  it('formats cross-midnight gap labels in Austin CT', () => {
    const s = Math.floor(Date.parse('2026-12-27T05:45:00Z') / 1000); // Dec 26 23:45 CST
    const e = Math.floor(Date.parse('2026-12-27T06:15:00Z') / 1000); // Dec 27 00:15 CST
    expect(formatAustinGapLabel(s, e)).toBe('Dec 26 23:45 – Dec 27 00:15 CT');
  });
});
