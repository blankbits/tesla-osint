import { useEffect } from 'react';
import type { SummaryPayload } from '../types/osint';
import { abbreviateModel, formatNumber } from '../utils/format';
import { buildPipelineStages, type PipelineStageNumber } from './pipelineHelpContent';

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
  const stage2MinScore = summary?.pipelineFlow?.stage2MinScore ?? 0.35;
  const catalogCams = summary?.frames.catalogCameras ?? 826;
  const activeCams = summary?.frames.distinctCameras ?? 614;
  const stages = buildPipelineStages({
    models: summary?.models,
    frames: summary?.frames,
    stage2MinScore,
  });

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
              Automated 4-stage computer-vision pipeline that monitors public City of Austin traffic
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
              <span className="help-spec-sub">OpenVINO CPU · COCO car</span>
            </div>
            <div className="help-spec-card">
              <span className="help-spec-label">Stage 2 · Color</span>
              <span className="help-spec-value">HSV / Lab</span>
              <span className="help-spec-sub">Gold &amp; lightbar pre-filter</span>
            </div>
            <div className="help-spec-card">
              <span className="help-spec-label">Stage 3 · Screen</span>
              <span className="help-spec-value">DINOv2 + VLM</span>
              <span className="help-spec-sub">
                {vlmShort} → Gemini 3.8
              </span>
            </div>
          </div>

          {/* Scannable Stage Cards (shared verbatim with Sankey stage ? modals) */}
          <div className="help-list">
            {([1, 2, 3, 4] as PipelineStageNumber[]).map((num) => {
              const stage = stages[num];
              return (
                <div key={stage.badge} className="help-row">
                  <span className="help-badge">{stage.badge}</span>
                  <div className="help-content">
                    <div className="help-item-title">
                      {stage.title} <span className="help-code">{stage.codeSummary}</span>
                    </div>
                    <ul className="help-bullets">
                      {stage.bullets.map((b) => (
                        <li key={b.key}>{b.content}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              );
            })}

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
                    <strong>Redacted public media:</strong> Public endpoints serve only confirmed
                    or human-verified Cybercabs (other crops, raw frames, and seeds return{' '}
                    <code>403</code>), with automatic server-side blurring of VLM-localized{' '}
                    <code>plate_boxes</code> and bystanders.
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
