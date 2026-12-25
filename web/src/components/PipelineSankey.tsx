import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { PipelineFlowSummary, SummaryPayload } from '../types/osint';
import { formatNumber, formatPct } from '../utils/format';

export type SankeyFilterValue =
  | 'all'
  | 'verified'
  | 'confirmed_cybercab'
  | 'possible_needs_review'
  | 'unidentifiable'
  | 'not_cybercab'
  | 'queued'
  | 'below_gate';

type StageNumber = 1 | 2 | 3 | 4;

interface PipelineSankeyProps {
  flow: PipelineFlowSummary | undefined;
  frames?: SummaryPayload['frames'];
  models?: SummaryPayload['models'];
  detShort: string;
  vlmShort: string;
  activeFilter: string;
  periodLabel?: string | null;
  onSelectFilter: (filter: SankeyFilterValue) => void;
}

interface NodeGeom {
  id: string;
  col: number;
  x: number;
  y: number;
  h: number;
  label: string;
  sublabel: string;
  count: number;
  pctText: string;
  color: string;
  filterKey?: SankeyFilterValue;
  labelSide: 'left' | 'right' | 'top';
}

interface LinkGeom {
  id: string;
  sourceId: string;
  targetId: string;
  x1: number;
  y1: number;
  h1: number;
  x2: number;
  y2: number;
  h2: number;
  color: string;
  label: string;
  count: number;
  pctOfParent: string;
  filterKey?: SankeyFilterValue;
}

const W = 1120;
const H = 352;
const BAR_W = 14;
const TOP_PAD = 80;
const BOT_PAD = 24;
const USABLE_H = H - TOP_PAD - BOT_PAD;

function allocateHeights(
  values: number[],
  totalHeight: number,
  gap: number,
  minH: number
): { y: number[]; h: number[] } {
  const n = values.length;
  const avail = Math.max(20, totalHeight - gap * Math.max(0, n - 1));
  const weights = values.map((v) => (v > 0 ? Math.pow(v, 0.42) : 0));
  const sumW = weights.reduce((a, b) => a + b, 0) || 1;
  const rawH = weights.map((w) => (w > 0 ? Math.max(minH, (w / sumW) * avail) : minH * 0.6));
  const sumRaw = rawH.reduce((a, b) => a + b, 0) || 1;
  const scale = sumRaw > avail ? avail / sumRaw : 1;
  const h = rawH.map((rh) => Math.max(8, rh * scale));
  const used = h.reduce((a, b) => a + b, 0) + gap * Math.max(0, n - 1);
  let curY = TOP_PAD + (totalHeight - used) / 2;
  const y: number[] = [];
  for (let i = 0; i < n; i += 1) {
    y.push(curY);
    curY += h[i] + gap;
  }
  return { y, h };
}

function makeRibbonPath(l: LinkGeom): string {
  const mx = (l.x1 + l.x2) / 2;
  return [
    `M ${l.x1.toFixed(1)} ${l.y1.toFixed(1)}`,
    `C ${mx.toFixed(1)} ${l.y1.toFixed(1)}, ${mx.toFixed(1)} ${l.y2.toFixed(1)}, ${l.x2.toFixed(1)} ${l.y2.toFixed(1)}`,
    `L ${l.x2.toFixed(1)} ${(l.y2 + l.h2).toFixed(1)}`,
    `C ${mx.toFixed(1)} ${(l.y2 + l.h2).toFixed(1)}, ${mx.toFixed(1)} ${(l.y1 + l.h1).toFixed(1)}, ${l.x1.toFixed(1)} ${(l.y1 + l.h1).toFixed(1)}`,
    'Z',
  ].join(' ');
}

