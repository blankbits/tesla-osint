export type BucketGranularity = 'hour' | 'day' | 'week';

export interface AustinBucket {
  startSec: number;
  endSec: number;
  startIso: string;
  endIso: string;
  label: string;
  axisLabel: string;
  shortRangeLabel: string;
  truePositives: number;
  reviewCount: number;
  frames: number;
}

export function normalizeGranularity(value: string | null | undefined): BucketGranularity;
export function buildAustinBuckets(
  minSec: number | null,
  maxSec: number | null,
  granularity: BucketGranularity
): AustinBucket[];
export function findBucketIndex(
  buckets: ReadonlyArray<{ startSec: number; endSec: number }>,
  epochSec: number
): number;
