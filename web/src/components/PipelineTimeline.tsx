import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  TimelineGranularity,
  TimelinePayload,
  TimeRangeSelection,
} from '../types/osint';
import { formatNumber } from '../utils/format';

interface PipelineTimelineProps {
  data: TimelinePayload | null;
  loading: boolean;
  granularity: TimelineGranularity;
  onGranularityChange: (g: TimelineGranularity) => void;
  selection: TimeRangeSelection;
  onSelectionChange: (sel: TimeRangeSelection) => void;
}

const SVG_W = 860;
const SVG_H = 112;
const PAD_L = 34;
const PAD_R = 12;
const PAD_T = 10;
const PAD_B = 22;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;

const GRAN_OPTIONS: { key: TimelineGranularity; label: string; title: string }[] = [
  { key: 'hour', label: '1h', title: 'Hourly totals (Austin CT)' },
  { key: 'day', label: '1d', title: 'Daily totals (Austin CT)' },
  { key: 'week', label: '1w', title: 'Weekly totals (Mon–Sun, Austin CT)' },
];

export function formatSelectionLabel(
  data: TimelinePayload | null,
  selection: TimeRangeSelection
): string | null {
  if (!data || !selection || data.buckets.length === 0) return null;
  if (selection.startIdx < 0 || selection.endIdx >= data.buckets.length || selection.startIdx > selection.endIdx) {
    return null;
  }
  const lo = selection.startIdx;
  const hi = selection.endIdx;
  if (lo === hi) return data.buckets[lo].shortRangeLabel;
  const startPart = data.buckets[lo].shortRangeLabel.replace(/ CT$/, '');
  const endPart = data.buckets[hi].shortRangeLabel;
  // Clean up duplicate date prefix for same-day hourly spans like "Dec 24 10:00–11:00" to "Dec 24 14:00–15:00 CT"
  if (data.granularity === 'hour') {
    const startHead = startPart.split('–')[0];
    const endTail = endPart.replace(/ CT$/, '').split('–')[1] || endPart.replace(/ CT$/, '');
    const startDate = data.buckets[lo].label.slice(0, 6);
    const endDate = data.buckets[hi].label.slice(0, 6);
    if (startDate === endDate) {
      return `${startHead}–${endTail} CT`;
    }
    return `${startHead} – ${endDate} ${endTail} CT`;
  }
  return `${data.buckets[lo].label} – ${data.buckets[hi].label} CT`;
}

