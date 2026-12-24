import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type {
  CandidateRecord,
  MapCameraCluster,
  MapPayload,
  MapPoint,
  PolledCamera,
  SummaryPayload,
  TimeZoneKey,
} from '../types/osint';
import {
  abbreviateModel,
  compactModelLabel,
  formatNumber,
  formatPct,
  formatRelative,
  formatScore,
  formatTimestamp,
  humanLabelMeta,
  verdictMeta,
} from '../utils/format';

export type MapVizMode = 'combo' | 'heatmap' | 'pointcloud';

interface MapTabProps {
  summary: SummaryPayload | null;
  timezone: TimeZoneKey;
  refreshTick: number;
  onOpenCandidateLightbox: (items: CandidateRecord[], index: number) => void;
  onInspectInRaw: (candidateId: string) => void;
}

// 256-entry RGBA lookup table: transparent -> cyan -> emerald -> amber -> bright gold
function buildHeatLut(): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256 * 4);
  const stops: [number, number, number, number, number][] = [
    [0.0, 7, 10, 15, 0],
    [0.2, 14, 165, 233, 95],   // cyan
    [0.48, 16, 185, 129, 175], // emerald
    [0.76, 245, 158, 11, 225], // amber
    [1.0, 254, 240, 138, 248], // gold
  ];
  for (let i = 0; i < 256; i += 1) {
    const t = i / 255;
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let j = 0; j < stops.length - 1; j += 1) {
      if (t >= stops[j][0] && t <= stops[j + 1][0]) {
        s0 = stops[j];
        s1 = stops[j + 1];
        break;
      }
    }
    const span = s1[0] - s0[0] || 1;
    const f = (t - s0[0]) / span;
    lut[i * 4 + 0] = Math.round(s0[1] + (s1[1] - s0[1]) * f);
    lut[i * 4 + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * f);
    lut[i * 4 + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * f);
    lut[i * 4 + 3] = Math.round(s0[4] + (s1[4] - s0[4]) * f);
  }
  return lut;
}

const HEAT_LUT = buildHeatLut();

function pointColor(conf: number | null): string {
  if (conf != null && conf >= 0.98) return '#34d399';
  if (conf != null && conf >= 0.9) return '#38bdf8';
  return '#fbbf24';
}

