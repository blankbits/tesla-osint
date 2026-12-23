import { describe, expect, it } from 'vitest';
import {
  abbreviateModel,
  formatBytes,
  formatPct,
  formatScore,
  humanLabelMeta,
  verdictMeta,
} from '../utils/format';

describe('format helpers', () => {
  it('formats percentages, scores, and bytes safely', () => {
    expect(formatPct(0.9234, 1)).toBe('92.3%');
    expect(formatPct(null)).toBe('—');
    expect(formatScore(0.946, 2)).toBe('0.95');
    expect(formatScore(undefined)).toBe('—');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
  });

  it('maps real verdicts and human labels', () => {
    expect(verdictMeta('confirmed_cybercab').tone).toBe('green');
    expect(verdictMeta('possible_needs_review').tone).toBe('amber');
    expect(verdictMeta('not_cybercab').tone).toBe('red');
    expect(verdictMeta(null).shortLabel).toBe('UNVERIFIED');
    expect(humanLabelMeta('tesla_cybercab').shortLabel).toBe('H: CYBERCAB');
    expect(humanLabelMeta('hard_negative').tone).toBe('red');
  });

  it('abbreviates model names concisely', () => {
    expect(abbreviateModel('gemini-3.5-flash-lite')).toBe('G3.5-FL');
    expect(abbreviateModel('gemini-3.8-flash')).toBe('G3.8-F');
    expect(abbreviateModel('yolo11n.pt')).toBe('YOLO11n');
    expect(abbreviateModel('stage2_dinov2_v1.joblib')).toBe('DINOv2');
    expect(abbreviateModel('hsv-lab-gold-v1')).toBe('HSV/Lab');
    expect(abbreviateModel(null)).toBe('—');
  });
});
