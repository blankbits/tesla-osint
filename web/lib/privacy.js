import jpeg from 'jpeg-js';

const MAX_CACHE_ENTRIES = 150;
const MAX_CACHE_BYTES = 40 * 1024 * 1024; // 40 MB budget for Cloud Run memory safety

/** @type {Map<string, Buffer>} */
const blurCache = new Map();
let blurCacheBytes = 0;

/**
 * Determine whether a candidate is cleared for public media delivery.
 * Only VLM-confirmed Cybercabs or human-verified Cybercab positives may be served publicly.
 * @param {any} cand
 * @returns {boolean}
 */
export function isPublicCybercabCandidate(cand) {
  if (!cand || typeof cand !== 'object') return false;
  return (
    cand.vlmVerdict === 'confirmed_cybercab' ||
    cand.vlm_verdict === 'confirmed_cybercab' ||
    cand.humanLabel === 'tesla_cybercab' ||
    cand.human_label === 'tesla_cybercab'
  );
}

function clampInt(val, min, max) {
  if (val < min) return min;
  if (val > max) return max;
  return val | 0;
}

/**
 * Fast O(1)-per-pixel separable horizontal + vertical box blur over an RGBA region.
 * Mutates `rgba` in place inside [x1, x2) x [y1, y2).
 * @param {Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @param {number} rawX1
 * @param {number} rawY1
 * @param {number} rawX2
 * @param {number} rawY2
 * @param {number} radius
 * @param {number} [passes]
 */
export function boxBlurRegion(rgba, width, height, rawX1, rawY1, rawX2, rawY2, radius, passes = 3) {
  const x1 = clampInt(Math.floor(rawX1), 0, width);
  const y1 = clampInt(Math.floor(rawY1), 0, height);
  const x2 = clampInt(Math.ceil(rawX2), 0, width);
  const y2 = clampInt(Math.ceil(rawY2), 0, height);
  const rw = x2 - x1;
  const rh = y2 - y1;
  if (rw < 2 || rh < 2 || radius < 1) return;

  const r = Math.min(radius | 0, Math.max(1, Math.min(rw, rh) - 1));
  const rowTmp = new Float32Array(rw * 3);
  const colTmp = new Float32Array(rh * 3);

  for (let pass = 0; pass < passes; pass += 1) {
    // Horizontal pass inside region
    for (let y = y1; y < y2; y += 1) {
      const rowOff = y * width * 4;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let count = 0;

      // Seed window [x1, min(x2 - 1, x1 + r)]
      const seedEnd = Math.min(x2 - 1, x1 + r);
      for (let sx = x1; sx <= seedEnd; sx += 1) {
        const p = rowOff + sx * 4;
        sumR += rgba[p];
        sumG += rgba[p + 1];
        sumB += rgba[p + 2];
        count += 1;
      }

      for (let lx = 0; lx < rw; lx += 1) {
        const idx = lx * 3;
        rowTmp[idx] = sumR / count;
        rowTmp[idx + 1] = sumG / count;
        rowTmp[idx + 2] = sumB / count;

        const outX = x1 + lx - r;
        if (outX >= x1) {
          const pOut = rowOff + outX * 4;
          sumR -= rgba[pOut];
          sumG -= rgba[pOut + 1];
          sumB -= rgba[pOut + 2];
          count -= 1;
        }
        const inX = x1 + lx + r + 1;
        if (inX < x2) {
          const pIn = rowOff + inX * 4;
          sumR += rgba[pIn];
          sumG += rgba[pIn + 1];
          sumB += rgba[pIn + 2];
          count += 1;
        }
      }

      for (let lx = 0; lx < rw; lx += 1) {
        const p = rowOff + (x1 + lx) * 4;
        const idx = lx * 3;
        rgba[p] = rowTmp[idx];
        rgba[p + 1] = rowTmp[idx + 1];
        rgba[p + 2] = rowTmp[idx + 2];
      }
    }

    // Vertical pass inside region
    for (let x = x1; x < x2; x += 1) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let count = 0;

      const seedEnd = Math.min(y2 - 1, y1 + r);
      for (let sy = y1; sy <= seedEnd; sy += 1) {
        const p = (sy * width + x) * 4;
        sumR += rgba[p];
        sumG += rgba[p + 1];
        sumB += rgba[p + 2];
        count += 1;
      }

      for (let ly = 0; ly < rh; ly += 1) {
        const idx = ly * 3;
        colTmp[idx] = sumR / count;
        colTmp[idx + 1] = sumG / count;
        colTmp[idx + 2] = sumB / count;

        const outY = y1 + ly - r;
        if (outY >= y1) {
          const pOut = (outY * width + x) * 4;
          sumR -= rgba[pOut];
          sumG -= rgba[pOut + 1];
          sumB -= rgba[pOut + 2];
          count -= 1;
        }
        const inY = y1 + ly + r + 1;
        if (inY < y2) {
          const pIn = (inY * width + x) * 4;
          sumR += rgba[pIn];
          sumG += rgba[pIn + 1];
          sumB += rgba[pIn + 2];
          count += 1;
        }
      }

      for (let ly = 0; ly < rh; ly += 1) {
        const p = ((y1 + ly) * width + x) * 4;
        const idx = ly * 3;
        rgba[p] = colTmp[idx];
        rgba[p + 1] = colTmp[idx + 1];
        rgba[p + 2] = colTmp[idx + 2];
      }
    }
  }
}