export function PipelineSankey({
  flow,
  frames,
  models,
  detShort,
  vlmShort,
  activeFilter,
  periodLabel,
  onSelectFilter,
}: PipelineSankeyProps) {
  const [hovered, setHovered] = useState<string | null>(null);
  const [openStage, setOpenStage] = useState<StageNumber | null>(null);

  useEffect(() => {
    if (openStage === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenStage(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openStage]);

  const geom = useMemo(() => {
    if (!flow) return null;

    const totalVeh = Math.max(1, flow.vehiclesDetected);
    const totalCrops = Math.max(1, flow.candidatesSaved);
    const totalScreened = Math.max(1, flow.vlmScreened);

    // X coordinates for the 4 column bars
    const colX = [166, 378, 594, 876];

    // Col 1: Vehicles Detected
    const n1H = Math.min(200, USABLE_H - 20);
    const n1Y = TOP_PAD + (USABLE_H - n1H) / 2;
    const nVeh: NodeGeom = {
      id: 'vehicles',
      col: 0,
      x: colX[0],
      y: n1Y,
      h: n1H,
      label: 'Vehicles Detected',
      sublabel: `${formatNumber(flow.framesPolled)} frames`,
      count: flow.vehiclesDetected,
      pctText: flow.vehiclesDetected > 0 ? '100%' : '0%',
      color: '#38bdf8',
      labelSide: 'left',
    };

    // Col 2: Crops Saved vs Dropped <0.18
    const c2Vals = [flow.candidatesSaved, flow.stage1FilteredOut];
    const c2 = allocateHeights(c2Vals, USABLE_H - 16, 26, 36);
    const nCrops: NodeGeom = {
      id: 'crops',
      col: 1,
      x: colX[1],
      y: c2.y[0],
      h: c2.h[0],
      label: 'Crops Saved',
      sublabel: 'HSV ≥ 0.18',
      count: flow.candidatesSaved,
      pctText: formatPct(flow.candidatesSaved / totalVeh, 1),
      color: '#38bdf8',
      filterKey: 'all',
      labelSide: 'top',
    };
    const nDrop: NodeGeom = {
      id: 'dropped',
      col: 1,
      x: colX[1],
      y: c2.y[1],
      h: c2.h[1],
      label: 'Filtered Out',
      sublabel: '< 0.18 color',
      count: flow.stage1FilteredOut,
      pctText: formatPct(flow.stage1FilteredOut / totalVeh, 1),
      color: '#475569',
      labelSide: 'right',
    };

    // Col 3: Screened, Queued >=0.32, Below Gate <0.32
    const c3Vals = [flow.vlmScreened, flow.queuedForVlm, flow.belowVlmGate];
    const c3 = allocateHeights(c3Vals, USABLE_H - 8, 22, 26);
    const nScreen: NodeGeom = {
      id: 'screened',
      col: 2,
      x: colX[2],
      y: c3.y[0],
      h: c3.h[0],
      label: 'VLM Screened',
      sublabel: 'dual-image VLM',
      count: flow.vlmScreened,
      pctText: formatPct(flow.vlmScreened / totalCrops, 1),
      color: '#60a5fa',
      filterKey: 'verified',
      labelSide: 'top',
    };
    const nQueued: NodeGeom = {
      id: 'queued',
      col: 2,
      x: colX[2],
      y: c3.y[1],
      h: c3.h[1],
      label: 'Queued ≥ 0.32',
      sublabel: `DINOv2 ≥ ${(flow.stage2MinScore ?? 0.35).toFixed(2)}`,
      count: flow.queuedForVlm,
      pctText: formatPct(flow.queuedForVlm / totalCrops, 1),
      color: '#94a3b8',
      filterKey: 'queued',
      labelSide: 'right',
    };
    const nBelow: NodeGeom = {
      id: 'below_gate',
      col: 2,
      x: colX[2],
      y: c3.y[2],
      h: c3.h[2],
      label: 'Below Gate < 0.32',
      sublabel: 'color/<56px/DINOv2',
      count: flow.belowVlmGate,
      pctText: formatPct(flow.belowVlmGate / totalCrops, 1),
      color: '#475569',
      filterKey: 'below_gate',
      labelSide: 'right',
    };

    // Col 4: Outcomes (Confirmed / True Positives, Human Review, Unidentifiable, Rejected)
    const c4Vals = [
      flow.confirmedCybercab,
      flow.needsHumanReview,
      flow.unidentifiable,
      flow.rejectedNotCybercab,
    ];
    const c4 = allocateHeights(c4Vals, USABLE_H, 16, 26);

    const nConfirmed: NodeGeom = {
      id: 'confirmed',
      col: 3,
      x: colX[3],
      y: c4.y[0],
      h: c4.h[0],
      label: 'True Positives',
      sublabel:
        flow.humanAudit.confirmedAndHumanPos > 0
          ? `${flow.humanAudit.confirmedAndHumanPos} human-verified`
          : 'confirmed cybercab',
      count: flow.confirmedCybercab,
      pctText: formatPct(flow.confirmedCybercab / totalScreened, 1),
      color: '#10b981',
      filterKey: 'confirmed_cybercab',
      labelSide: 'right',
    };
    const nReview: NodeGeom = {
      id: 'review',
      col: 3,
      x: colX[3],
      y: c4.y[1],
      h: c4.h[1],
      label: 'Human Review',
      sublabel: 'model uncertain',
      count: flow.needsHumanReview,
      pctText: formatPct(flow.needsHumanReview / totalScreened, 1),
      color: '#f59e0b',
      filterKey: 'possible_needs_review',
      labelSide: 'right',
    };
    const nUnident: NodeGeom = {
      id: 'unident',
      col: 3,
      x: colX[3],
      y: c4.y[2],
      h: c4.h[2],
      label: 'Unidentifiable',
      sublabel: 'blur / occlusion',
      count: flow.unidentifiable,
      pctText: formatPct(flow.unidentifiable / totalScreened, 1),
      color: '#818cf8',
      filterKey: 'unidentifiable',
      labelSide: 'right',
    };
    const nReject: NodeGeom = {
      id: 'rejected',
      col: 3,
      x: colX[3],
      y: c4.y[3],
      h: c4.h[3],
      label: 'Rejected',
      sublabel:
        flow.humanAudit.humanHardNegatives > 0
          ? `${flow.humanAudit.humanHardNegatives} human hard neg`
          : 'not cybercab',
      count: flow.rejectedNotCybercab,
      pctText: formatPct(flow.rejectedNotCybercab / totalScreened, 1),
      color: '#ef4444',
      filterKey: 'not_cybercab',
      labelSide: 'right',
    };

    const nodes = [
      nVeh,
      nCrops,
      nDrop,
      nScreen,
      nQueued,
      nBelow,
      nConfirmed,
      nReview,
      nUnident,
      nReject,
    ];

    // Helper to slice source node proportionally to target heights
    const sliceSource = (src: NodeGeom, targets: NodeGeom[]): { y: number; h: number }[] => {
      const sumTargetH = targets.reduce((a, t) => a + t.h, 0) || 1;
      let cursor = src.y;
      return targets.map((t) => {
        const sh = (t.h / sumTargetH) * src.h;
        const out = { y: cursor, h: sh };
        cursor += sh;
        return out;
      });
    };

    const links: LinkGeom[] = [];

    // Col 1 -> Col 2
    const s1Slices = sliceSource(nVeh, [nCrops, nDrop]);
    [nCrops, nDrop].forEach((t, i) => {
      links.push({
        id: `veh-${t.id}`,
        sourceId: nVeh.id,
        targetId: t.id,
        x1: nVeh.x + BAR_W,
        y1: s1Slices[i].y,
        h1: s1Slices[i].h,
        x2: t.x,
        y2: t.y,
        h2: t.h,
        color: t.color,
        label: `${nVeh.label} → ${t.label}`,
        count: t.count,
        pctOfParent: t.pctText,
        filterKey: t.filterKey,
      });
    });

    // Col 2 (Crops) -> Col 3
    const s2Slices = sliceSource(nCrops, [nScreen, nQueued, nBelow]);
    [nScreen, nQueued, nBelow].forEach((t, i) => {
      links.push({
        id: `crops-${t.id}`,
        sourceId: nCrops.id,
        targetId: t.id,
        x1: nCrops.x + BAR_W,
        y1: s2Slices[i].y,
        h1: s2Slices[i].h,
        x2: t.x,
        y2: t.y,
        h2: t.h,
        color: t.color,
        label: `${nCrops.label} → ${t.label}`,
        count: t.count,
        pctOfParent: t.pctText,
        filterKey: t.filterKey,
      });
    });

    // Col 3 (Screened) -> Col 4
    const s3Slices = sliceSource(nScreen, [nConfirmed, nReview, nUnident, nReject]);
    [nConfirmed, nReview, nUnident, nReject].forEach((t, i) => {
      links.push({
        id: `screen-${t.id}`,
        sourceId: nScreen.id,
        targetId: t.id,
        x1: nScreen.x + BAR_W,
        y1: s3Slices[i].y,
        h1: s3Slices[i].h,
        x2: t.x,
        y2: t.y,
        h2: t.h,
        color: t.color,
        label: `${nScreen.label} → ${t.label}`,
        count: t.count,
        pctOfParent: t.pctText,
        filterKey: t.filterKey,
      });
    });

    const stageHeaders: { stage: StageNumber; x: number; title: string; sub: string }[] = [
      {
        stage: 1,
        x: colX[0] + BAR_W / 2,
        title: 'STAGE 1',
        sub: `Vehicle Detection · ${detShort}`,
      },
      {
        stage: 2,
        x: colX[1] + BAR_W / 2,
        title: 'STAGE 2',
        sub: 'Color Filter · HSV/Lab',
      },
      {
        stage: 3,
        x: colX[2] + BAR_W / 2,
        title: 'STAGE 3',
        sub: `DINOv2 + VLM · ${vlmShort}`,
      },
      {
        stage: 4,
        x: colX[3] + BAR_W / 2,
        title: 'STAGE 4',
        sub: 'Verdicts & Human Review',
      },
    ];

    return { nodes, links, stageHeaders };
  }, [flow, detShort, vlmShort]);

  const hoveredLink = geom?.links.find((l) => l.id === hovered) ?? null;
  const hoveredNode = geom?.nodes.find((n) => n.id === hovered) ?? null;

  const detFull = models?.detector || 'yolo11n.pt';
  const heurFull = models?.heuristic || 'hsv-lab-gold-v1';
  const embFull = models?.embeddingModel || 'stage2_dinov2_v3.joblib';
  const vlmFull = models?.vlmModel || 'gemini-3.5-flash-lite';
  const exemplars = models?.exemplarsUsed ?? 10;
  const monitoredCams = frames?.monitoredCameras ?? 825;
  const stage2Min = flow?.stage2MinScore ?? 0.35;

  const stageDetails: Record<
    StageNumber,
    {
      title: string;
      models: { label: string; id: string }[];
      stats: { label: string; value: string }[];
      bullets: { key: string; content: ReactNode }[];
    }
  > = {
    1: {
      title: 'Vehicle Detection',
      models: [{ label: detShort, id: `${detFull} · OpenVINO CPU` }],
      stats: flow
        ? [
            { label: 'Frames Polled', value: formatNumber(flow.framesPolled) },
            { label: 'Vehicles Detected', value: formatNumber(flow.vehiclesDetected) },
            {
              label: 'Avg per Frame',
              value: (flow.vehiclesDetected / Math.max(1, flow.framesPolled)).toFixed(1),
            },
          ]
        : [],
      bullets: [
        {
          key: 'polling',
          content: (
            <>
              <strong>Polite camera polling:</strong> Monitors up to{' '}
              <code>{formatNumber(monitoredCams)}</code> <code>austin_metro</code> City of Austin
              — Transportation &amp; Public Works CCTV cameras (<code>b4k4-adkb</code>) via a
              pipelined <code>ready_at</code> queue (<code>≤ 750 req / 5 min</code>,{' '}
              <code>2.5 req/s</code>, <code>240s</code> per-camera floor, <code>ETag</code>/
              <code>Expires</code> caching, <code>429</code>/<code>5xx</code> circuit breakers,{' '}
              <code>60-min</code> placeholder and jittered stale-feed backoff after <code>6</code>{' '}
              unchanged frames, and SHA-256 frozen-frame dedup).
            </>
          ),
        },
        {
          key: 'detection',
          content: (
            <>
              <strong>Passenger car detection:</strong> Runs {detShort} (<code>{detFull}</code> via
              OpenVINO on CPU) at <code>{models?.detectorImgSz ?? 960}px</code> with confidence{' '}
              <code>≥ {models?.detectorConf ?? 0.25}</code> on COCO <code>car</code> detections
              only (trucks excluded).
            </>
          ),
        },
        {
          key: 'crops',
          content: (
            <>
              <strong>Crops &amp; lazy context:</strong> Discards boxes <code>&lt; 32px</code>{' '}
              wide/tall, saves a <code>25%</code>-padded vehicle crop, and lazily renders a{' '}
              <code>1280px</code> Set-of-Mark (SoM) intersection frame only for VLM-eligible crops
              (<code>heuristic ≥ 0.32</code> and <code>≥ 56px</code>).
            </>
          ),
        },
      ],
    },
    2: {
      title: 'Color & Lightbar Pre-Filter',
      models: [{ label: 'HSV/Lab Color', id: heurFull }],
      stats: flow
        ? [
            { label: 'Crops Saved', value: formatNumber(flow.candidatesSaved) },
            { label: 'Filtered Out', value: formatNumber(flow.stage1FilteredOut) },
            {
              label: 'Pass Rate',
              value: formatPct(flow.candidatesSaved / Math.max(1, flow.vehiclesDetected), 1),
            },
          ]
        : [],
      bullets: [
        {
          key: 'color',
          content: (
            <>
              <strong>Metallic gold scoring:</strong> Applies vectorized sRGB → HSV and approximate
              CIE <code>L*a*b*</code> scoring inside the inner vehicle body (<code>22–85%</code>{' '}
              height, <code>15–85%</code> width) to match Cybercab metallic champagne-gold paint.
            </>
          ),
        },
        {
          key: 'weighting',
          content: (
            <>
              <strong>Day vs. night weighting:</strong> Daytime weights gold tone (<code>76%</code>
              ), compact coupe aspect ratio (<code>14%</code>), and lightbar contrast (
              <code>10%</code>) while penalizing oversaturated yellow buses/construction vehicles;
              nighttime lowers the dark-gold floor (<code>40%</code>) and boosts aspect (
              <code>20%</code>), horizontal lightbar (<code>28%</code>), and red tail-glow (
              <code>12%</code>) cues.
            </>
          ),
        },
        {
          key: 'gates',
          content: (
            <>
              <strong>Save &amp; queue gates:</strong> Saves crops scoring <code>≥ 0.18</code>{' '}
              (plus a deterministic <code>2%</code> random negative sample for calibration). Only
              crops meeting both <code>heuristic ≥ 0.32</code> and <code>≥ 56px</code> enter Stage
              3; smaller or lower-scoring crops remain in Below Gate.
            </>
          ),
        },
      ],
    },
    3: {
      title: 'DINOv2 + VLM Screening',
      models: [
        { label: 'DINOv2 Stage-2', id: embFull },
        { label: vlmShort, id: vlmFull },
        { label: 'Gemini 3.8', id: 'gemini-3.8-flash' },
      ],
      stats: flow
        ? [
            { label: 'VLM Screened', value: formatNumber(flow.vlmScreened) },
            { label: 'Queued', value: formatNumber(flow.queuedForVlm) },
            { label: 'DINOv2 Filtered', value: formatNumber(flow.stage2Filtered ?? 0) },
            { label: 'Below Gate', value: formatNumber(flow.belowVlmGate) },
          ]
        : [],
      bullets: [
        {
          key: 'dinov2',
          content: (
            <>
              <strong>Active DINOv2 CPU gate:</strong> Scores eligible crops (
              <code>heuristic ≥ 0.32</code>, <code>≥ 56px</code>) with frozen{' '}
              <code>facebook/dinov2-small</code> embeddings + a class-balanced logistic regression
              head (<code>{embFull}</code>, <code>C=10</code>, <code>PR-AUC 0.94</code>), filtering
              lookalikes below <code>{stage2Min.toFixed(2)}</code> on CPU before calling Gemini (
              <code>95%</code> camera-disjoint recall, <code>66%</code> hard-negative filter rate).
            </>
          ),
        },
        {
          key: 'screener',
          content: (
            <>
              <strong>Primary dual-image screen:</strong> Evaluates up to <code>50</code>{' '}
              top-ranked cleared crops/cycle (<code>150</code> startup burst) using {vlmShort} (
              <code>{vlmFull}</code>) at <code>temp = 0.0</code> with Vertex AI context caching,
              passing both the padded crop and <code>1280px</code> SoM intersection frame alongside{' '}
              <code>{exemplars}</code> plate-blurred Austin CCTV few-shot exemplars and outputting
              structured cues plus <code>plate_boxes</code>.
            </>
          ),
        },
        {
          key: 'escalation',
          content: (
            <>
              <strong>Confirmation gate &amp; adversarial second pass:</strong> Every{' '}
              <code>confirmed_cybercab</code> must be <code>≥ 56px</code>, neither{' '}
              <code>blurry</code> nor <code>occluded</code>, and meet <code>≥ 95%</code> daytime /{' '}
              <code>≥ 98%</code> nighttime (or glare) confidence, then pass hostile{' '}
              <code>gemini-3.8-flash</code> adversarial review (retaining{' '}
              <code>min(screener, escalate)</code> confidence). Hits failing any check or escalation
              call are automatically demoted to Human Review.
            </>
          ),
        },
      ],
    },
    4: {
      title: 'Verdicts, Human Audit & Privacy',
      models: [{ label: 'Human Labels', id: 'labels/*.json' }],
      stats: flow
        ? [
            { label: 'True Positives', value: formatNumber(flow.confirmedCybercab) },
            { label: 'Human Review', value: formatNumber(flow.needsHumanReview) },
            { label: 'Unidentifiable', value: formatNumber(flow.unidentifiable) },
            { label: 'Rejected', value: formatNumber(flow.rejectedNotCybercab) },
          ]
        : [],
      bullets: [
        {
          key: 'positives',
          content: (
            <>
              <strong>True Positives:</strong> Sightings that cleared both {vlmShort} and{' '}
              <code>gemini-3.8-flash</code> adversarial review plus the strict confirmation gate (
              <code>≥ 56px</code>, clear/unoccluded, <code>≥ 95%</code> day / <code>≥ 98%</code>{' '}
              night).
            </>
          ),
        },
        {
          key: 'review',
          content: (
            <>
              <strong>Human Review:</strong> Combines borderline VLM verdicts with{' '}
              <code>confirmed_cybercab</code> candidates automatically demoted by the confirmation
              gate (sub-threshold confidence, blur/occlusion, <code>&lt; 56px</code>, or escalation
              error).
            </>
          ),
        },
        {
          key: 'audit',
          content: (
            <>
              <strong>Unidentifiable, Rejected &amp; Human Labels:</strong> Separates degraded
              frames (<code>unidentifiable</code>) from confirmed non-Cybercabs (
              <code>not_cybercab</code>). Ground-truth labels synced from GCS (
              <code>H: CYBERCAB</code>, <code>H: NEGATIVE</code>—merging legacy{' '}
              <code>tesla_other</code>/<code>waymo</code>—and <code>H: UNIDENT</code>) audit
              precision and retrain the Stage-2 DINOv2 classifier.
            </>
          ),
        },
        {
          key: 'privacy',
          content: (
            <>
              <strong>Public media redaction:</strong> Public endpoints serve only VLM-confirmed or
              human-verified Cybercab crops/context frames (other crops, raw frames, and seeds
              return <code>403</code>), with automatic server-side blurring of VLM-localized{' '}
              <code>plate_boxes</code> and bystanders.
            </>
          ),
        },
      ],
    },
  };

  return (
    <div className="panel sankey-panel">
      <div className="sankey-header">
        <div className="sankey-title-group">
          <span className="sankey-title">Data Pipeline Flow</span>
          {periodLabel && (
            <span className="sankey-period-pill mono">{periodLabel}</span>
          )}
          <span className="sankey-hint mono">
            {hoveredLink
              ? `${hoveredLink.label}: ${formatNumber(hoveredLink.count)} (${hoveredLink.pctOfParent})`
              : hoveredNode
                ? `${hoveredNode.label}: ${formatNumber(hoveredNode.count)} (${hoveredNode.pctText})`
                : 'Click any outcome or queue node to filter · click ? on a stage to learn more'}
          </span>
        </div>
      </div>

      <div className="sankey-scroll">
        {!geom ? (
          <div className="empty-state">Loading pipeline flow…</div>
        ) : (
          <svg
            className="sankey-svg"
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label="Sankey diagram of Stage 1 vehicle detection, Stage 2 color filter, Stage 3 VLM screening, and Stage 4 verdicts and human review"
          >
            {/* Standardized Stage Column Headers */}
            {geom.stageHeaders.map((sh) => (
              <g key={sh.title}>
                <text
                  x={sh.x - 10}
                  y={17}
                  textAnchor="middle"
                  fill="#b8c9e0"
                  fontSize="10.5"
                  fontWeight="700"
                  letterSpacing="0.06em"
                  fontFamily="JetBrains Mono, ui-monospace, monospace"
                >
                  {sh.title}
                </text>
                <g
                  className="sankey-help-btn"
                  role="button"
                  tabIndex={0}
                  aria-label={`Learn how Stage ${sh.stage} works`}
                  onClick={() => setOpenStage(sh.stage)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setOpenStage(sh.stage);
                    }
                  }}
                >
                  <title>{`How ${sh.title} works`}</title>
                  <circle cx={sh.x + 25} cy={13.5} r={13} fill="transparent" />
                  <circle
                    className="sankey-help-ring"
                    cx={sh.x + 25}
                    cy={13.5}
                    r={7.5}
                    fill="#111824"
                    stroke="#38506e"
                    strokeWidth="1.1"
                  />
                  <text
                    className="sankey-help-glyph"
                    x={sh.x + 25}
                    y={17}
                    textAnchor="middle"
                    fill="#94b0d1"
                    fontSize="9.5"
                    fontWeight="700"
                    fontFamily="JetBrains Mono, ui-monospace, monospace"
                  >
                    ?
                  </text>
                </g>
                <text
                  x={sh.x}
                  y={32}
                  textAnchor="middle"
                  fill="#6c819d"
                  fontSize="9.5"
                  fontFamily="Inter, system-ui, sans-serif"
                >
                  {sh.sub}
                </text>
              </g>
            ))}

            {/* Ribbons */}
            <g>
              {geom.links.map((link) => {
                const isSelected = Boolean(link.filterKey && activeFilter === link.filterKey);
                const isHovered =
                  hovered === link.id ||
                  hovered === link.sourceId ||
                  hovered === link.targetId;
                const dimmed = hovered !== null && !isHovered;
                return (
                  <path
                    key={link.id}
                    d={makeRibbonPath(link)}
                    fill={link.color}
                    fillOpacity={
                      link.count === 0
                        ? 0.05
                        : isSelected
                          ? 0.56
                          : isHovered
                            ? 0.52
                            : dimmed
                              ? 0.1
                              : 0.28
                    }
                    className={link.filterKey ? 'sankey-link clickable' : 'sankey-link'}
                    onMouseEnter={() => setHovered(link.id)}
                    onMouseLeave={() => setHovered(null)}
                    onClick={() => {
                      if (link.filterKey) onSelectFilter(link.filterKey);
                    }}
                  >
                    <title>{`${link.label}: ${formatNumber(link.count)} (${link.pctOfParent})`}</title>
                  </path>
                );
              })}
            </g>

            {/* Nodes */}
            <g>
              {geom.nodes.map((node) => {
                const isSelected = Boolean(node.filterKey && activeFilter === node.filterKey);
                const isHovered = hovered === node.id;
                const dimmed =
                  hovered !== null &&
                  !isHovered &&
                  !geom.links.some(
                    (l) =>
                      (l.id === hovered && (l.sourceId === node.id || l.targetId === node.id)) ||
                      (l.sourceId === hovered && l.targetId === node.id) ||
                      (l.targetId === hovered && l.sourceId === node.id)
                  );
                const midY = node.y + node.h / 2;

                return (
                  <g
                    key={node.id}
                    className={node.filterKey ? 'sankey-node clickable' : 'sankey-node'}
                    opacity={dimmed ? 0.45 : 1}
                    onMouseEnter={() => setHovered(node.id)}
                    onMouseLeave={() => setHovered(null)}
                    onClick={() => {
                      if (node.filterKey) {
                        onSelectFilter(isSelected ? 'all' : node.filterKey);
                      }
                    }}
                  >
                    <rect
                      x={node.x}
                      y={node.y}
                      width={BAR_W}
                      height={node.h}
                      rx={3}
                      fill={node.color}
                      stroke={isSelected || isHovered ? '#ffffff' : 'rgba(7,10,15,0.6)'}
                      strokeWidth={isSelected ? 2 : 1}
                    />

                    {node.labelSide === 'left' && (
                      <g>
                        <text
                          x={node.x - 12}
                          y={midY - 8}
                          textAnchor="end"
                          fill="#e5edf8"
                          fontSize="12.5"
                          fontWeight="700"
                          fontFamily="Inter, system-ui, sans-serif"
                        >
                          {node.label}
                        </text>
                        <text
                          x={node.x - 12}
                          y={midY + 9}
                          textAnchor="end"
                          fill={node.color}
                          fontSize="14"
                          fontWeight="700"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                        >
                          {formatNumber(node.count)}
                        </text>
                        <text
                          x={node.x - 12}
                          y={midY + 23}
                          textAnchor="end"
                          fill="#64748b"
                          fontSize="10"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                        >
                          {node.sublabel}
                        </text>
                      </g>
                    )}

                    {node.labelSide === 'top' && (
                      <g>
                        <text
                          x={node.x + BAR_W / 2}
                          y={node.y - 22}
                          textAnchor="middle"
                          fill="#e5edf8"
                          fontSize="11.5"
                          fontWeight="700"
                          fontFamily="Inter, system-ui, sans-serif"
                        >
                          {node.label}
                        </text>
                        <text
                          x={node.x + BAR_W / 2}
                          y={node.y - 8}
                          textAnchor="middle"
                          fill={node.color}
                          fontSize="10.5"
                          fontWeight="700"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                        >
                          {formatNumber(node.count)} ({node.pctText})
                        </text>
                      </g>
                    )}

                    {node.labelSide === 'right' && (
                      <g>
                        <text
                          x={node.x + BAR_W + 10}
                          y={midY - 3}
                          textAnchor="start"
                          fill="#e5edf8"
                          fontSize="11.5"
                          fontWeight="700"
                          fontFamily="Inter, system-ui, sans-serif"
                        >
                          {node.label}
                        </text>
                        <text
                          x={node.x + BAR_W + 10}
                          y={midY + 12}
                          textAnchor="start"
                          fill="#91a4be"
                          fontSize="10"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                        >
                          <tspan fill={node.color} fontWeight="700">
                            {formatNumber(node.count)}
                          </tspan>
                          {` · ${node.pctText}`}
                          {node.sublabel ? ` · ${node.sublabel}` : ''}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        )}
      </div>

      {openStage !== null && (() => {
        const detail = stageDetails[openStage];
        return (
          <div
            className="modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) setOpenStage(null);
            }}
            role="dialog"
            aria-modal="true"
            aria-label={`Stage ${openStage}: ${detail.title}`}
          >
            <div className="modal-card stage-modal-card">
              <div className="modal-header">
                <div className="inspector-title-wrap">
                  <span className="funnel-badge">STAGE {openStage}</span>
                  <span className="modal-title">{detail.title}</span>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => setOpenStage(null)}
                  aria-label="Close stage explanation"
                >
                  ✕
                </button>
              </div>

              <div className="modal-body modal-body-scroll">
                <div className="seg-group" role="tablist" aria-label="Pipeline stages">
                  {([1, 2, 3, 4] as StageNumber[]).map((st) => (
                    <button
                      key={st}
                      type="button"
                      role="tab"
                      aria-selected={openStage === st}
                      className={`btn btn-xs${openStage === st ? ' btn-toggle-on' : ''}`}
                      onClick={() => setOpenStage(st)}
                    >
                      Stage {st}
                    </button>
                  ))}
                </div>

                <div className="stage-modal-models">
                  {detail.models.map((m) => (
                    <span key={m.id} className="score-pill tone-cyan mono">
                      {m.label} <span className="text-muted">· {m.id}</span>
                    </span>
                  ))}
                </div>

                {detail.stats.length > 0 && (
                  <div className="stage-modal-stats">
                    {detail.stats.map((s) => (
                      <div key={s.label} className="stage-stat-pill">
                        <span className="stage-stat-val mono">{s.value}</span>
                        <span className="stage-stat-lbl">{s.label}</span>
                      </div>
                    ))}
                  </div>
                )}

                <ul className="stage-bullets">
                  {detail.bullets.map((b) => (
                    <li key={b.key}>{b.content}</li>
                  ))}
                </ul>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setOpenStage(null)}
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
