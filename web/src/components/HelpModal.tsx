import type { SummaryPayload } from '../types/osint';
import { abbreviateModel } from '../utils/format';

interface HelpModalProps {
  summary: SummaryPayload | null;
  onClose: () => void;
}

export function HelpModal({ summary, onClose }: HelpModalProps) {
  const models = summary?.models;
  const vlmFull = models?.vlmModel || 'gemini-3.5-flash-lite';
  const detFull = models?.detector || 'yolo11n.pt';
  const detShort = abbreviateModel(detFull);
  const embFull = models?.embeddingModel || 'stage2_dinov2_v1.joblib';
  const embShort = abbreviateModel(embFull);
  const exemplars = models?.exemplarsUsed ?? 7;

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="ML pipeline and model methodology"
    >
      <div className="modal-card modal-card-wide">
        <div className="modal-header">
          <div className="modal-title">Austin Cybercab Watch — ML Pipeline &amp; Privacy Reference</div>
          <button type="button" className="btn btn-ghost btn-xs" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body modal-body-scroll">
          <div className="info-callout">
            Live data sourced from the{' '}
            <strong>City of Austin — Austin Transportation and Public Works Department</strong>{' '}
            Open Data Portal (
            <a href="https://data.austintexas.gov/d/b4k4-adkb" target="_blank" rel="noreferrer">
              <code>b4k4-adkb</code>
            </a>{' '}
            / <code>cctv.austinmobility.io</code>) under the{' '}
            <a
              href="https://data.austintexas.gov/stories/s/ranj-cccq"
              target="_blank"
              rel="noreferrer"
            >
              City of Austin Open Data Terms of Use
            </a>
            . Independent research project — not affiliated with or endorsed by the City of Austin
            or Tesla; data provided as-is for informational purposes only.
          </div>

          <div className="help-list">
            <div className="help-row">
              <span className="help-badge">0</span>
              <div className="help-content">
                <div className="help-item-title">
                  Polite Ingestion — Spot GCE VM <span className="help-code">b4k4-adkb</span>
                </div>
                <div className="help-item-desc">
                  Runs on a dedicated Spot GCE VM covering the <code>austin_metro</code> geofence
                  (825 cameras, ~5-min target cadence / ~9-min full sweep). Protected by a{' '}
                  <code>≤ 750 req / 5 min</code> sliding-window ceiling (well under the City of
                  Austin 1,000 req/5min limit), a persistent <code>240s</code> per-camera
                  poll-interval guard surviving VM restarts, <code>ETag</code> /{' '}
                  <code>Expires</code> conditional HTTP headers, <code>429</code>/<code>5xx</code>{' '}
                  circuit breakers, and a 60-minute backoff for repeated offline placeholders. Raw
                  frames stay local on the VM (24h retention, then 2% random downsampling; never
                  uploaded raw to GCS).
                </div>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">S1</span>
              <div className="help-content">
                <div className="help-item-title">
                  {detShort} + HSV/Lab Gold Heuristic{' '}
                  <span className="help-code">{detFull}</span>
                </div>
                <div className="help-item-desc">
                  <strong>Detector ({detShort}):</strong> Runs <code>{detFull}</code> at{' '}
                  <code>{models?.detectorImgSz ?? 960}px</code> (<code>conf ≥ {models?.detectorConf ?? 0.25}</code>)
                  on COCO <code>car</code> and <code>truck</code> classes, discarding tiny detections
                  under <code>32px</code>. Saves a <code>25%</code>-padded crop plus a{' '}
                  <code>1280px</code> Set-of-Mark (SoM) full intersection context frame.
                  <br />
                  <strong>Heuristic (HSV/Lab):</strong> Vectorized sRGB→HSV and approximate CIE{' '}
                  <code>L*a*b*</code> scoring measures metallic champagne-gold fraction, aspect
                  ratio, oversaturated yellow-bus penalties (daytime), and horizontal lightbar /
                  red rear glow cues (nighttime). Crops with <code>heuristic ≥ 0.18</code> (plus{' '}
                  <code>2%</code> random negatives) are saved; <code>≥ 0.32</code> enter Stage 3
                  VLM screening.
                </div>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">S2</span>
              <div className="help-content">
                <div className="help-item-title">
                  {embShort} Embedding Classifier{' '}
                  <span className="help-code">{embFull}</span>
                </div>
                <div className="help-item-desc">
                  Frozen vision transformer image embeddings (<code>facebook/dinov2-small</code>)
                  paired with a class-balanced, Platt-calibrated <code>LogisticRegression</code>{' '}
                  head (<code>stage2_dinov2_v2.joblib</code>, trained on 142 human-labeled Austin
                  CCTV crops + 10 night seeds with camera-grouped splits). Actively gates the VLM
                  queue at <code>≥ 0.25</code> (<code>100%</code> held-out recall,{' '}
                  <code>57%</code> hard-negative filter rate) before Gemini screening.
                </div>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">S3</span>
              <div className="help-content">
                <div className="help-item-title">
                  2-Stage Adversarial VLM Cascade{' '}
                  <span className="help-code">{vlmFull} → gemini-3.8-flash</span>
                </div>
                <div className="help-item-desc">
                  Screens candidates with <code>{vlmFull}</code> at <code>temperature=0.0</code>{' '}
                  using <strong>{exemplars} plate-blurred Austin CCTV exemplars</strong>, passing
                  both crop and SoM context images. Positive candidates escalate to{' '}
                  <code>gemini-3.8-flash</code> for adversarial confirmation against lookalikes (
                  <strong>Model Y Juniper</strong>, <strong>Model 3</strong>,{' '}
                  <strong>Cybertruck</strong>, <strong>Waymo I-PACE</strong>, Prius/Ioniq 6). A
                  strict post-VLM confirmation gate requires <code>≥ 0.95</code> confidence
                  (daytime), <code>≥ 0.98</code> (night glare), crop dimension{' '}
                  <code>≥ 56px</code>, and excludes blurry or occluded crops.
                </div>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">P</span>
              <div className="help-content">
                <div className="help-item-title">
                  Privacy &amp; City of Austin Open Data Compliance
                </div>
                <div className="help-item-desc">
                  Vehicle-level classification only — no license plate reading (ALPR), facial
                  recognition, or re-identification. Public raw frame browsing (
                  <code>/api/media/raw/*</code>, <code>/api/frames</code>) and training seed image
                  endpoints (<code>/api/media/seed/*</code>) are disabled (<code>403</code>). Public
                  crop and SoM context routes serve <strong>confirmed Cybercab sightings only</strong>{' '}
                  with automatic server-side plate-region and bystander-background blurring.
                </div>
              </div>
            </div>
          </div>

          <div className="help-abbrev-grid mono">
            <span><strong>{detShort}</strong> = {detFull}</span>
            <span><strong>HSV/Lab Color</strong> = {models?.heuristic || 'hsv-lab-gold-v1'}</span>
            <span><strong>{embShort}</strong> = {embFull}</span>
            <span><strong>VLM</strong> = {vlmFull} → gemini-3.8-flash</span>
          </div>

          <div className="help-shortcuts">
            <span><kbd>1</kbd> Pipeline</span>
            <span><kbd>2</kbd> Map</span>
            <span><kbd>←</kbd> <kbd>→</kbd> Browse</span>
            <span><kbd>Esc</kbd> Close</span>
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
