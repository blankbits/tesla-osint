import { useCallback, useEffect, useState } from 'react';
import type { CandidateRecord, SummaryPayload, TimeZoneKey } from './types/osint';
import { TopBar, type AppTab } from './components/TopBar';
import { MapTab } from './components/MapTab';
import { RawDataTab } from './components/RawDataTab';
import { MediaLightbox, type LightboxState } from './components/MediaLightbox';
import type { MediaSourceMode } from './components/CandidateImage';
import { HelpModal } from './components/HelpModal';
import { formatTimestamp } from './utils/format';

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('pipeline');
  const [timezone, setTimezone] = useState<TimeZoneKey>('CT');
  const [summary, setSummary] = useState<SummaryPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);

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

  const handleRefresh = useCallback(async () => {
    try {
      setRefreshing(true);
      const res = await fetch('/api/refresh', { method: 'POST' });
      if (!res.ok) throw new Error(`Refresh failed (${res.status})`);
      const data = (await res.json()) as { summary?: SummaryPayload };
      if (data.summary) setSummary(data.summary);
      setRefreshTick((t) => t + 1);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Refresh failed');
    } finally {
      setRefreshing(false);
    }
  }, []);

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
      if (e.key === '1') setActiveTab('pipeline');
      if (e.key === '2') setActiveTab('map');
      if (e.key === '?') setHelpOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox, helpOpen]);

  const handleInspectInPipeline = useCallback((candidateId: string) => {
    setSelectedCandidateId(candidateId);
    setActiveTab('pipeline');
  }, []);

  const handleOpenCandidateLightbox = useCallback(
    (items: CandidateRecord[], index: number, initialMode?: MediaSourceMode) => {
      setLightbox({ kind: 'candidate', items, index, initialMode });
    },
    []
  );

  return (
    <div className="app-shell">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        timezone={timezone}
        onTimezoneChange={setTimezone}
        summary={summary}
        refreshing={refreshing}
        onRefresh={handleRefresh}
        onOpenHelp={() => setHelpOpen(true)}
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
            refreshTick={refreshTick}
            selectedCandidateId={selectedCandidateId}
            onSelectCandidateId={setSelectedCandidateId}
            onOpenCandidateLightbox={handleOpenCandidateLightbox}
          />
        ) : (
          <MapTab
            summary={summary}
            timezone={timezone}
            refreshTick={refreshTick}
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