export function MapTab({
  summary,
  timezone,
  refreshTick,
  onOpenCandidateLightbox,
  onInspectInRaw,
}: MapTabProps) {
  const [vizMode, setVizMode] = useState<MapVizMode>('combo');
  const [scope, setScope] = useState<'confirmed' | 'review' | 'human'>('confirmed');
  const [hours, setHours] = useState<string>('0');
  const [showPolled, setShowPolled] = useState<boolean>(false);
  const [selectedCamId, setSelectedCamId] = useState<string | null>(null);

  const [data, setData] = useState<MapPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);
  const polledLayerRef = useRef<L.LayerGroup | null>(null);
  const fittedOnceRef = useRef(false);

  const dataRef = useRef<MapPayload | null>(null);
  const vizModeRef = useRef<MapVizMode>(vizMode);
  const selectedCamRef = useRef<string | null>(selectedCamId);

  dataRef.current = data;
  vizModeRef.current = vizMode;
  selectedCamRef.current = selectedCamId;

  const detShort = abbreviateModel(summary?.models?.detector || 'yolo11n.pt');
  const vlmFull = summary?.models?.vlmModel || 'gemini-3.5-flash-lite';
  const vlmShort = abbreviateModel(vlmFull);
  const vlmCompact = compactModelLabel(vlmFull);

  const fetchMap = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const params = new URLSearchParams({
        includeReview: String(scope === 'review'),
        humanOnly: String(scope === 'human'),
        hours,
      });
      const res = await fetch(`/api/map?${params.toString()}`);
      if (!res.ok) throw new Error(`Failed to load map data (${res.status})`);
      const payload = (await res.json()) as MapPayload;
      setData(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load map data');
    } finally {
      setLoading(false);
    }
  }, [scope, hours, refreshTick]);

  useEffect(() => {
    void fetchMap();
  }, [fetchMap]);

  // Draw HTML5 2D Canvas heatmap & point cloud aligned to Leaflet container coords
  const drawOverlay = useCallback(() => {
    const map = mapRef.current;
    const canvas = canvasRef.current;
    const payload = dataRef.current;
    if (!map || !canvas) return;

    const size = map.getSize();
    const w = Math.max(1, Math.round(size.x));
    const h = Math.max(1, Math.round(size.y));
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (!payload || payload.points.length === 0) return;

    const mode = vizModeRef.current;
    const zoom = map.getZoom();

    // 1. Heatmap pass (offscreen alpha accumulation + LUT colorization)
    if (mode === 'combo' || mode === 'heatmap') {
      const heatCanvas = document.createElement('canvas');
      heatCanvas.width = w;
      heatCanvas.height = h;
      const hctx = heatCanvas.getContext('2d');
      if (hctx) {
        const radius = Math.max(20, Math.min(64, 14 + (zoom - 11) * 9));
        // Group by camera so multi-hit cameras scale alpha smoothly without clipping immediately
        const maxCamHits = Math.max(1, ...payload.cameras.map((c) => c.hitCount));

        for (const cam of payload.cameras) {
          const p = map.latLngToContainerPoint([cam.lat, cam.lon]);
          if (p.x < -radius || p.x > w + radius || p.y < -radius || p.y > h + radius) continue;
          const weight = Math.min(1, 0.24 + (cam.hitCount / maxCamHits) * 0.72);
          const grad = hctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, radius);
          grad.addColorStop(0, `rgba(0,0,0,${weight.toFixed(3)})`);
          grad.addColorStop(0.55, `rgba(0,0,0,${(weight * 0.36).toFixed(3)})`);
          grad.addColorStop(1, 'rgba(0,0,0,0)');
          hctx.fillStyle = grad;
          hctx.beginPath();
          hctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
          hctx.fill();
        }

        const imgData = hctx.getImageData(0, 0, w, h);
        const px = imgData.data;
        for (let i = 0; i < px.length; i += 4) {
          const a = px[i + 3];
          if (a === 0) continue;
          const idx = Math.min(255, Math.round(a * 1.15)) * 4;
          px[i] = HEAT_LUT[idx];
          px[i + 1] = HEAT_LUT[idx + 1];
          px[i + 2] = HEAT_LUT[idx + 2];
          px[i + 3] = Math.round(HEAT_LUT[idx + 3] * (mode === 'heatmap' ? 0.92 : 0.76));
        }
        hctx.putImageData(imgData, 0, 0);
        ctx.drawImage(heatCanvas, 0, 0, w, h);
      }
    }

    // 2. Point cloud pass (golden-angle micro-spiral per sighting around each camera)
    if (mode === 'pointcloud') {
      const countsByCam = new Map<string, number>();
      const goldenAngle = 2.399963229728653;

      for (const pt of payload.points) {
        const idxInCam = countsByCam.get(pt.cameraId) || 0;
        countsByCam.set(pt.cameraId, idxInCam + 1);

        const base = map.latLngToContainerPoint([pt.lat, pt.lon]);
        const r = idxInCam === 0 ? 0 : Math.min(18, 4.2 * Math.sqrt(idxInCam));
        const theta = idxInCam * goldenAngle;
        const px = base.x + Math.cos(theta) * r;
        const py = base.y + Math.sin(theta) * r;

        if (px < -16 || px > w + 16 || py < -16 || py > h + 16) continue;
        const color = pointColor(pt.vlmConfidence);

        // Soft halo
        ctx.beginPath();
        ctx.arc(px, py, 7.2, 0, Math.PI * 2);
        ctx.fillStyle = `${color}28`;
        ctx.fill();

        // Crisp core point
        ctx.beginPath();
        ctx.arc(px, py, 2.8, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
      }
    }
  }, []);

  // Initialize Leaflet map once
  useEffect(() => {
    const el = mapContainerRef.current;
    if (!el || mapRef.current) return;

    const map = L.map(el, {
      center: [30.268, -97.743],
      zoom: 13,
      zoomControl: true,
      preferCanvas: true,
    });

    L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      {
        maxNativeZoom: 16,
        maxZoom: 19,
        zIndex: 1,
        attribution: 'Tiles &copy; Esri &copy; OpenStreetMap · City of Austin — Austin Transportation & Public Works',
      }
    ).addTo(map);

    L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
      {
        maxNativeZoom: 16,
        maxZoom: 19,
        zIndex: 2,
      }
    ).addTo(map);

    polledLayerRef.current = L.layerGroup().addTo(map);
    markersLayerRef.current = L.layerGroup().addTo(map);

    const onChange = () => drawOverlay();
    map.on('move', onChange);
    map.on('zoom', onChange);
    map.on('resize', onChange);

    mapRef.current = map;

    const resizeTimer = window.setTimeout(() => {
      map.invalidateSize();
      drawOverlay();
    }, 80);

    return () => {
      window.clearTimeout(resizeTimer);
      map.remove();
      mapRef.current = null;
      markersLayerRef.current = null;
      polledLayerRef.current = null;
    };
  }, [drawOverlay]);

  // Fit bounds once on first loaded dataset
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !data || data.cameras.length === 0 || fittedOnceRef.current) return;
    fittedOnceRef.current = true;
    const { minLat, maxLat, minLon, maxLon } = data.bounds;
    map.fitBounds(
      [
        [minLat, minLon],
        [maxLat, maxLon],
      ],
      { padding: [36, 36], maxZoom: 15 }
    );
    window.setTimeout(() => {
      map.invalidateSize();
      drawOverlay();
    }, 100);
  }, [data, drawOverlay]);

  // Update interactive camera markers & optional polled-camera coverage layer
  useEffect(() => {
    const map = mapRef.current;
    const markersLayer = markersLayerRef.current;
    const polledLayer = polledLayerRef.current;
    if (!map || !markersLayer || !polledLayer) return;

    markersLayer.clearLayers();
    polledLayer.clearLayers();

    if (showPolled && data) {
      data.polledCameras.forEach((cam: PolledCamera) => {
        if (cam.hitCount > 0) return;
        L.circleMarker([cam.lat, cam.lon], {
          radius: 3.2,
          color: '#334155',
          weight: 1,
          fillColor: '#475569',
          fillOpacity: 0.45,
        })
          .bindTooltip(
            `<div class="map-tip"><strong>CAM ${cam.cameraId}</strong><br/>${cam.locationName}<br/><span>${cam.frameCount} frames polled · 0 hits</span></div>`,
            { direction: 'top', offset: [0, -4] }
          )
          .addTo(polledLayer);
      });
    }

    if (data && (vizMode === 'combo' || vizMode === 'pointcloud')) {
      for (const cam of data.cameras) {
        const isSelected = cam.cameraId === selectedCamId;
        const radius =
          vizMode === 'pointcloud'
            ? Math.max(8, Math.min(20, 6 + Math.sqrt(cam.hitCount) * 3))
            : Math.max(5.5, Math.min(13, 4.5 + Math.sqrt(cam.hitCount) * 2.1));

        L.circleMarker([cam.lat, cam.lon], {
          radius,
          color: isSelected ? '#ffffff' : vizMode === 'pointcloud' ? 'transparent' : '#052e22',
          weight: isSelected ? 2 : 1.5,
          fillColor: isSelected ? '#10b981' : vizMode === 'pointcloud' ? '#10b981' : '#34d399',
          fillOpacity: vizMode === 'pointcloud' ? (isSelected ? 0.28 : 0.01) : 0.9,
        })
          .bindTooltip(
            `<div class="map-tip"><strong>CAM ${cam.cameraId}</strong> · ${cam.hitCount} hit${cam.hitCount > 1 ? 's' : ''}<br/>${cam.locationName}<br/><span>Avg ${vlmShort}: ${formatPct(cam.avgVlm, 1)}</span></div>`,
            { direction: 'top', offset: [0, -6] }
          )
          .on('click', () => {
            setSelectedCamId(cam.cameraId);
          })
          .addTo(markersLayer);
      }
    }

    drawOverlay();
  }, [data, vizMode, showPolled, selectedCamId, vlmShort, drawOverlay]);

  const resetView = () => {
    const map = mapRef.current;
    if (!map || !data || data.cameras.length === 0) return;
    const { minLat, maxLat, minLon, maxLon } = data.bounds;
    map.fitBounds(
      [
        [minLat, minLon],
        [maxLat, maxLon],
      ],
      { padding: [36, 36], maxZoom: 15 }
    );
    setSelectedCamId(null);
  };

  const focusCamera = (cam: MapCameraCluster) => {
    setSelectedCamId(cam.cameraId);
    const map = mapRef.current;
    if (map) {
      map.flyTo([cam.lat, cam.lon], Math.max(map.getZoom(), 15), { duration: 0.45 });
    }
  };

  const selectedCluster = useMemo(
    () => data?.cameras.find((c) => c.cameraId === selectedCamId) ?? null,
    [data, selectedCamId]
  );

  const selectedPoints: MapPoint[] = useMemo(() => {
    if (!data || !selectedCamId) return [];
    return data.points.filter((p) => p.cameraId === selectedCamId);
  }, [data, selectedCamId]);

  return (
    <section className="tab-view" aria-label="Cybercab sightings map">
      {/* Toolbar */}
      <div className="panel toolbar-panel">
        <div className="filter-group">
          <div className="seg-group" role="group" aria-label="Map visualization mode">
            <button
              type="button"
              className={`btn btn-xs${vizMode === 'combo' ? ' btn-toggle-on' : ''}`}
              onClick={() => setVizMode('combo')}
            >
              Heatmap + Points
            </button>
            <button
              type="button"
              className={`btn btn-xs${vizMode === 'heatmap' ? ' btn-toggle-on' : ''}`}
              onClick={() => setVizMode('heatmap')}
            >
              Heatmap
            </button>
            <button
              type="button"
              className={`btn btn-xs${vizMode === 'pointcloud' ? ' btn-toggle-on' : ''}`}
              onClick={() => setVizMode('pointcloud')}
            >
              Point Cloud
            </button>
          </div>

          <div className="seg-group" role="group" aria-label="Map sighting filter">
            <button
              type="button"
              className={`btn btn-xs${scope === 'confirmed' ? ' btn-toggle-on' : ''}`}
              onClick={() => setScope('confirmed')}
            >
              Confirmed
            </button>
            <button
              type="button"
              className={`btn btn-xs${scope === 'review' ? ' btn-toggle-on' : ''}`}
              onClick={() => setScope('review')}
            >
              + Review
            </button>
            <button
              type="button"
              className={`btn btn-xs${scope === 'human' ? ' btn-toggle-on' : ''}`}
              onClick={() => setScope('human')}
            >
              Human
            </button>
          </div>

          <select
            className="control-select"
            value={hours}
            onChange={(e) => setHours(e.target.value)}
            aria-label="Time window"
          >
            <option value="0">Window: All Time</option>
            <option value="1">Last 1h</option>
            <option value="3">Last 3h</option>
            <option value="24">Last 24h</option>
          </select>

          <button
            type="button"
            className={`btn btn-xs${showPolled ? ' btn-toggle-on' : ''}`}
            onClick={() => setShowPolled((v) => !v)}
          >
            Polled Cams{data ? ` (${data.polledCameras.length})` : ''}
          </button>
        </div>

        <div className="filter-group">
          <span className="result-count">
            {data
              ? `${formatNumber(data.points.length)} hits across ${formatNumber(data.cameras.length)} cams`
              : loading
                ? 'Loading map…'
                : '0 hits'}
          </span>
          <button type="button" className="btn btn-xs" onClick={resetView}>
            Reset View
          </button>
        </div>
      </div>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {/* Map + Side Panel */}
      <div className="map-layout">
        <div className="panel map-frame-panel">
          <div ref={mapContainerRef} className="map-canvas" />
          <canvas ref={canvasRef} className="map-overlay-canvas" aria-hidden="true" />

          {/* Density / Confidence Legend */}
          <div className="map-legend mono">
            {vizMode === 'pointcloud' ? (
              <>
                <span className="legend-title">{vlmCompact} CONF</span>
                <span className="legend-item">
                  <span className="legend-dot" style={{ background: '#34d399' }} /> ≥98%
                </span>
                <span className="legend-item">
                  <span className="legend-dot" style={{ background: '#38bdf8' }} /> 90–97%
                </span>
                <span className="legend-item">
                  <span className="legend-dot" style={{ background: '#fbbf24' }} /> &lt;90%
                </span>
              </>
            ) : (
              <>
                <span className="legend-title">HIT DENSITY</span>
                <span className="legend-ramp" />
                <span className="legend-ticks">
                  <span>low</span>
                  <span>high</span>
                </span>
              </>
            )}
          </div>
        </div>

        {/* Right Hotspot / Camera Sightings Panel */}
        <aside className="panel map-sidebar">
          {selectedCluster ? (
            <>
              <div className="map-side-head">
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setSelectedCamId(null)}
                >
                  ← All Hotspots
                </button>
                <span className="badge badge-green">
                  {selectedCluster.hitCount} HIT{selectedCluster.hitCount > 1 ? 'S' : ''}
                </span>
              </div>

              <div className="map-selected-meta">
                <div className="loc-title">
                  <span className="cam-chip">CAM {selectedCluster.cameraId}</span>
                  <span className="intersection-text">{selectedCluster.locationName}</span>
                </div>
                <div className="loc-meta mono">
                  <span title={vlmFull}>{vlmCompact} avg {formatPct(selectedCluster.avgVlm, 1)}</span>
                  <span>·</span>
                  <span>Color {formatScore(selectedCluster.avgHeuristic, 2)}</span>
                  <span>·</span>
                  <span>{detShort} {formatScore(selectedCluster.avgYolo, 2)}</span>
                </div>
              </div>

              <div className="map-side-list">
                {selectedPoints.map((pt, idx) => {
                  const vm = verdictMeta(pt.vlmVerdict);
                  const hm = pt.humanLabel ? humanLabelMeta(pt.humanLabel) : null;
                  const cues = pt.observedCues.slice(0, 3).join(' · ');
                  return (
                    <article key={pt.candidateId} className="map-sighting-card">
                      <button
                        type="button"
                        className="map-sighting-thumb"
                        onClick={() => onOpenCandidateLightbox(selectedPoints, idx)}
                      >
                        {pt.cropUrl ? (
                          <img src={pt.cropUrl} alt="" loading="lazy" />
                        ) : (
                          <span className="map-thumb-placeholder" aria-label="Hidden for privacy">
                            <svg
                              width="16"
                              height="16"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.75"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                            </svg>
                          </span>
                        )}
                      </button>
                      <div className="map-sighting-body">
                        <div className="badge-row">
                          <span className={`badge badge-${vm.tone}`} title={vlmFull}>
                            {vlmCompact} {formatPct(pt.vlmConfidence, 0)}
                          </span>
                          {hm && <span className={`badge badge-${hm.tone}`}>{hm.shortLabel}</span>}
                        </div>
                        <div className="mono text-secondary xs">
                          {formatTimestamp(pt.capturedAt, timezone)} · {formatRelative(pt.capturedAt)}
                        </div>
                        <div className="map-cue-text">{cues || pt.confuserCheck || '—'}</div>
                        <button
                          type="button"
                          className="link-btn mono xs"
                          onClick={() => onInspectInRaw(pt.candidateId)}
                        >
                          Cascade →
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              <div className="map-side-head">
                <span className="stat-label">
                  AUSTIN HOTSPOTS ({data?.cameras.length ?? 0})
                </span>
                <span className="mono text-muted xs">click to inspect</span>
              </div>

              <div className="map-side-list">
                {loading && !data ? (
                  <div className="empty-state">Loading intersections…</div>
                ) : !data || data.cameras.length === 0 ? (
                  <div className="empty-state">No sightings in selected window.</div>
                ) : (
                  data.cameras.map((cam) => (
                    <button
                      key={cam.cameraId}
                      type="button"
                      className="hotspot-row"
                      onClick={() => focusCamera(cam)}
                    >
                      <div className="hotspot-thumb">
                        {cam.latestCropUrl ? (
                          <img src={cam.latestCropUrl} alt="" loading="lazy" />
                        ) : (
                          <span className="map-thumb-placeholder" aria-label="Hidden for privacy">
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.75"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                            </svg>
                          </span>
                        )}
                      </div>
                      <div className="hotspot-info">
                        <div className="loc-title">
                          <span className="cam-chip">CAM {cam.cameraId}</span>
                          <span className="hotspot-count mono">{cam.hitCount}×</span>
                        </div>
                        <div className="hotspot-loc">{cam.locationName}</div>
                        <div className="mono text-muted xs">
                          avg {vlmCompact} {formatPct(cam.avgVlm, 0)} · {formatRelative(cam.lastSeenAt)}
                        </div>
                      </div>
                    </button>
                  ))
                )}
              </div>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}
