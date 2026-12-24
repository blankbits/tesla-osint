import type { SummaryPayload } from '../types/osint';
import { formatNumber } from '../utils/format';

export type AppTab = 'pipeline' | 'map';

interface TopBarProps {
  activeTab: AppTab;
  onTabChange: (tab: AppTab) => void;
  summary: SummaryPayload | null;
  onOpenHelp: () => void;
}

function formatCompact(n: number): string {
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return formatNumber(n);
}

export function TopBar({
  activeTab,
  onTabChange,
  summary,
  onOpenHelp,
}: TopBarProps) {
  const confirmedCount = summary ? summary.confirmedStats.confirmedCount : null;
  const hitCamCount = summary ? summary.confirmedStats.distinctCamerasWithHits : null;

  return (
    <header className="top-bar">
      <div className="brand-group">
        <div className="brand-mark">
          <span>TESLA OSINT</span>
          <span className="brand-sep">/</span>
          <span className="brand-sub">AUSTIN</span>
        </div>
      </div>

      <nav className="primary-tabs" aria-label="Primary navigation">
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
            {confirmedCount != null ? formatCompact(confirmedCount) : '—'}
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
      </nav>

      <div className="toolbar-right">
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
