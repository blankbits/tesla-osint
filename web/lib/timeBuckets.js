const AUSTIN_TZ = 'America/Chicago';
const MAX_HOURLY_BUCKETS = 720; // 30 days
export const SLOT_SEC = 300; // 5-minute polling slot
export const MIN_FRAMES_PER_SLOT = 50;

const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: AUSTIN_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const monthDayFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: AUSTIN_TZ,
  month: 'short',
  day: 'numeric',
});

/**
 * @param {string | null | undefined} value
 * @returns {'hour' | 'day' | 'week'}
 */
export function normalizeGranularity(value) {
  const low = String(value || '').toLowerCase();
  if (low === 'day' || low === '1d' || low === 'd') return 'day';
  if (low === 'week' || low === '1w' || low === 'w') return 'week';
  return 'hour';
}

/**
 * @param {number} epochSec
 * @returns {{ year: number; month: number; day: number; hour: number; minute: number; second: number }}
 */
function getAustinParts(epochSec) {
  const parts = partsFormatter.formatToParts(new Date(epochSec * 1000));
  /** @type {Record<string, number>} */
  const out = {};
  for (const p of parts) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
}

/**
 * Convert an Austin local calendar midnight (YYYY-MM-DD 00:00:00 America/Chicago) to UTC epoch seconds.
 * @param {number} year
 * @param {number} month 1..12
 * @param {number} day 1..31
 * @returns {number}
 */
function austinMidnightToUtcSec(year, month, day) {
  const targetAsUtc = Math.floor(Date.UTC(year, month - 1, day, 0, 0, 0) / 1000);
  // First estimate using offset at targetAsUtc
  const p1 = getAustinParts(targetAsUtc);
  const localAsUtc1 = Math.floor(
    Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second) / 1000
  );
  let utcSec = targetAsUtc - (localAsUtc1 - targetAsUtc);
  // Refine once to handle DST transition boundaries
  const p2 = getAustinParts(utcSec);
  const localAsUtc2 = Math.floor(
    Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second) / 1000
  );
  utcSec += targetAsUtc - localAsUtc2;
  return utcSec;
}

/**
 * Shift a calendar date (YYYY-MM-DD) by deltaDays.
 * @param {number} year
 * @param {number} month 1..12
 * @param {number} day 1..31
 * @param {number} deltaDays
 * @returns {{ year: number; month: number; day: number }}
 */
