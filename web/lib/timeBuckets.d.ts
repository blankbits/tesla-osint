export type BucketGranularity = 'hour' | 'day' | 'week';
export type BucketDataStatus = 'complete' | 'partial' | 'missing' | 'in_progress';

export const SLOT_SEC: number;
export const MIN_FRAMES_PER_SLOT: number;

export interface GapAnnotationInput {
  startSec: number;
  endSec: number;
  category?: string | null;
  reason?: string | null;
}

export interface CoverageGap {
  startSec: number;
  endSec: number;
  startIso: string;
  endIso: string;
  durationMin: number;
  label: string;
  category: string | null;
  reason: string | null;
}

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
  expectedSlots: number;
  observedSlots: number;
  coveragePct: number;
  missingMinutes: number;
  dataStatus: BucketDataStatus;
  ratePerObservedHour: number | null;
  gapReason: string | null;
}

export function normalizeGranularity(value: string | null | undefined): BucketGranularity;
export function buildAustinBuckets(
  minSec: number | null,
  maxSec: number | null,
  granularity: BucketGranularity
): AustinBucket[];
export function formatAustinGapLabel(startSec: number, endSec: number): string;
export function annotateBucketsAndGaps(
  buckets: AustinBucket[],
  slotCounts: Map<number, number>,
  minSec: number | null,
  nowSec: number,
  granularity: BucketGranularity,
  annotations?: GapAnnotationInput[]
): { gaps: CoverageGap[]; totalMissingMinutes: number };
export function findBucketIndex(
  buckets: ReadonlyArray<{ startSec: number; endSec: number }>,
  epochSec: number
): number;
