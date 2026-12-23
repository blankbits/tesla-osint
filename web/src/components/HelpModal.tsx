import type { SummaryPayload } from '../types/osint';
import { abbreviateModel } from '../utils/format';

interface HelpModalProps {
  summary: SummaryPayload | null;
  onClose: () => void;
}

export function HelpModal({ summary, onClose }: HelpModalProps) {
  const models = summary?.models;
  const vlmFull = models?.vlmModel || 'gemini-3.5-flash-lite';
  const vlmShort = abbreviateModel(vlmFull);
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
          <div className="modal-title">Austin Cybercab Watch — ML Pipeline &amp; Model Reference</div>
          <button type="button" className="btn btn-ghost btn-xs" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body modal-body-scroll">
          <div className="info-callout">
            Every frame, bounding box, score, and map point comes live from the{' '}
            <strong>City of Austin Transportation &amp; Public Works</strong> Open Data Portal (
            <code>b4k4-adkb</code> / <code>cctv.austinmobility.io</code>). Vehicle-level detection
            only — no license plate reading (ALPR) or facial recognition.
          </div>

          <div className="help-list">
            <div className="help-row">
              <span className="help-badge">0</span>
              <div className="help-content">
                <div className="help-item-title">
                  Polite Ingestion <span className="help-code">b4k4-adkb</span>
                </div>
                <div className="help-item-desc">
                  Polls up to 210 cameras in the <code>downtown_core</code> geofence sorted by
                  proximity to Congress Ave &amp; 6th St. Hard-capped at{' '}
                  <code>≤ 750 req / 5 min</code> (well under the City of Austin 1,000 req/5min
                  limit), honoring <code>ETag</code> / <code>Expires</code> conditional HTTP
                  headers, backing off on <code>429</code>/<code>5xx</code>, and filtering static{' '}
                  <code>unavailable.jpg</code> placeholders and frozen frames via SHA-256.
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
                  <code>{models?.detectorImgSz ?? 1280}px</code> (<code>conf ≥ {models?.detectorConf ?? 0.25}</code>)
                  on COCO <code>car</code> and <code>truck</code> classes, discarding tiny detections
                  under <code>32px</code>. For each retained vehicle it saves a{' '}
                  <code>25%</code>-padded crop plus a <code>1280px</code> Set-of-Mark (SoM) full
                  intersection frame with a magenta target box.
                  <br />
                  <strong>Heuristic (HSV/Lab):</strong> Vectorized sRGB→HSV and approximate CIE{' '}
                  <code>L*a*b*</code> scoring over the inner body box measures metallic
                  champagne-gold fraction, aspect ratio, oversaturated yellow-bus penalties
                  (daytime), and horizontal lightbar / red rear glow cues (nighttime). Crops with{' '}
                  <code>heuristic ≥ 0.18</code> (plus <code>2%</code> random negatives) are saved;{' '}
                  <code>≥ 0.28</code> enter Stage 3 screening.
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
                  Frozen vision transformer image embeddings (<code>DINOv2</code> or{' '}
                  <code>SigLIP2</code>) paired with a class-balanced, Platt-calibrated{' '}
                  <code>LogisticRegression</code> head trained on human-labeled Austin CCTV crops.
                  Validation and test splits are strictly grouped by <code>camera_id</code> so zero
                  intersections leak across splits. Displays <code>NOT SCORED</code> for candidates
                  processed before Stage 2 inference runs.
                </div>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">S3</span>
              <div className="help-content">
                <div className="help-item-title">
                  {vlmShort} Dual-Image VLM Verifier{' '}
                  <span className="help-code">{vlmFull}</span>
                </div>
                <div className="help-item-desc">
                  Screens the top unverified candidates each cycle at <code>temperature=0.0</code>{' '}
                  with <strong>{exemplars} real Austin CCTV few-shot exemplars</strong> (daytime
                  and nighttime confirmed Cybercabs plus hard negatives), passing <em>both</em> the
                  vehicle crop and full SoM intersection frame. Enforces an{' '}
                  <strong>observe-then-decide</strong> JSON schema: extracts{' '}
                  <code>observed_cues</code> and writes a <code>confuser_check</code> explicitly
                  comparing against <strong>Model Y Juniper</strong>, <strong>Model 3</strong>,{' '}
                  <strong>Cybertruck</strong>, <strong>Waymo I-PACE</strong> (roof LiDAR dome), and
                  Prius/Ioniq 6 lookalikes before emitting <code>image_quality</code>,{' '}
                  <code>verdict</code>, and <code>confidence</code>.
                </div>
              </div>
            </div>

            <div className="help-row">
              <span className="help-badge">H</span>
              <div className="help-content">
                <div className="help-item-title">
                  Human Ground Truth <span className="help-code">labels/*.json</span>
                </div>
                <div className="help-item-desc">
                  Manual review labels (<code>tesla_cybercab</code>, <code>hard_negative</code>,{' '}
                  <code>waymo</code>, <code>unidentifiable</code>) are merged live onto candidate
                  records as ground-truth badges (<code>H: CYBERCAB</code>, etc.) to audit Stage 3
                  precision and calibrate Stage 2.
                </div>
              </div>
            </div>
          </div>

          <div className="help-abbrev-grid mono">
            <span><strong>YOLO11n</strong> = {detFull}</span>
            <span><strong>HSV/Lab</strong> = {models?.heuristic || 'hsv-lab-gold-v1'}</span>
            <span><strong>DINOv2</strong> = {embFull}</span>
            <span><strong>{vlmShort}</strong> = {vlmFull}</span>
          </div>

          <div className="help-shortcuts">
            <span><kbd>1</kbd> Chronological</span>
            <span><kbd>2</kbd> Map</span>
            <span><kbd>3</kbd> Pipeline</span>
            <span><kbd>←</kbd> <kbd>→</kbd> Browse</span>
            <span><kbd>B</kbd> Toggle BBox</span>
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
