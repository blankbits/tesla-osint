import type { ReactNode } from 'react';
import type { SummaryPayload } from '../types/osint';
import { abbreviateModel, formatNumber } from '../utils/format';

export type PipelineStageNumber = 1 | 2 | 3 | 4;

export interface PipelineStageBullet {
  key: string;
  content: ReactNode;
}

export interface PipelineStageHelp {
  stage: PipelineStageNumber;
  badge: string;
  title: string;
  codeSummary: string;
  models: { label: string; id: string }[];
  bullets: PipelineStageBullet[];
}

export interface PipelineHelpParams {
  models?: SummaryPayload['models'];
  frames?: SummaryPayload['frames'];
  stage2MinScore?: number;
}

/**
 * Single source of truth for the 4 pipeline stage help descriptions rendered identically
 * in both the top-right Methodology modal (`HelpModal`) and each Sankey stage `?` modal
 * (`PipelineSankey`).
 */
export function buildPipelineStages({
  models,
  frames,
  stage2MinScore,
}: PipelineHelpParams): Record<PipelineStageNumber, PipelineStageHelp> {
  const detFull = models?.detector || 'yolo11n.pt';
  const detShort = abbreviateModel(detFull);
  const imgSz = models?.detectorImgSz ?? 960;
  const detConf = models?.detectorConf ?? 0.25;
  const heurFull = models?.heuristic || 'hsv-lab-gold-v1';
  const embFull = models?.embeddingModel || 'stage2_dinov2_v3.joblib';
  const vlmFull = models?.vlmModel || 'gemini-3.5-flash-lite';
  const vlmShort = abbreviateModel(vlmFull);
  const exemplars = models?.exemplarsUsed ?? 10;
  const monitoredCams = frames?.monitoredCameras ?? 825;
  const stage2Min = stage2MinScore ?? 0.35;

  return {
    1: {
      stage: 1,
      badge: 'S1',
      title: 'Ingestion & Vehicle Detection',
      codeSummary: `Spot GCE VM · ${detFull} (OpenVINO)`,
      models: [
        { label: 'Spot GCE VM', id: 'austin_metro · ~5 min sweep' },
        { label: detShort, id: `${detFull} · OpenVINO CPU` },
      ],
      bullets: [
        {
          key: 'polling',
          content: (
            <>
              <strong>Polite camera polling:</strong> Monitors{' '}
              <code>{formatNumber(monitoredCams)}</code> Austin CCTV feeds via a pipelined{' '}
              <code>ready_at</code> queue capped at <code>≤ 750 req / 5 min</code> (under
              Austin&apos;s 1,000 limit), with <code>ETag</code>/<code>Expires</code> caching, a{' '}
              <code>240s</code> per-camera floor, <code>429</code>/<code>5xx</code> circuit
              breakers, <code>60-min</code> offline/stale backoff, and SHA-256 frame dedup.
            </>
          ),
        },
        {
          key: 'retention',
          content: (
            <>
              <strong>Local-only retention:</strong> Raw frames stay on the VM for{' '}
              <code>24h</code> (hit frames archived privately; <code>2%</code> of other frames
              sampled, <code>98%</code> pruned with an <code>85%</code> disk guard), and rejected
              crops are pruned after <code>48h</code>.
            </>
          ),
        },
        {
          key: 'detection',
          content: (
            <>
              <strong>Car detection &amp; lazy context:</strong> Runs <code>{detFull}</code>{' '}
              (OpenVINO CPU, <code>{imgSz}px</code>, <code>conf ≥ {detConf}</code>) on passenger
              cars (<code>COCO car</code>, <code>≥ 32px</code>). Extracts <code>25%</code>-padded
              crops and lazily renders <code>1280px</code> Set-of-Mark intersection frames only for
              VLM-eligible candidates (<code>≥ 0.32</code>, <code>≥ 56px</code>).
            </>
          ),
        },
      ],
    },
    2: {
      stage: 2,
      badge: 'S2',
      title: 'Color & Lightbar Pre-Filter',
      codeSummary: heurFull,
      models: [{ label: 'HSV/Lab Color', id: heurFull }],
      bullets: [
        {
          key: 'color',
          content: (
            <>
              <strong>Champagne-gold scoring:</strong> Runs vectorized HSV and CIE{' '}
              <code>L*a*b*</code> color matching on the inner vehicle body (<code>22–85%</code> H,{' '}
              <code>15–85%</code> W) to isolate the Cybercab&apos;s metallic gold finish.
            </>
          ),
        },
        {
          key: 'weighting',
          content: (
            <>
              <strong>Day vs. night heuristics:</strong> Daytime prioritizes gold paint (
              <code>76%</code>), compact coupe proportions (<code>14%</code>), and lightbar
              contrast (<code>10%</code>) while penalizing yellow buses/construction vehicles;
              nighttime emphasizes horizontal lightbars (<code>28%</code>) and red tail-glow (
              <code>12%</code>) alongside dark gold (<code>40%</code>).
            </>
          ),
        },
        {
          key: 'gates',
          content: (
            <>
              <strong>Save &amp; Stage-3 gates:</strong> Saves crops scoring <code>≥ 0.18</code>{' '}
              (plus a <code>2%</code> random negative sample for calibration). Only crops meeting
              both <code>≥ 0.32</code> and <code>≥ 56px</code> advance to Stage 3; the rest stay in
              Below Gate.
            </>
          ),
        },
      ],
    },
    3: {
      stage: 3,
      badge: 'S3',
      title: 'DINOv2 + VLM Screening',
      codeSummary: `${embFull} · ${vlmFull} → gemini-3.8-flash`,
      models: [
        { label: 'DINOv2 Stage-2', id: embFull },
        { label: vlmShort, id: vlmFull },
        { label: 'Gemini 3.8', id: 'gemini-3.8-flash' },
      ],
      bullets: [
        {
          key: 'dinov2',
          content: (
            <>
              <strong>DINOv2 CPU lookalike gate:</strong> Frozen{' '}
              <code>facebook/dinov2-small</code> embeddings + a class-balanced logistic regression
              head (<code>{embFull}</code>, <code>C=10</code>, trained on 242 labeled Austin crops +
              10 night seeds, <code>PR-AUC 0.94</code>) filter lookalikes below{' '}
              <code>{stage2Min.toFixed(2)}</code> before calling Gemini (<code>95%</code>{' '}
              camera-disjoint recall, <code>66%</code> hard-negative filter rate).
            </>
          ),
        },
        {
          key: 'screener',
          content: (
            <>
              <strong>Primary dual-image VLM screen:</strong> Reviews up to <code>50</code>{' '}
              top-ranked cleared crops/cycle (<code>150</code> startup burst) with{' '}
              <code>{vlmFull}</code> at <code>temp = 0.0</code> using Vertex AI context caching and{' '}
              <code>{exemplars}</code> plate-blurred Austin CCTV exemplars, outputting structured
              cues and <code>plate_boxes</code>.
            </>
          ),
        },
        {
          key: 'escalation',
          content: (
            <>
              <strong>Adversarial confirmation &amp; gate:</strong> Confirmed hits escalate to{' '}
              <code>gemini-3.8-flash</code> to disprove lookalikes (Model Y Juniper, Model 3,
              Cybertruck, Waymo, Prius/Ioniq 6). Final confirmation requires <code>≥ 56px</code>,
              clear/unoccluded framing, and <code>≥ 95%</code> day / <code>≥ 98%</code> night
              confidence (<code>min</code> of both scores); any failure or error demotes to Human
              Review.
            </>
          ),
        },
      ],
    },
    4: {
      stage: 4,
      badge: 'S4',
      title: 'Verdicts & Human Audit',
      codeSummary: 'labels/*.json',
      models: [{ label: 'Human Labels', id: 'labels/*.json' }],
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
              <strong>Human Review:</strong> Combines borderline VLM verdicts with confirmed hits
              automatically demoted by the confirmation gate (low confidence, blur/occlusion,{' '}
              <code>&lt; 56px</code>, or escalation error).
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
              <code>H: CYBERCAB</code>, <code>H: NEGATIVE</code>, <code>H: UNIDENT</code>) audit
              precision and retrain the DINOv2 classifier.
            </>
          ),
        },
      ],
    },
  };
}
