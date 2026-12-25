import { useEffect } from 'react';
import type { SummaryPayload } from '../types/osint';
import { abbreviateModel, formatNumber } from '../utils/format';

interface HelpModalProps {
  summary: SummaryPayload | null;
  onClose: () => void;
}

export function HelpModal({ summary, onClose }: HelpModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const models = summary?.models;
  const vlmFull = models?.vlmModel || 'gemini-3.5-flash-lite';
  const vlmShort = abbreviateModel(vlmFull);
  const detFull = models?.detector || 'yolo11n.pt';
  const detShort = abbreviateModel(detFull);
  const imgSz = models?.detectorImgSz ?? 960;
  const detConf = models?.detectorConf ?? 0.25;
  const embFull = models?.embeddingModel || 'stage2_dinov2_v3.joblib';
  const stage2MinScore = summary?.pipelineFlow?.stage2MinScore ?? 0.35;
  const exemplars = models?.exemplarsUsed ?? 10;
  const catalogCams = summary?.frames.catalogCameras ?? 826;
  const activeCams = summary?.frames.distinctCameras ?? 614;

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="ML pipeline and methodology reference"
    >
      <div className="modal-card modal-card-wide">
        <div className="modal-header">
          <div className="modal-title">How It Works — Methodology &amp; Data Sources</div>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={onClose}
            aria-label="Close methodology modal"
          >
            ✕
          </button>
        </div>

        <div className="modal-body modal-body-scroll">
          {/* Executive Summary & Data Source */}
          <div className="help-summary-card">
            <p className="help-summary-lead">
              Automated 3-stage computer-vision cascade that monitors public City of Austin traffic
              cameras to surface high-confidence <strong>Tesla Cybercab</strong> sightings while
              filtering out lookalikes and protecting bystander privacy.
            </p>
            <div className="help-source-row">
              <span className="help-source-label">Data source:</span>
              <span>
                <strong>City of Austin — Transportation &amp; Public Works</strong>
              </span>
              <span className="help-source-links">
                <a
                  className="help-link"
                  href="https://data.austintexas.gov/d/b4k4-adkb"
                  target="_blank"
                  rel="noreferrer"
                >
                  Traffic Cameras Dataset (b4k4-adkb) ↗
                </a>
                <a
                  className="help-link"
                  href="https://data.austintexas.gov/stories/s/ranj-cccq"
                  target="_blank"
                  rel="noreferrer"
                >
                  Open Data Terms of Use ↗
                </a>
              </span>
            </div>
            <p className="help-disclaimer">
              Independent research project — not affiliated with or endorsed by the City of Austin
              or Tesla. Data is provided as-is for informational purposes only.
            </p>
          </div>

          {/* At-a-Glance Spec Strip */}
          <div className="help-spec-grid">
            <div className="help-spec-card">
              <span className="help-spec-label">Coverage</span>
              <span className="help-spec-value">{formatNumber(catalogCams)} cams</span>
              <span className="help-spec-sub">
                {formatNumber(activeCams)} active · ~5 min full sweep
              </span>
            </div>
            <div className="help-spec-card">
              <span className="help-spec-label">Stage 1 · Detect</span>
              <span className="help-spec-value">{detShort}</span>
              <span className="help-spec-sub">HSV/Lab gold color gate</span>
            </div>
            <div className="help-spec-card">
              <span className="help-spec-label">Stage 2 · Filter</span>
              <span className="help-spec-value">DINOv2</span>
              <span className="help-spec-sub">
                Small + LogReg (≥ {stage2MinScore.toFixed(2)})
              </span>
            </div>
            <div className="help-spec-card">
              <span className="help-spec-label">Stage 3 · Verify</span>
              <span className="help-spec-value">{vlmShort}</span>
              <span className="help-spec-sub">→ Gemini 3.8 adversarial</span>
            </div>
          </div>

          {/* Scannable Stage Cards */}
          <div className="help-list">
            <div className="help-row">
              <span className="help-badge">0</span>
              <div className="help-content">
                <div className="help-item-title">
                  Polite Ingestion <span className="help-code">Spot GCE VM</span>
                </div>
                <ul className="help-bullets">
                  <li>
                    <strong>Rate-limited polling:</strong> Pipelined <code>ready_at</code> queue
                    capped at <code>≤ 750 req / 5 min</code> (below Austin&apos;s 1,000 limit) using{' '}
                    <code>ETag</code>/<code>Expires</code> caching, a <code>240s</code> per-camera
                    floor, <code>429</code>/<code>5xx</code> circuit breakers, <code>60-min</code>{' '}
                    offline placeholder backoff, jittered <code>~60-min</code> stale-feed backoff
                    (after <code>6</code> unchanged frames), and SHA-256 frozen-frame dedup.
                  </li>
                  <li>
                    <strong>Local-only retention:</strong> Raw frames stay local for{' '}
                    <code>24h</code> on the VM (protected hit frames archived privately;{' '}
                    <code>2%</code> of other frames sampled, <code>98%</code> pruned with an{' '}
                    <code>85%</code> disk high-water guard), and rejected/below-gate crops are
                    pruned locally after <code>48h</code>.
                  </li>
                </ul>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">S1</span>
              <div className="help-content">
                <div className="help-item-title">
                  Detection &amp; Color Gate <span className="help-code">{detFull} · HSV/Lab</span>
                </div>
                <ul className="help-bullets">
                  <li>
                    <strong>Vehicle crops:</strong> Runs <code>{detFull}</code> (OpenVINO CPU) at{' '}
                    <code>{imgSz}px</code> (<code>conf ≥ {detConf}</code>) on passenger cars (
                    <code>COCO car</code>, <code>≥ 32px</code>). Saves a 25%-padded crop for{' '}
                    <code>≥ 0.18</code> hits (plus a <code>2%</code> negative sample), and lazily
                    generates a <code>1280px</code> Set-of-Mark intersection frame only for
                    VLM-eligible crops (<code>≥ 0.32</code>, <code>≥ 56px</code>).
                  </li>
                  <li>
                    <strong>Color &amp; lighting filter:</strong> Scores champagne-gold HSV / CIE{' '}
                    <code>L*a*b*</code> tone, aspect ratio, yellow bus/taxi penalties (day), and
                    lightbar/tail-glow cues (night). Saves <code>≥ 0.18</code>; queues{' '}
                    <code>≥ 0.32</code> (<code>≥ 56px</code>).
                  </li>
                </ul>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">S2</span>
              <div className="help-content">
                <div className="help-item-title">
                  Visual Embedding Filter{' '}
                  <span className="help-code">facebook/dinov2-small · {embFull}</span>
                </div>
                <ul className="help-bullets">
                  <li>
                    <strong>CPU lookalike pruning:</strong> Frozen DINOv2 embeddings paired with a
                    class-balanced logistic regression head (<code>{embFull}</code>,{' '}
                    <code>C=10</code>, trained on camera-grouped splits of 242 human-labeled Austin
                    CCTV crops + 10 night seeds, <code>PR-AUC 0.94</code>).
                  </li>
                  <li>
                    <strong>VLM gating:</strong> Filters clear lookalikes below{' '}
                    <code>{stage2MinScore.toFixed(2)}</code> before calling Gemini (<code>95%</code>{' '}
                    camera-disjoint recall, <code>66%</code> hard-negative filter rate).
                  </li>
                </ul>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">S3</span>
              <div className="help-content">
                <div className="help-item-title">
                  Two-Stage VLM Verification{' '}
                  <span className="help-code">{vlmFull} → gemini-3.8-flash</span>
                </div>
                <ul className="help-bullets">
                  <li>
                    <strong>Primary screen:</strong> Evaluates crop + intersection context at{' '}
                    <code>temp = 0.0</code> with Vertex AI context caching against{' '}
                    <strong>{exemplars} plate-blurred</strong> Austin CCTV few-shot exemplars,
                    returning structured cues and localized <code>plate_boxes</code> for redaction.
                  </li>
                  <li>
                    <strong>Adversarial confirmation:</strong> Positives escalate to{' '}
                    <code>gemini-3.8-flash</code> to reject lookalikes (Model Y Juniper, Model 3,
                    Cybertruck, Waymo, Prius/Ioniq 6). Confirmation requires <code>≥ 56px</code>,
                    clear/unoccluded framing, and <code>≥ 95%</code> day / <code>≥ 98%</code> night
                    confidence; failures automatically demote to Human Review.
                  </li>
                </ul>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">P</span>
              <div className="help-content">
                <div className="help-item-title">Privacy &amp; Compliance</div>
                <ul className="help-bullets">
                  <li>
                    <strong>Vehicle-level only:</strong> No license-plate reading (ALPR), facial
                    recognition, or vehicle tracking / re-identification.
                  </li>
                  <li>
                    <strong>Redacted public media:</strong> Raw frame and seed routes return{' '}
                    <code>403</code>. Public images are restricted to confirmed or human-verified
                    Cybercabs with automatic server-side VLM-localized plate-box and bystander
                    blurring.
                  </li>
                </ul>
              </div>
            </div>
          </div>

          <div className="help-shortcuts">
            <span>
              <kbd>1</kbd> Pipeline
            </span>
            <span>
              <kbd>2</kbd> Map
            </span>
            <span>
              <kbd>←</kbd> <kbd>→</kbd> Browse
            </span>
            <span>
              <kbd>Esc</kbd> Close
            </span>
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
