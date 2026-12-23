import { useEffect, useRef, useState } from 'react';
import type { SummaryPayload, TimeZoneKey } from '../types/osint';
import { formatClock, formatNumber, formatRelative, TIMEZONE_OPTIONS } from '../utils/format';

export type AppTab = 'chronological' | 'map' | 'pipeline';

interface TopBarProps {
  activeTab: AppTab;
  onTabChange: (tab: AppTab) => void;
  timezone: TimeZoneKey;
  onTimezoneChange: (tz: TimeZoneKey) => void;
  summary: SummaryPayload | null;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenHelp: () => void;
}

function formatCompact(n: number): string {
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return formatNumber(n);
}

export function TopBar({
  activeTab,
  onTabChange,
  timezone,
  onTimezoneChange,
  summary,
  refreshing,
  onRefresh,
  onOpenHelp,
}: TopBarProps) {
  const [now, setNow] = useState(() => new Date());
  const [tzOpen, setTzOpen] = useState(false);
  const tzRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!tzOpen) return;
    const onDown = (e: MouseEvent) => {
      if (tzRef.current && !tzRef.current.contains(e.target as Node)) setTzOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTzOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [tzOpen]);

  const hitCount = summary
    ? summary.confirmedStats.confirmedCount + summary.confirmedStats.reviewCount
    : null;
  const hitCamCount = summary ? summary.confirmedStats.distinctCamerasWithHits : null;
  const candCount = summary ? summary.candidates.total : null;
  const syncAge = summary?.sync.lastSyncAt
    ? `Last synced ${formatRelative(summary.sync.lastSyncAt, now.getTime())}`
    : 'Refresh data';

  return (
    <header className="top-bar">
      <div className="brand-group">
        <div className="brand-mark">
          <span>TESLA OSINT</span>
          <span className="brand-sep">/</span>
          <span className="brand-sub">AUSTIN DOT</span>
        </div>
      </div>

      <nav className="primary-tabs" aria-label="Primary navigation">
        <button
          type="button"
          className={`primary-tab${activeTab === 'chronological' ? ' active' : ''}`}
          aria-current={activeTab === 'chronological' ? 'page' : undefined}
          onClick={() => onTabChange('chronological')}
        >
          <svg className="tab-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M2.5 4h11M2.5 8h11M2.5 12h7"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
            />
          </svg>
          <span>Chronological</span>
          <span className="primary-tab-count">
            {hitCount != null ? formatNumber(hitCount) : '—'}
          </span>
        </button>

        <button
          type="button"
          className={`primary-tab${activeTab === 'map' ? ' active' : ''}`}
          aria-current={activeTab === 'map' ? 'page' : undefined}
          onClick={() => onTabChange('map')}
        >
          <svg className="tab-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M8 1.8a4.2 4.2 0 0 0-4.2 4.2c0 3 4.2 8.2 4.2 8.2s4.2-5.2 4.2-8.2A4.2 4.2 0 0 0 8 1.8Zm0 5.7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Z"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          </svg>
          <span>Map</span>
          <span className="primary-tab-count">
            {hitCamCount != null ? formatNumber(hitCamCount) : '—'}
          </span>
        </button>

        <button
          type="button"
          className={`primary-tab${activeTab === 'pipeline' ? ' active' : ''}`}
          aria-current={activeTab === 'pipeline' ? 'page' : undefined}
          onClick={() => onTabChange('pipeline')}
        >
          <svg className="tab-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M2 3.5h3.5v3H2v-3Zm8.5 0H14v3h-3.5v-3Zm0 6H14v3h-3.5v-3ZM5.5 5H8c1 0 1 6 2.5 6M5.5 5h5"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>Pipeline</span>
          <span className="primary-tab-count">
            {candCount != null ? formatCompact(candCount) : '—'}
          </span>
        </button>
      </nav>

      <div className="toolbar-right">
        <div className="tz-wrap" ref={tzRef}>
          <button
            type="button"
            className={`top-clock top-clock-btn${tzOpen ? ' open' : ''}`}
            onClick={() => setTzOpen((v) => !v)}
            title={`Current time (${formatClock(now, timezone)} ${timezone}) — click to switch timezone`}
            aria-label="Select display timezone"
          >
            <span className="top-clock-tz">{timezone}</span>
            <span className="top-clock-caret">▾</span>
          </button>
          {tzOpen && (
            <div className="tz-menu" role="menu">
              {TIMEZONE_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  role="menuitem"
                  className={`tz-option${opt.key === timezone ? ' active' : ''}`}
                  onClick={() => {
                    onTimezoneChange(opt.key);
                    setTzOpen(false);
                  }}
                >
                  <span>{opt.label}</span>
                  <span className="tz-option-abbr">{opt.key}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          className="btn btn-icon"
          onClick={onRefresh}
          disabled={refreshing}
          title={syncAge}
          aria-label="Refresh data"
        >
          ↻
        </button>

        <button
          type="button"
          className="btn btn-help"
          onClick={onOpenHelp}
          title="ML pipeline & model reference"
          aria-label="Pipeline help"
        >
          ?
        </button>
      </div>
    </header>
  );
}
