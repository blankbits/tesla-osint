import { describe, expect, it } from 'vitest';
import {
  buildAustinBuckets,
  findBucketIndex,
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
});
