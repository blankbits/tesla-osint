import type { TimeZoneKey } from '../types/osint';

export const TIMEZONE_OPTIONS: { key: TimeZoneKey; label: string; iana: string }[] = [
  { key: 'CT', label: 'Central Time (Austin)', iana: 'America/Chicago' },
  { key: 'ET', label: 'Eastern Time', iana: 'America/New_York' },
  { key: 'PT', label: 'Pacific Time', iana: 'America/Los_Angeles' },
  { key: 'UTC', label: 'UTC', iana: 'UTC' },
];

export function getIanaTimezone(tz: TimeZoneKey): string {
  return TIMEZONE_OPTIONS.find((t) => t.key === tz)?.iana || 'America/Chicago';
}

export function formatTimestamp(iso: string | null, tz: TimeZoneKey): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const iana = getIanaTimezone(tz);
  const datePart = new Intl.DateTimeFormat('en-US', {
    timeZone: iana,
    month: 'short',
    day: '2-digit',
  }).format(date);
  const timePart = new Intl.DateTimeFormat('en-GB', {
    timeZone: iana,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
  return `${datePart} ${timePart}`;
}

export function formatShortTime(iso: string, tz: TimeZoneKey): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: getIanaTimezone(tz),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function formatClock(date: Date, tz: TimeZoneKey): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: getIanaTimezone(tz),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

export function formatRelative(iso: string | null, referenceMs = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const diffSec = Math.max(0, Math.round((referenceMs - t) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = diffMin / 60;
  if (diffHr < 24) return `${diffHr.toFixed(diffHr < 4 ? 1 : 0)}h ago`;
  const days = Math.floor(diffHr / 24);
  return `${days}d ago`;
}

export function formatPct(val: number | null | undefined, digits = 1): string {
  if (val == null || !Number.isFinite(val)) return '—';
  return `${(val * 100).toFixed(digits)}%`;
}

export function formatScore(val: number | null | undefined, digits = 2): string {
  if (val == null || !Number.isFinite(val)) return '—';
  return val.toFixed(digits);
}

export function formatNumber(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(val)) return '—';
  return new Intl.NumberFormat('en-US').format(val);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function verdictMeta(verdict: string | null | undefined): {
  label: string;
  shortLabel: string;
  tone: 'green' | 'amber' | 'red' | 'cyan' | 'muted';
} {
  switch (verdict) {
    case 'confirmed_cybercab':
      return { label: 'Confirmed Cybercab', shortLabel: 'CONFIRMED', tone: 'green' };
    case 'possible_needs_review':
      return { label: 'Needs Review', shortLabel: 'REVIEW', tone: 'amber' };
    case 'not_cybercab':
      return { label: 'Not Cybercab', shortLabel: 'REJECTED', tone: 'red' };
    case 'unidentifiable':
      return { label: 'Unidentifiable', shortLabel: 'UNIDENT', tone: 'cyan' };
    case 'missing_asset':
      return { label: 'Missing Asset', shortLabel: 'MISSING', tone: 'muted' };
    default:
      return { label: 'Unverified', shortLabel: 'UNVERIFIED', tone: 'muted' };
  }
}

export function humanLabelMeta(label: string | null | undefined): {
  shortLabel: string;
  tone: 'green' | 'amber' | 'red' | 'cyan' | 'muted';
} {
  switch (label) {
    case 'tesla_cybercab':
      return { shortLabel: 'H: CYBERCAB', tone: 'green' };
    case 'hard_negative':
      return { shortLabel: 'H: NEGATIVE', tone: 'red' };
    case 'waymo':
      return { shortLabel: 'H: WAYMO', tone: 'cyan' };
    case 'unidentifiable':
      return { shortLabel: 'H: UNIDENT', tone: 'amber' };
    default:
      return { shortLabel: label ? `H: ${label.toUpperCase()}` : 'UNLABELED', tone: 'muted' };
  }
}

export function abbreviateModel(fullName: string | null | undefined): string {
  if (!fullName) return '—';
  const low = fullName.toLowerCase();
  if (low.includes('gemini-3.5-flash-lite')) return 'Gemini 3.5 Lite';
  if (low.includes('gemini-3.8-flash')) return 'Gemini 3.8 Flash';
  if (low.includes('claude-haiku-4-5')) return 'Claude Haiku 4.5';
  if (low.includes('claude-sonnet-4-5')) return 'Claude Sonnet 4.5';
  if (low.includes('yolo11n')) return 'YOLO11n';
  if (low.includes('yolo11')) return fullName.replace(/\.pt$/i, '').toUpperCase();
  if (low.includes('dinov2')) return 'DINOv2';
  if (low.includes('siglip2')) return 'SigLIP2';
  if (low.includes('hsv-lab')) return 'HSV/Lab Color';
  return fullName.replace(/\.(pt|joblib)$/i, '').slice(0, 18);
}

export function compactModelLabel(fullName: string | null | undefined): string {
  if (!fullName) return '—';
  const low = fullName.toLowerCase();
  if (low.includes('gemini-3.5-flash-lite')) return 'Gemini 3.5';
  if (low.includes('gemini-3.8-flash')) return 'Gemini 3.8';
  if (low.includes('claude-haiku-4-5')) return 'Haiku 4.5';
  if (low.includes('claude-sonnet-4-5')) return 'Sonnet 4.5';
  if (low.includes('hsv-lab')) return 'Color';
  return abbreviateModel(fullName);
}