/**
 * Copy a sharp rectangular region from `src` RGBA array into `dst` RGBA array.
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @param {number} width
 * @param {number} height
 * @param {number} rawX1
 * @param {number} rawY1
 * @param {number} rawX2
 * @param {number} rawY2
 */
function copyRegion(src, dst, width, height, rawX1, rawY1, rawX2, rawY2) {
  const x1 = clampInt(Math.floor(rawX1), 0, width);
  const y1 = clampInt(Math.floor(rawY1), 0, height);
  const x2 = clampInt(Math.ceil(rawX2), 0, width);
  const y2 = clampInt(Math.ceil(rawY2), 0, height);
  if (x2 <= x1 || y2 <= y1) return;
  const byteStartOff = x1 * 4;
  const byteEndOff = x2 * 4;
  for (let y = y1; y < y2; y += 1) {
    const rowOff = y * width * 4;
    dst.set(src.subarray(rowOff + byteStartOff, rowOff + byteEndOff), rowOff + byteStartOff);
  }
}

/**
 * Blur the lower bumper / license-plate zone of a padded Cybercab crop JPEG.
 * `compute_padded_crop_box` uses pad_ratio=0.25, placing the vehicle roughly at 0.17..0.83.
 * @param {Buffer} jpegBuffer
 * @param {{ quality?: number }} [opts]
 * @returns {Buffer}
 */
export function blurCropJpeg(jpegBuffer, { quality = 88 } = {}) {
  const decoded = jpeg.decode(jpegBuffer, { useTArray: true, formatAsRGBA: true });
  const { width, height, data } = decoded;
  const radius = Math.max(4, Math.round(Math.min(width, height) / 18));
  boxBlurRegion(
    data,
    width,
    height,
    width * 0.12,
    height * 0.54,
    width * 0.88,
    height * 0.92,
    radius,
    3
  );
  const encoded = jpeg.encode({ data, width, height }, quality);
  return Buffer.from(encoded.data);
}

/**
 * Anonymize a full-frame Set-of-Mark context JPEG:
 * 1. Blur the entire frame so distant bystander vehicles/pedestrians/plates are anonymized.
 * 2. Restore a sharp spotlight around the confirmed Cybercab (+ its SoM label).
 * 3. Blur the confirmed Cybercab's bumper/plate zone.
 * 4. Blur any other detected vehicle bounding boxes that may overlap the spotlight.
 *
 * `normBbox` coordinates use 0..100 percentages ({ x, y, w, h }) as emitted by store.js.
 * @param {Buffer} jpegBuffer
 * @param {{ x: number; y: number; w: number; h: number } | null | undefined} targetNormBboxPct
 * @param {Array<{ x: number; y: number; w: number; h: number }>} [otherNormBboxesPct]
 * @param {{ quality?: number }} [opts]
 * @returns {Buffer}
 */
