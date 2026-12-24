import { describe, expect, it } from 'vitest';
import jpeg from 'jpeg-js';
import {
  blurContextJpeg,
  blurCropJpeg,
  extractPlateRedactionInfo,
  isPublicCybercabCandidate,
} from '../../lib/privacy.js';

function makeCheckerboardJpeg(width: number, height: number, cellSize = 2): Buffer {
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

describe('extractPlateRedactionInfo', () => {
  it('parses checked, unchecked, empty, and rejects oversized boxes', () => {
    expect(extractPlateRedactionInfo(null)).toEqual({ checked: false, boxes: [] });
    expect(extractPlateRedactionInfo({ plate_boxes_checked: true, plate_boxes: [] })).toEqual({
      checked: true,
      boxes: [],
    });
    expect(
      extractPlateRedactionInfo({
        plate_boxes_checked: true,
        plate_boxes: [
          [700, 580, 770, 680],
          [0, 0, 900, 900],
        ],
      })
    ).toEqual({
      checked: true,
      boxes: [[700, 580, 770, 680]],
    });
  });
});

describe('blurCropJpeg', () => {
  it('blurs only the localized plate_boxes region while leaving opposite corners sharp', () => {
    const src = makeCheckerboardJpeg(200, 160, 2);
    const out = blurCropJpeg(src, {
      plateBoxes: [[700, 580, 770, 680]],
      plateChecked: true,
    });
    const decoded = jpeg.decode(out, { useTArray: true, formatAsRGBA: true });

    const roofVar = regionVariance(decoded, 0.25, 0.1, 0.75, 0.3);
    const oppositeLowerVar = regionVariance(decoded, 0.1, 0.65, 0.35, 0.85);
    const plateVar = regionVariance(decoded, 0.59, 0.71, 0.67, 0.76);

    expect(roofVar).toBeGreaterThan(2000);
    expect(oppositeLowerVar).toBeGreaterThan(2000);
    expect(plateVar).toBeLessThan(roofVar * 0.15);
  });

  it('leaves confirmed no-plate side profiles unblurred', () => {
    const src = makeCheckerboardJpeg(200, 120, 2);
    const out = blurCropJpeg(src, { plateBoxes: [], plateChecked: true });
    expect(Buffer.compare(out, src)).toBe(0);
  });

  it('falls back to tightened bumper blur when plate_boxes are unchecked', () => {
    const src = makeCheckerboardJpeg(160, 120, 2);
    const out = blurCropJpeg(src, { plateBoxes: null, plateChecked: false });
    const decoded = jpeg.decode(out, { useTArray: true, formatAsRGBA: true });

    const roofVar = regionVariance(decoded, 0.25, 0.1, 0.75, 0.3);
    const plateVar = regionVariance(decoded, 0.3, 0.7, 0.7, 0.9);

    expect(roofVar).toBeGreaterThan(2000);
    expect(plateVar).toBeLessThan(roofVar * 0.15);
  });
});

describe('blurContextJpeg', () => {
  it('blurs background and exact mapped plate box while keeping target body sharp', () => {
    const src = makeCheckerboardJpeg(320, 240, 2);
    // Vehicle bbox in full frame px: [128, 96, 192, 156] -> bw=64, bh=60
    // Padded crop (pad=0.25): cx1=112, cy1=81, cx2=208, cy2=171 -> cw=96, ch=90
    // Plate box inside crop [600, 400, 720, 600] -> frame px x=[150.4..169.6] (47..53%), y=[135..145.8] (56.25..60.75%)
    const target = { x: 40, y: 40, w: 20, h: 25 };
    const out = blurContextJpeg(src, target, [], {
      plateBoxes: [[600, 400, 720, 600]],
      plateChecked: true,
      targetBboxPx: [128, 96, 192, 156],
      frameWidth: 320,
      frameHeight: 240,
    });
    const decoded = jpeg.decode(out, { useTArray: true, formatAsRGBA: true });

    const bgVar = regionVariance(decoded, 0.05, 0.05, 0.2, 0.2);
    const targetUpperVar = regionVariance(decoded, 0.43, 0.42, 0.57, 0.5);
    const targetPlateVar = regionVariance(decoded, 0.48, 0.57, 0.52, 0.6);

    expect(targetUpperVar).toBeGreaterThan(2000);
    expect(bgVar).toBeLessThan(targetUpperVar * 0.2);
    expect(targetPlateVar).toBeLessThan(targetUpperVar * 0.2);
  });
});