function shiftCalendarDate(year, month, day, deltaDays) {
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

/**
 * Day of week where Monday = 0 .. Sunday = 6 for a calendar date.
 * @param {number} year
 * @param {number} month 1..12
 * @param {number} day 1..31
 * @returns {number}
 */
function mondayIndex(year, month, day) {
  const dow = new Date(Date.UTC(year, month - 1, day, 12, 0, 0)).getUTCDay();
  return (dow + 6) % 7;
}

/**
 * @param {number} n
 * @returns {string}
 */
function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Build continuous, zero-filled Austin CT time buckets spanning [minSec, maxSec].
 * @param {number | null} minSec
 * @param {number | null} maxSec
 * @param {'hour' | 'day' | 'week'} granularity
 */
export function buildAustinBuckets(minSec, maxSec, granularity) {
  if (minSec == null || maxSec == null || !Number.isFinite(minSec) || !Number.isFinite(maxSec)) {
    return [];
  }
  const lo = Math.min(minSec, maxSec);
  const hi = Math.max(minSec, maxSec);
  const gran = normalizeGranularity(granularity);
  const buckets = [];

  if (gran === 'hour') {
    const endStart = Math.floor(hi / 3600) * 3600;
    let start = Math.floor(lo / 3600) * 3600;
    const minAllowed = endStart - (MAX_HOURLY_BUCKETS - 1) * 3600;
    if (start < minAllowed) start = minAllowed;

    for (let t = start; t <= endStart; t += 3600) {
      const next = t + 3600;
      const p = getAustinParts(t);
      const pNext = getAustinParts(next);
      const md = monthDayFormatter.format(new Date(t * 1000));
      const hh = pad2(p.hour);
      const hhNext = pad2(pNext.hour);
      const isFirst = t === start;
      const isMidnight = p.hour === 0;
      buckets.push({
        startSec: t,
        endSec: next,
        startIso: new Date(t * 1000).toISOString(),
        endIso: new Date(next * 1000).toISOString(),
        label: `${md} ${hh}:00`,
        axisLabel: isFirst || isMidnight ? md : `${hh}:00`,
        shortRangeLabel: `${md} ${hh}:00–${hhNext}:00 CT`,
        truePositives: 0,
        reviewCount: 0,
        frames: 0,
        expectedSlots: 0,
        observedSlots: 0,
        coveragePct: 1,
        missingMinutes: 0,
        dataStatus: 'complete',
        ratePerObservedHour: null,
        gapReason: null,
      });
    }
    return buckets;
  }

  if (gran === 'day') {
    const startP = getAustinParts(lo);
    const endP = getAustinParts(hi);
    let cur = { year: startP.year, month: startP.month, day: startP.day };
    const endKey = `${endP.year}-${pad2(endP.month)}-${pad2(endP.day)}`;

    for (let guard = 0; guard < 400; guard += 1) {
      const next = shiftCalendarDate(cur.year, cur.month, cur.day, 1);
      const startSec = austinMidnightToUtcSec(cur.year, cur.month, cur.day);
      const endSec = austinMidnightToUtcSec(next.year, next.month, next.day);
      const md = monthDayFormatter.format(new Date(startSec * 1000));
      buckets.push({
        startSec,
        endSec,
        startIso: new Date(startSec * 1000).toISOString(),
        endIso: new Date(endSec * 1000).toISOString(),
        label: md,
        axisLabel: md,
        shortRangeLabel: `${md} CT`,
        truePositives: 0,
        reviewCount: 0,
        frames: 0,
        expectedSlots: 0,
        observedSlots: 0,
        coveragePct: 1,
        missingMinutes: 0,
        dataStatus: 'complete',
        ratePerObservedHour: null,
        gapReason: null,
      });
      const curKey = `${cur.year}-${pad2(cur.month)}-${pad2(cur.day)}`;
      if (curKey >= endKey) break;
      cur = next;
    }
    return buckets;
  }

  // week (Monday 00:00 America/Chicago)
  const startP = getAustinParts(lo);
  const endP = getAustinParts(hi);
  const startOffset = mondayIndex(startP.year, startP.month, startP.day);
  const endOffset = mondayIndex(endP.year, endP.month, endP.day);
  let cur = shiftCalendarDate(startP.year, startP.month, startP.day, -startOffset);
  const endMonday = shiftCalendarDate(endP.year, endP.month, endP.day, -endOffset);
  const endKey = `${endMonday.year}-${pad2(endMonday.month)}-${pad2(endMonday.day)}`;

  for (let guard = 0; guard < 120; guard += 1) {
    const next = shiftCalendarDate(cur.year, cur.month, cur.day, 7);
    const startSec = austinMidnightToUtcSec(cur.year, cur.month, cur.day);
    const endSec = austinMidnightToUtcSec(next.year, next.month, next.day);
    const startMd = monthDayFormatter.format(new Date(startSec * 1000));
    const endInclusiveMd = monthDayFormatter.format(new Date((endSec - 3600) * 1000));
    buckets.push({
      startSec,
      endSec,
      startIso: new Date(startSec * 1000).toISOString(),
      endIso: new Date(endSec * 1000).toISOString(),
      label: `Wk ${startMd}`,
      axisLabel: `Wk ${startMd}`,
      shortRangeLabel: `${startMd} – ${endInclusiveMd} CT`,
      truePositives: 0,
      reviewCount: 0,
      frames: 0,
      expectedSlots: 0,
      observedSlots: 0,
      coveragePct: 1,
      missingMinutes: 0,
      dataStatus: 'complete',
      ratePerObservedHour: null,
      gapReason: null,
    });
    const curKey = `${cur.year}-${pad2(cur.month)}-${pad2(cur.day)}`;
    if (curKey >= endKey) break;
    cur = next;
  }
  return buckets;
}

/**
 * Format an outage window [startSec, endSec) in Austin CT.
 * @param {number} startSec
 * @param {number} endSec
 * @returns {string}
 */
export function formatAustinGapLabel(startSec, endSec) {
  const sParts = getAustinParts(startSec);
  const eParts = getAustinParts(endSec);
  const sMd = monthDayFormatter.format(new Date(startSec * 1000));
  const eMd = monthDayFormatter.format(new Date(endSec * 1000));
  const sHm = `${pad2(sParts.hour)}:${pad2(sParts.minute)}`;
  const eHm = `${pad2(eParts.hour)}:${pad2(eParts.minute)}`;
  if (sMd === eMd) {
    return `${sMd} ${sHm}–${eHm} CT`;
  }
  return `${sMd} ${sHm} – ${eMd} ${eHm} CT`;
}

/**
 * Populate per-bucket 5-minute slot coverage stats and contiguous outage gaps.
 * @param {Array<any>} buckets
 * @param {Map<number, number>} slotCounts
 * @param {number | null} minSec
 * @param {number} nowSec
 * @param {'hour' | 'day' | 'week'} granularity
 * @param {Array<{ startSec: number; endSec: number; category?: string | null; reason?: string | null }>} [annotations]
 */
export function annotateBucketsAndGaps(
  buckets,
  slotCounts,
  minSec,
  nowSec,
  granularity,
  annotations = []
) {
  const latestClosedSlotEnd = Math.floor(nowSec / SLOT_SEC) * SLOT_SEC;
  const validAnnotations = Array.isArray(annotations)
    ? annotations.filter(
        (a) =>
          a &&
          Number.isFinite(Number(a.startSec)) &&
          Number.isFinite(Number(a.endSec)) &&
          Number(a.endSec) > Number(a.startSec)
      )
    : [];
  const partialMinThreshold = granularity === 'hour' ? 10 : 15;

  const matchReasons = (startSec, endSec) => {
    const matched = validAnnotations.filter(
      (a) => Number(a.startSec) < endSec && Number(a.endSec) > startSec
    );
    const seen = new Set();
    const reasons = [];
    for (const a of matched) {
      const r = typeof a.reason === 'string' ? a.reason.trim() : '';
      if (r && !seen.has(r)) {
        seen.add(r);
        reasons.push(r);
      }
    }
    const category = matched.length > 0 ? matched[0].category || null : null;
    return {
      category,
      reason: reasons.length > 0 ? reasons.join('; ') : null,
    };
  };

  for (const b of buckets) {
    const isCurrent = nowSec >= b.startSec && nowSec < b.endSec;
    const effectiveEnd = Math.min(b.endSec, latestClosedSlotEnd);
    let expectedSlots = 0;
    let observedSlots = 0;

    for (let s = b.startSec; s < effectiveEnd; s += SLOT_SEC) {
      expectedSlots += 1;
      if ((slotCounts.get(s) || 0) >= MIN_FRAMES_PER_SLOT) {
        observedSlots += 1;
      }
    }
    if (isCurrent && (slotCounts.get(latestClosedSlotEnd) || 0) >= MIN_FRAMES_PER_SLOT) {
      expectedSlots += 1;
      observedSlots += 1;
    }

    const missingSlots = Math.max(0, expectedSlots - observedSlots);
    const missingMinutes = missingSlots * 5;
    const coveragePct =
      expectedSlots > 0 ? Number((observedSlots / expectedSlots).toFixed(4)) : 1;

    let dataStatus = 'complete';
    if (expectedSlots === 0) {
      dataStatus = 'in_progress';
    } else if (observedSlots === 0) {
      dataStatus = isCurrent && expectedSlots < 3 ? 'in_progress' : 'missing';
    } else if (missingMinutes >= partialMinThreshold) {
      dataStatus = 'partial';
    } else if (isCurrent) {
      dataStatus = 'in_progress';
    }

    const ratePerObservedHour =
      observedSlots > 0 ? Number((b.truePositives / (observedSlots / 12)).toFixed(2)) : null;

    let gapReason = null;
    if (dataStatus === 'missing' || dataStatus === 'partial') {
      gapReason = matchReasons(b.startSec, b.endSec).reason;
    }

    b.expectedSlots = expectedSlots;
    b.observedSlots = observedSlots;
    b.coveragePct = coveragePct;
    b.missingMinutes = missingMinutes;
    b.dataStatus = dataStatus;
    b.ratePerObservedHour = ratePerObservedHour;
    b.gapReason = gapReason;
  }

  const gaps = [];
  if (minSec != null && Number.isFinite(minSec)) {
    const scanStart = Math.floor(minSec / SLOT_SEC) * SLOT_SEC;
    let runStart = null;
    const flushRun = (runEnd) => {
      if (runStart === null) return;
      const durationMin = Math.round((runEnd - runStart) / 60);
      if (durationMin >= 10) {
        const { category, reason } = matchReasons(runStart, runEnd);
        gaps.push({
          startSec: runStart,
          endSec: runEnd,
          startIso: new Date(runStart * 1000).toISOString(),
          endIso: new Date(runEnd * 1000).toISOString(),
          durationMin,
          label: formatAustinGapLabel(runStart, runEnd),
          category,
          reason,
        });
      }
      runStart = null;
    };

    for (let s = scanStart; s < latestClosedSlotEnd; s += SLOT_SEC) {
      const covered = (slotCounts.get(s) || 0) >= MIN_FRAMES_PER_SLOT;
      if (!covered) {
        if (runStart === null) runStart = s;
      } else {
        flushRun(s);
      }
    }
    flushRun(latestClosedSlotEnd);
  }

  const totalMissingMinutes = gaps.reduce((acc, g) => acc + g.durationMin, 0);
  return { gaps, totalMissingMinutes };
}

/**
 * Binary search returning the index of the bucket containing epochSec ([startSec, endSec)), or -1.
 * @param {Array<{ startSec: number; endSec: number }>} buckets
 * @param {number} epochSec
 * @returns {number}
 */
export function findBucketIndex(buckets, epochSec) {
  let lo = 0;
  let hi = buckets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const b = buckets[mid];
    if (epochSec < b.startSec) {
      hi = mid - 1;
    } else if (epochSec >= b.endSec) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}