export function blurContextJpeg(
  jpegBuffer,
  targetNormBboxPct,
  otherNormBboxesPct = [],
  { quality = 86 } = {}
) {
  const decoded = jpeg.decode(jpegBuffer, { useTArray: true, formatAsRGBA: true });
  const { width, height, data } = decoded;
  const origData = new Uint8Array(data);

  // 1. Blur entire frame to anonymize all distant bystanders and un-detected vehicles
  const fullRadius = Math.max(6, Math.round(width / 140));
  boxBlurRegion(data, width, height, 0, 0, width, height, fullRadius, 3);

  // 2. Restore sharp spotlight around confirmed Cybercab + SoM magenta label
  if (
    targetNormBboxPct &&
    Number.isFinite(targetNormBboxPct.x) &&
    Number.isFinite(targetNormBboxPct.y) &&
    Number.isFinite(targetNormBboxPct.w) &&
    Number.isFinite(targetNormBboxPct.h) &&
    targetNormBboxPct.w > 0 &&
    targetNormBboxPct.h > 0
  ) {
    const bx = (targetNormBboxPct.x / 100) * width;
    const by = (targetNormBboxPct.y / 100) * height;
    const bw = (targetNormBboxPct.w / 100) * width;
    const bh = (targetNormBboxPct.h / 100) * height;

    const spotX1 = bx - 0.25 * bw;
    const spotX2 = bx + 1.25 * bw;
    const spotY1 = Math.min(by - 0.25 * bh, by - 20);
    const spotY2 = by + 1.25 * bh;

    copyRegion(origData, data, width, height, spotX1, spotY1, spotX2, spotY2);

    // 3. Blur Cybercab bumper / license-plate zone across full width for angled views
    const plateRadius = Math.max(4, Math.round(Math.min(bw, bh) / 14));
    boxBlurRegion(
      data,
      width,
      height,
      bx + 0.02 * bw,
      by + 0.54 * bh,
      bx + 0.98 * bw,
      by + 0.96 * bh,
      plateRadius,
      3
    );
  }

  // 4. Re-blur any other detected vehicles that might overlap the spotlight
  if (Array.isArray(otherNormBboxesPct)) {
    for (const box of otherNormBboxesPct) {
      if (
        !box ||
        !Number.isFinite(box.x) ||
        !Number.isFinite(box.y) ||
        !Number.isFinite(box.w) ||
        !Number.isFinite(box.h) ||
        box.w <= 0 ||
        box.h <= 0
      ) {
        continue;
      }
      const ox = (box.x / 100) * width;
      const oy = (box.y / 100) * height;
      const ow = (box.w / 100) * width;
      const oh = (box.h / 100) * height;
      const otherRadius = Math.max(5, Math.round(Math.min(ow, oh) / 12));
      boxBlurRegion(data, width, height, ox, oy, ox + ow, oy + oh, otherRadius, 3);
    }
  }

  const encoded = jpeg.encode({ data, width, height }, quality);
  return Buffer.from(encoded.data);
}

/**
 * Retrieve a cached blurred JPEG Buffer or produce and store it in a byte-bounded LRU cache.
 * @param {string} cacheKey
 * @param {() => Promise<Buffer | null>} producerFn
 * @returns {Promise<Buffer | null>}
 */
export async function getOrBlurCached(cacheKey, producerFn) {
  const existing = blurCache.get(cacheKey);
  if (existing) {
    // Refresh recency in Map iteration order
    blurCache.delete(cacheKey);
    blurCache.set(cacheKey, existing);
    return existing;
  }

  const produced = await producerFn();
  if (!produced || produced.length === 0) {
    return null;
  }

  // Skip caching anomalously large individual items
  if (produced.length > MAX_CACHE_BYTES) {
    return produced;
  }

  while (
    blurCache.size >= MAX_CACHE_ENTRIES ||
    blurCacheBytes + produced.length > MAX_CACHE_BYTES
  ) {
    const oldestKey = blurCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestBuf = blurCache.get(oldestKey);
    blurCache.delete(oldestKey);
    if (oldestBuf) blurCacheBytes -= oldestBuf.length;
  }

  blurCache.set(cacheKey, produced);
  blurCacheBytes += produced.length;
  return produced;
}
