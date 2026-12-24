import { describe, expect, it } from 'vitest';
import jpeg from 'jpeg-js';
import {
  blurContextJpeg,
  blurCropJpeg,
  isPublicCybercabCandidate,
} from '../../lib/privacy.js';

function makeCheckerboardJpeg(width: number, height: number, cellSize = 4): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dark = ((Math.floor(x / cellSize) + Math.floor(y / cellSize)) % 2) === 0;
      const v = dark ? 20 : 235;
      const p = (y * width + x) * 4;
      data[p] = v;
      data[p + 1] = v;
      data[p + 2] = v;
      data[p + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({ data, width, height }, 95).data);
}

function regionVariance(
  decoded: { width: number; height: number; data: Uint8Array },
  x1Pct: number,
  y1Pct: number,
  x2Pct: number,
  y2Pct: number
): number {
  const x1 = Math.floor(decoded.width * x1Pct);
  const y1 = Math.floor(decoded.height * y1Pct);
  const x2 = Math.floor(decoded.width * x2Pct);
  const y2 = Math.floor(decoded.height * y2Pct);
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = y1; y < y2; y += 1) {
    for (let x = x1; x < x2; x += 1) {
      const p = (y * decoded.width + x) * 4;
      const lum = 0.299 * decoded.data[p] + 0.587 * decoded.data[p + 1] + 0.114 * decoded.data[p + 2];
      sum += lum;
      sumSq += lum * lum;
      n += 1;
    }
  }
  const mean = sum / Math.max(1, n);
  return Math.max(0, sumSq / Math.max(1, n) - mean * mean);
}

describe('isPublicCybercabCandidate', () => {
  it('allows only confirmed_cybercab or human tesla_cybercab', () => {
    expect(isPublicCybercabCandidate({ vlmVerdict: 'confirmed_cybercab' })).toBe(true);
    expect(isPublicCybercabCandidate({ vlm_verdict: 'confirmed_cybercab' })).toBe(true);
    expect(isPublicCybercabCandidate({ vlmVerdict: 'possible_needs_review', humanLabel: 'tesla_cybercab' })).toBe(true);
    expect(isPublicCybercabCandidate({ vlmVerdict: 'not_cybercab', human_label: 'tesla_cybercab' })).toBe(true);

    expect(isPublicCybercabCandidate({ vlmVerdict: 'possible_needs_review' })).toBe(false);
    expect(isPublicCybercabCandidate({ vlmVerdict: 'not_cybercab' })).toBe(false);
    expect(isPublicCybercabCandidate({ vlmVerdict: 'unidentifiable' })).toBe(false);
    expect(isPublicCybercabCandidate({ vlmVerdict: null, humanLabel: 'hard_negative' })).toBe(false);
    expect(isPublicCybercabCandidate(null)).toBe(false);
    expect(isPublicCybercabCandidate(undefined)).toBe(false);
  });
});

describe('blurCropJpeg', () => {
  it('blurs the lower plate zone while keeping upper roof contrast sharp', () => {
    const src = makeCheckerboardJpeg(160, 120, 2);
    const out = blurCropJpeg(src);
    const decoded = jpeg.decode(out, { useTArray: true, formatAsRGBA: true });

    expect(decoded.width).toBe(160);
    expect(decoded.height).toBe(120);

    const roofVar = regionVariance(decoded, 0.25, 0.1, 0.75, 0.3);
    const plateVar = regionVariance(decoded, 0.3, 0.55, 0.7, 0.82);

    expect(roofVar).toBeGreaterThan(2000);
    expect(plateVar).toBeLessThan(roofVar * 0.15);
  });
});

describe('blurContextJpeg', () => {
  it('blurs background and target plate zone while keeping target upper body sharp', () => {
    const src = makeCheckerboardJpeg(320, 240, 2);
    // Target Cybercab occupies [40%, 40%] size [20%, 25%] -> x: 128..192, y: 96..156
    const target = { x: 40, y: 40, w: 20, h: 25 };
    const out = blurContextJpeg(src, target, []);
    const decoded = jpeg.decode(out, { useTArray: true, formatAsRGBA: true });

    expect(decoded.width).toBe(320);
    expect(decoded.height).toBe(240);

    const bgVar = regionVariance(decoded, 0.05, 0.05, 0.2, 0.2);
    const targetUpperVar = regionVariance(decoded, 0.43, 0.42, 0.57, 0.5);
    const targetPlateVar = regionVariance(decoded, 0.45, 0.55, 0.55, 0.62);

    expect(targetUpperVar).toBeGreaterThan(2000);
    expect(bgVar).toBeLessThan(targetUpperVar * 0.2);
    expect(targetPlateVar).toBeLessThan(targetUpperVar * 0.2);
  });
});