export function PipelineTimeline({
  data,
  loading,
  granularity,
  onGranularityChange,
  selection,
  onSelectionChange,
}: PipelineTimelineProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [dragAnchor, setDragAnchor] = useState<number | null>(null);
  const [dragCurrent, setDragCurrent] = useState<number | null>(null);

  useEffect(() => {
    setHoveredIdx(null);
    setDragAnchor(null);
    setDragCurrent(null);
  }, [granularity, data?.granularity]);

  const buckets = data?.buckets ?? [];
  const count = buckets.length;
  const slotW = count > 0 ? PLOT_W / count : PLOT_W;
  const barW = count > 0 ? Math.max(2, Math.min(44, slotW * 0.72)) : 0;
  const maxVal = Math.max(1, data?.maxBucketCount ?? 1);

  const safeSelection = useMemo<TimeRangeSelection>(() => {
    if (!selection || !data || data.granularity !== granularity || count === 0) return null;
    if (selection.startIdx < 0 || selection.endIdx >= count || selection.startIdx > selection.endIdx) {
      return null;
    }
    return selection;
  }, [selection, data, granularity, count]);

  const activeRange = useMemo<TimeRangeSelection>(() => {
    if (dragAnchor !== null && dragCurrent !== null) {
      return {
        startIdx: Math.min(dragAnchor, dragCurrent),
        endIdx: Math.max(dragAnchor, dragCurrent),
      };
    }
    return safeSelection;
  }, [dragAnchor, dragCurrent, safeSelection]);

  const activeSum = useMemo(() => {
    if (buckets.length === 0) return 0;
    if (!safeSelection) return data?.totalTruePositives ?? 0;
    let sum = 0;
    for (let i = safeSelection.startIdx; i <= safeSelection.endIdx && i < buckets.length; i += 1) {
      sum += buckets[i].truePositives;
    }
    return sum;
  }, [buckets, safeSelection, data?.totalTruePositives]);

  // X-axis tick indices thinned so labels never collide (~90px minimum spacing)
  const tickIndices = useMemo(() => {
    if (count === 0) return [];
    const maxTicks = Math.max(2, Math.floor(PLOT_W / 86));
    if (count <= maxTicks) return buckets.map((_, i) => i);
    const step = Math.ceil((count - 1) / (maxTicks - 1));
    const out: number[] = [];
    for (let i = 0; i < count; i += step) out.push(i);
    if (out[out.length - 1] !== count - 1) out.push(count - 1);
    return out;
  }, [buckets, count]);

  const indexFromClientX = (clientX: number): number | null => {
    const svg = svgRef.current;
    if (!svg || count === 0) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const xSvg = ((clientX - rect.left) / rect.width) * SVG_W;
    const rel = xSvg - PAD_L;
    const idx = Math.floor(rel / slotW);
    return Math.max(0, Math.min(count - 1, idx));
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || count === 0) return;
    const idx = indexFromClientX(e.clientX);
    if (idx === null) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragAnchor(idx);
    setDragCurrent(idx);
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (count === 0) return;
    const idx = indexFromClientX(e.clientX);
    setHoveredIdx(idx);
    if (dragAnchor !== null && idx !== null) {
      setDragCurrent(idx);
    }
  };

  const commitDrag = () => {
    if (dragAnchor === null || dragCurrent === null) {
      setDragAnchor(null);
      setDragCurrent(null);
      return;
    }
    const lo = Math.min(dragAnchor, dragCurrent);
    const hi = Math.max(dragAnchor, dragCurrent);
    setDragAnchor(null);
    setDragCurrent(null);

    // Clicking the same single selected bar toggles back to All Period
    if (
      lo === hi &&
      safeSelection !== null &&
      safeSelection.startIdx === lo &&
      safeSelection.endIdx === hi
    ) {
      onSelectionChange(null);
      return;
    }
    // Dragging across the entire range normalizes to All Period
    if (lo === 0 && hi === count - 1) {
      onSelectionChange(null);
      return;
    }
    onSelectionChange({ startIdx: lo, endIdx: hi });
  };

  const handlePointerLeave = () => {
    if (dragAnchor === null) setHoveredIdx(null);
  };

  const stepSelection = (dir: -1 | 1) => {
    if (count === 0) return;
    if (!safeSelection) {
      const target = dir === -1 ? Math.max(0, count - 1) : count - 1;
      onSelectionChange({ startIdx: target, endIdx: target });
      return;
    }
    const span = safeSelection.endIdx - safeSelection.startIdx;
    const nextStart = Math.max(0, Math.min(count - 1 - span, safeSelection.startIdx + dir));
    onSelectionChange({ startIdx: nextStart, endIdx: nextStart + span });
  };

  const handleFromChange = (nextFrom: number) => {
    if (count === 0) return;
    const curEnd = safeSelection ? safeSelection.endIdx : count - 1;
    const nextEnd = Math.max(nextFrom, curEnd);
    if (nextFrom === 0 && nextEnd === count - 1) {
      onSelectionChange(null);
    } else {
      onSelectionChange({ startIdx: nextFrom, endIdx: nextEnd });
    }
  };

  const handleToChange = (nextTo: number) => {
    if (count === 0) return;
    const curStart = safeSelection ? safeSelection.startIdx : 0;
    const nextStart = Math.min(curStart, nextTo);
    if (nextStart === 0 && nextTo === count - 1) {
      onSelectionChange(null);
    } else {
      onSelectionChange({ startIdx: nextStart, endIdx: nextTo });
    }
  };

  const canStepPrev = count > 0 && (!safeSelection || safeSelection.startIdx > 0);
  const canStepNext = count > 0 && safeSelection !== null && safeSelection.endIdx < count - 1;
  const hoveredBucket = hoveredIdx !== null ? buckets[hoveredIdx] : null;
  const periodLabel = formatSelectionLabel(data, safeSelection);
  const midTick = maxVal >= 4 ? Math.round(maxVal / 2) : null;

  return (
    <div className="panel timeline-panel" aria-label="True positives timeline filter">
      <div className="timeline-chart-col">
        <div className="timeline-head">
          <div className="timeline-title-wrap">
            <span className="timeline-title">True Positives Over Time</span>
            {periodLabel && (
              <span className="timeline-period-pill mono">{periodLabel}</span>
            )}
          </div>
          <span className="timeline-readout mono">
            {hoveredBucket ? (
              <>
                <span className="text-secondary">{hoveredBucket.shortRangeLabel}</span>
                {' · '}
                <strong className="good-text">{formatNumber(hoveredBucket.truePositives)}</strong>
                {' true pos'}
                <span className="text-muted"> · {formatNumber(hoveredBucket.frames)} frames</span>
              </>
            ) : loading && !data ? (
              'Loading timeline…'
            ) : (
              <>
                <strong className="good-text">{formatNumber(activeSum)}</strong>
                {' true pos'}
                {safeSelection ? ' in window' : ' across all time'}
                <span className="text-muted"> · click or drag bars</span>
              </>
            )}
          </span>
        </div>

        <div className="timeline-svg-wrap">
          {count === 0 ? (
            <div className="timeline-empty muted">
              {loading ? 'Loading timeline…' : 'No frames recorded yet.'}
            </div>
          ) : (
            <svg
              ref={svgRef}
              className="timeline-svg"
              viewBox={`0 0 ${SVG_W} ${SVG_H}`}
              preserveAspectRatio="none"
              role="img"
              aria-label={`Bar chart of confirmed Cybercabs aggregated by ${granularity}`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={commitDrag}
              onPointerCancel={commitDrag}
              onPointerLeave={handlePointerLeave}
            >
              {/* Horizontal gridlines + Y labels */}
              <line
                x1={PAD_L}
                y1={PAD_T + PLOT_H}
                x2={SVG_W - PAD_R}
                y2={PAD_T + PLOT_H}
                stroke="#1c2636"
                strokeWidth="1"
              />
              <text
                x={PAD_L - 6}
                y={PAD_T + PLOT_H + 3}
                textAnchor="end"
                fill="#5d708a"
                fontSize="9"
                fontFamily="JetBrains Mono, ui-monospace, monospace"
              >
                0
              </text>

              {midTick !== null && (
                <>
                  <line
                    x1={PAD_L}
                    y1={PAD_T + PLOT_H - (midTick / maxVal) * PLOT_H}
                    x2={SVG_W - PAD_R}
                    y2={PAD_T + PLOT_H - (midTick / maxVal) * PLOT_H}
                    stroke="#141c28"
                    strokeDasharray="3 3"
                    strokeWidth="1"
                  />
                  <text
                    x={PAD_L - 6}
                    y={PAD_T + PLOT_H - (midTick / maxVal) * PLOT_H + 3}
                    textAnchor="end"
                    fill="#5d708a"
                    fontSize="9"
                    fontFamily="JetBrains Mono, ui-monospace, monospace"
                  >
                    {midTick}
                  </text>
                </>
              )}

              <line
                x1={PAD_L}
                y1={PAD_T}
                x2={SVG_W - PAD_R}
                y2={PAD_T}
                stroke="#141c28"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
              <text
                x={PAD_L - 6}
                y={PAD_T + 3}
                textAnchor="end"
                fill="#5d708a"
                fontSize="9"
                fontFamily="JetBrains Mono, ui-monospace, monospace"
              >
                {maxVal}
              </text>

              {/* Selection / Brush band */}
              {activeRange && (
                <g pointerEvents="none">
                  <rect
                    x={PAD_L + activeRange.startIdx * slotW}
                    y={PAD_T - 2}
                    width={(activeRange.endIdx - activeRange.startIdx + 1) * slotW}
                    height={PLOT_H + 2}
                    fill="rgba(56, 189, 248, 0.14)"
                    rx="2"
                  />
                  <line
                    x1={PAD_L + activeRange.startIdx * slotW}
                    y1={PAD_T - 2}
                    x2={PAD_L + activeRange.startIdx * slotW}
                    y2={PAD_T + PLOT_H}
                    stroke="#38bdf8"
                    strokeWidth="1.2"
                  />
                  <line
                    x1={PAD_L + (activeRange.endIdx + 1) * slotW}
                    y1={PAD_T - 2}
                    x2={PAD_L + (activeRange.endIdx + 1) * slotW}
                    y2={PAD_T + PLOT_H}
                    stroke="#38bdf8"
                    strokeWidth="1.2"
                  />
                </g>
              )}

              {/* Bars */}
              {buckets.map((b, i) => {
                const x = PAD_L + i * slotW + (slotW - barW) / 2;
                const isSelected =
                  activeRange === null ||
                  (i >= activeRange.startIdx && i <= activeRange.endIdx);
                const isHovered = hoveredIdx === i;
                const h =
                  b.truePositives > 0
                    ? Math.max(3, (b.truePositives / maxVal) * PLOT_H)
                    : 2;
                const y = PAD_T + PLOT_H - h;
                const fill =
                  b.truePositives === 0
                    ? isSelected
                      ? 'rgba(71, 85, 105, 0.45)'
                      : 'rgba(51, 65, 85, 0.22)'
                    : isHovered
                      ? '#34d399'
                      : isSelected
                        ? '#10b981'
                        : 'rgba(148, 163, 184, 0.24)';

                return (
                  <rect
                    key={b.startSec}
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    rx={barW >= 6 ? 2 : 0.5}
                    fill={fill}
                  >
                    <title>{`${b.shortRangeLabel}: ${b.truePositives} true positives (${b.frames} frames)`}</title>
                  </rect>
                );
              })}

              {/* X-axis labels */}
              {tickIndices.map((idx, pos) => {
                const b = buckets[idx];
                const cx = PAD_L + (idx + 0.5) * slotW;
                const anchor =
                  pos === 0 && cx < PAD_L + 24
                    ? 'start'
                    : pos === tickIndices.length - 1 && cx > SVG_W - PAD_R - 24
                      ? 'end'
                      : 'middle';
                return (
                  <text
                    key={b.startSec}
                    x={cx}
                    y={SVG_H - 5}
                    textAnchor={anchor}
                    fill="#6c819d"
                    fontSize="9"
                    fontFamily="JetBrains Mono, ui-monospace, monospace"
                  >
                    {b.axisLabel}
                  </text>
                );
              })}
            </svg>
          )}
        </div>
      </div>

      <div className="timeline-controls">
        <div className="seg-group timeline-seg-full" role="group" aria-label="Time aggregate">
          {GRAN_OPTIONS.map((opt) => (
            <button
              key={opt.key}
              type="button"
              title={opt.title}
              className={`btn btn-xs${granularity === opt.key ? ' btn-toggle-on' : ''}`}
              onClick={() => onGranularityChange(opt.key)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="timeline-row">
          <button
            type="button"
            className={`btn btn-xs timeline-all-btn${safeSelection === null ? ' btn-toggle-on' : ''}`}
            onClick={() => onSelectionChange(null)}
          >
            All Period
          </button>
          <button
            type="button"
            className="btn btn-xs timeline-step-btn"
            disabled={!canStepPrev}
            onClick={() => stepSelection(-1)}
            title="Previous period"
            aria-label="Previous period"
          >
            ‹
          </button>
          <button
            type="button"
            className="btn btn-xs timeline-step-btn"
            disabled={!canStepNext}
            onClick={() => stepSelection(1)}
            title="Next period"
            aria-label="Next period"
          >
            ›
          </button>
        </div>

        <div className="timeline-subset-row">
          <select
            className="control-select timeline-select"
            value={safeSelection ? safeSelection.startIdx : 0}
            disabled={count === 0}
            onChange={(e) => handleFromChange(Number(e.target.value))}
            aria-label="Start period"
            title="Subset start"
          >
            {buckets.map((b, i) => (
              <option key={b.startSec} value={i}>
                {b.label}
              </option>
            ))}
          </select>
          <span className="timeline-dash">–</span>
          <select
            className="control-select timeline-select"
            value={safeSelection ? safeSelection.endIdx : Math.max(0, count - 1)}
            disabled={count === 0}
            onChange={(e) => handleToChange(Number(e.target.value))}
            aria-label="End period"
            title="Subset end"
          >
            {buckets.map((b, i) => (
              <option key={b.startSec} value={i}>
                {b.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
