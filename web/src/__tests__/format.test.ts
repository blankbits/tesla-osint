import { describe, expect, it } from 'vitest';
import {
  abbreviateModel,
  compactModelLabel,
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

  it('formats readable and compact model names', () => {
    expect(abbreviateModel('gemini-3.5-flash-lite')).toBe('Gemini 3.5 Lite');
    expect(abbreviateModel('gemini-3.8-flash')).toBe('Gemini 3.8 Flash');
    expect(abbreviateModel('claude-haiku-4-5')).toBe('Claude Haiku 4.5');
    expect(abbreviateModel('claude-sonnet-4-5')).toBe('Claude Sonnet 4.5');
    expect(abbreviateModel('yolo11n.pt')).toBe('YOLO11n');
    expect(abbreviateModel('stage2_dinov2_v1.joblib')).toBe('DINOv2');
    expect(abbreviateModel('hsv-lab-gold-v1')).toBe('HSV/Lab Color');
    expect(abbreviateModel(null)).toBe('—');

    expect(compactModelLabel('gemini-3.5-flash-lite')).toBe('Gemini 3.5');
    expect(compactModelLabel('gemini-3.8-flash')).toBe('Gemini 3.8');
    expect(compactModelLabel('claude-haiku-4-5')).toBe('Haiku 4.5');
    expect(compactModelLabel('claude-sonnet-4-5')).toBe('Sonnet 4.5');
    expect(compactModelLabel('hsv-lab-gold-v1')).toBe('Color');
    expect(compactModelLabel('yolo11n.pt')).toBe('YOLO11n');
  });
});
