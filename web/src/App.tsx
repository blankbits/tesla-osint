import { useCallback, useEffect, useState } from 'react';
import type { CandidateRecord, SummaryPayload, TimeZoneKey } from './types/osint';
import { TopBar, type AppTab } from './components/TopBar';
import { MapTab } from './components/MapTab';
import { RawDataTab } from './components/RawDataTab';
import { MediaLightbox, type LightboxState } from './components/MediaLightbox';
import type { MediaSourceMode } from './components/CandidateImage';
import { HelpModal } from './components/HelpModal';
import { formatTimestamp } from './utils/format';

const AUSTIN_TIMEZONE: TimeZoneKey = 'CT';

function readTabFromUrl(): AppTab {
  if (typeof window === 'undefined') return 'pipeline';
  const param = new URLSearchParams(window.location.search).get('tab')?.toLowerCase();
  return param === 'map' ? 'map' : 'pipeline';
}

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>(readTabFromUrl);
  const [summary, setSummary] = useState<SummaryPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);

  const selectTab = useCallback((next: AppTab) => {
    setActiveTab(next);
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('tab') !== next) {
      url.searchParams.set('tab', next);
      window.history.pushState({ tab: next }, '', url.toString());
    }
  }, []);

  useEffect(() => {
    const onPopState = () => setActiveTab(readTabFromUrl());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const loadSummary = useCallback(async () => {
    try {
      setError(null);
      const res = await fetch('/api/summary');
      if (!res.ok) throw new Error(`Failed to load summary (${res.status})`);
      setSummary((await res.json()) as SummaryPayload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to connect to data service');
    }
  }, []);

  useEffect(() => {
    void loadSummary();
    const id = window.setInterval(() => {
      void loadSummary();
    }, 60_000);
    return () => window.clearInterval(id);
  }, [loadSummary]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      ) {
        return;
      }
      if (lightbox || helpOpen) return;
      if (e.key === '1') selectTab('pipeline');
      if (e.key === '2') selectTab('map');
      if (e.key === '?') setHelpOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox, helpOpen, selectTab]);

  const handleInspectInPipeline = useCallback(
    (candidateId: string) => {
      setSelectedCandidateId(candidateId);
      selectTab('pipeline');
    },
    [selectTab]
  );

  const handleOpenCandidateLightbox = useCallback(
    (items: CandidateRecord[], index: number, initialMode?: MediaSourceMode) => {
      setLightbox({ kind: 'candidate', items, index, initialMode });
    },
    []
  );

  const timezone = AUSTIN_TIMEZONE;

  return (
    <div className="app-shell">
      <TopBar
        activeTab={activeTab}
        onTabChange={selectTab}
        onOpenHelp={() => setHelpOpen(true)}
        lastUpdatedAt={summary?.frames.maxCapturedAt ?? null}
        timezone={timezone}
      />

      <main className="main-workspace">
        {error && (
          <div className="error-banner" role="alert">
            {error}
          </div>
        )}

        {activeTab === 'pipeline' ? (
          <RawDataTab
            summary={summary}
            timezone={timezone}
            refreshTick={0}
            selectedCandidateId={selectedCandidateId}
            onSelectCandidateId={setSelectedCandidateId}
            onOpenCandidateLightbox={handleOpenCandidateLightbox}
          />
        ) : (
          <MapTab
            summary={summary}
            timezone={timezone}
            refreshTick={0}
            onOpenCandidateLightbox={handleOpenCandidateLightbox}
            onInspectInRaw={handleInspectInPipeline}
          />
        )}
      </main>

      <footer className="app-footer">
        <div className="footer-legal">
          <div>
            Data source:{' '}
            <strong>City of Austin — Austin Transportation and Public Works Department</strong>{' '}
            (
            <a
              href="https://data.austintexas.gov/d/b4k4-adkb"
              target="_blank"
              rel="noreferrer"
            >
              Traffic Cameras Dataset b4k4-adkb
            </a>
            {' · '}
            <a
              href="https://data.austintexas.gov/stories/s/ranj-cccq"
              target="_blank"
              rel="noreferrer"
            >
              Open Data Terms of Use
            </a>
            )
          </div>
          <div className="footer-disclaimer">
            Independent research project — not affiliated with or endorsed by the City of Austin or
            Tesla; data provided as-is for informational purposes only. Public media is restricted
            to confirmed Cybercab sightings with automatic plate-region &amp; bystander blurring.
          </div>
        </div>
        <span className="mono footer-sync">
          {summary?.frames.maxCapturedAt
            ? `Latest frame: ${formatTimestamp(summary.frames.maxCapturedAt, timezone)} ${timezone}`
            : 'Connecting…'}
        </span>
      </footer>

      {lightbox && (
        <MediaLightbox
          state={lightbox}
          timezone={timezone}
          onClose={() => setLightbox(null)}
          onNavigate={(nextIndex) =>
            setLightbox((prev) => (prev ? { ...prev, index: nextIndex } : null))
          }
          onInspectInRaw={activeTab === 'map' ? handleInspectInPipeline : undefined}
        />
      )}

      {helpOpen && <HelpModal summary={summary} onClose={() => setHelpOpen(false)} />}
    </div>
  );
}
