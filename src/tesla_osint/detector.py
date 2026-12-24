"""Stage-1 vehicle detector, padded cropper, Set-of-Mark context generator, and gold heuristic."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

from tesla_osint.config import Settings
from tesla_osint.storage import StateStore, upload_batch_if_configured

# COCO class IDs used by stock YOLO11 weights
COCO_CAR_ID = 2
COCO_TRUCK_ID = 7


@dataclass(slots=True)
class DetectionBox:
    x1: float
    y1: float
    x2: float
    y2: float
    conf: float
    class_id: int


def compute_padded_crop_box(
    box: tuple[float, float, float, float],
    image_size: tuple[int, int],
    pad_ratio: float = 0.25,
) -> tuple[int, int, int, int]:
    """Expand bounding box by pad_ratio on each side, clamped to image dimensions."""
    x1, y1, x2, y2 = box
    img_w, img_h = image_size
    bw = max(1.0, x2 - x1)
    bh = max(1.0, y2 - y1)
    px = bw * pad_ratio
    py = bh * pad_ratio
    cx1 = max(0, int(round(x1 - px)))
    cy1 = max(0, int(round(y1 - py)))
    cx2 = min(img_w, int(round(x2 + px)))
    cy2 = min(img_h, int(round(y2 + py)))
    return cx1, cy1, cx2, cy2


def make_som_context(
    img: Image.Image,
    box: tuple[float, float, float, float],
    label: str = "CANDIDATE",
    max_width: int = 1280,
) -> Image.Image:
    """Create a resized Set-of-Mark context image highlighting the candidate vehicle."""
    w, h = img.size
    scale = min(1.0, max_width / float(w)) if w > 0 else 1.0
    out = img.resize((int(round(w * scale)), int(round(h * scale))), Image.Resampling.LANCZOS)
    out = out.convert("RGB")
    draw = ImageDraw.Draw(out)

    x1, y1, x2, y2 = (v * scale for v in box)
    stroke = max(2, int(round(3 * scale))) if scale < 1.0 else 3
    draw.rectangle((x1, y1, x2, y2), outline=(255, 0, 200), width=stroke)

    font = ImageFont.load_default()
    text_y = max(2, int(y1) - 16)
    text_bbox = draw.textbbox((int(x1), text_y), label, font=font)
    pad = 2
    draw.rectangle(
        (text_bbox[0] - pad, text_bbox[1] - pad, text_bbox[2] + pad, text_bbox[3] + pad),
        fill=(255, 0, 200),
    )
    draw.text((int(x1), text_y), label, fill=(255, 255, 255), font=font)
    return out


def _rgb_to_hsv_np(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Vectorized RGB (0..1 float32) -> HSV (H in [0, 360), S/V in [0, 1])."""
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    cmax = np.maximum(np.maximum(r, g), b)
    cmin = np.minimum(np.minimum(r, g), b)
    delta = cmax - cmin

    h = np.zeros_like(cmax)
    nonzero = delta > 1e-6

    r_mask = nonzero & (cmax == r)
    g_mask = nonzero & (cmax == g)
    b_mask = nonzero & (cmax == b)
    h[r_mask] = (60.0 * (((g[r_mask] - b[r_mask]) / delta[r_mask]) % 6.0))
    h[g_mask] = 60.0 * (((b[g_mask] - r[g_mask]) / delta[g_mask]) + 2.0)
    h[b_mask] = 60.0 * (((r[b_mask] - g[b_mask]) / delta[b_mask]) + 4.0)

    s = np.where(cmax > 1e-6, delta / np.maximum(cmax, 1e-6), 0.0)
    v = cmax
    return h, s, v


def _rgb_to_approx_lab_ab(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Approximate CIE L*, a*, b* from sRGB (0..1 float32) for metallic champagne scoring."""
    # Gamma decode (sRGB -> linear)
    lin = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    x = 0.4124564 * lin[..., 0] + 0.3575761 * lin[..., 1] + 0.1804375 * lin[..., 2]
    y = 0.2126729 * lin[..., 0] + 0.7151522 * lin[..., 1] + 0.0721750 * lin[..., 2]
    z = 0.0193339 * lin[..., 0] + 0.1191920 * lin[..., 1] + 0.9503041 * lin[..., 2]

    # D65 white point
    x /= 0.95047
    z /= 1.08883

    eps = 216.0 / 24389.0
    kappa = 24389.0 / 27.0

    def _f(t: np.ndarray) -> np.ndarray:
        return np.where(t > eps, np.cbrt(np.maximum(t, 0.0)), (kappa * t + 16.0) / 116.0)

    fx, fy, fz = _f(x), _f(y), _f(z)
    l_star = 116.0 * fy - 16.0
    a_star = 500.0 * (fx - fy)
    b_star = 200.0 * (fy - fz)
    return l_star, a_star, b_star


def score_cybercab_heuristic(
    crop: Image.Image,
    is_daytime: bool = True,
) -> tuple[float, dict[str, Any]]:
    """Score a vehicle crop on Day-1 Cybercab visual heuristics (0.0 - 1.0).

    Targets:
      - Metallic gold / champagne / warm tan paint (moderate saturation, warm hue,
        positive CIE b* without neon orange/yellow taxi intensity).
      - Compact coupe/fastback bounding-box proportions.
      - Subtle horizontal light-bar contrast band at night.
    """
    arr = np.asarray(crop.convert("RGB"), dtype=np.float32) / 255.0
    h_px, w_px = arr.shape[:2]
    if h_px < 4 or w_px < 4:
        return 0.0, {"reason": "too_small"}

    # Focus on inner vehicle body region (trim outer road border & top glass/sky strip)
    y0 = int(h_px * 0.22)
    y1 = max(y0 + 1, int(h_px * 0.85))
    x0 = int(w_px * 0.15)
    x1 = max(x0 + 1, int(w_px * 0.85))
    body = arr[y0:y1, x0:x1]

    hue, sat, val = _rgb_to_hsv_np(body)
    l_star, a_star, b_star = _rgb_to_approx_lab_ab(body)

    # Metallic gold/champagne HSV + Lab masks (relaxed dark-gold floor at night under streetlamps)
    if is_daytime:
        gold_hsv = (
            (hue >= 28.0)
            & (hue <= 56.0)
            & (sat >= 0.14)
            & (sat <= 0.62)
            & (val >= 0.30)
            & (val <= 0.94)
        )
        gold_lab = (
            (l_star >= 35.0)
            & (l_star <= 88.0)
            & (a_star >= -6.0)
            & (a_star <= 18.0)
            & (b_star >= 10.0)
            & (b_star <= 48.0)
        )
        # Exclude overly saturated yellow (school buses, construction vehicles) in daylight only;
        # keep hue >= 36 so red-orange taillight glow doesn't falsely trigger this penalty.
        oversat = (sat > 0.70) & (hue >= 36.0) & (hue <= 60.0) & (val > 0.60)
    else:
        gold_hsv = (
            (hue >= 24.0)
            & (hue <= 60.0)
            & (sat >= 0.10)
            & (sat <= 0.68)
            & (val >= 0.16)
            & (val <= 0.94)
        )
        gold_lab = (
            (l_star >= 20.0)
            & (l_star <= 88.0)
            & (a_star >= -8.0)
            & (a_star <= 22.0)
            & (b_star >= 8.0)
            & (b_star <= 52.0)
        )
        oversat = np.zeros_like(gold_hsv, dtype=bool)

    gold_frac = float(np.mean(gold_hsv & gold_lab))
    hsv_only_frac = float(np.mean(gold_hsv))
    oversat_frac = float(np.mean(oversat))

    # Mean warm color score normalized smoothly around 25%+ body coverage
    color_score = float(np.clip(gold_frac / 0.35, 0.0, 1.0))
    # Penalize bright school-bus yellow in daylight only
    oversat_penalty = float(np.clip(oversat_frac / 0.25, 0.0, 0.45)) if is_daytime else 0.0

    # Compact passenger-vehicle aspect ratio (typical CCTV car: 0.7..2.3 w/h)
    aspect = w_px / max(1.0, float(h_px))
    if 0.85 <= aspect <= 2.1:
        aspect_score = 1.0
    elif 0.55 <= aspect <= 2.7:
        aspect_score = 0.65
    else:
        aspect_score = 0.25

    # Horizontal bright band heuristic (light bar signal, most useful at night)
    luma_body = 0.299 * body[..., 0] + 0.587 * body[..., 1] + 0.114 * body[..., 2]
    row_mean = luma_body.mean(axis=1)
    row_peak = float(np.percentile(row_mean, 95) - np.median(row_mean)) if row_mean.size > 0 else 0.0
    lightbar_score = float(np.clip(row_peak / 0.35, 0.0, 1.0))

    # Vivid glowing red rear light-bar / side-marker cue for nighttime shots
    red_mask = ((hue <= 16.0) | (hue >= 344.0)) & (sat >= 0.45) & (val >= 0.55)
    red_glow_frac = float(np.mean(red_mask))
    red_glow_score = float(np.clip(red_glow_frac / 0.03, 0.0, 1.0))

    if is_daytime:
        score = (0.76 * color_score + 0.14 * aspect_score + 0.10 * lightbar_score) - oversat_penalty
    else:
        # At night, combine streetlamp-lit dark gold + light-bar contrast + red rear lightbar glow
        score = (
            0.40 * color_score
            + 0.20 * aspect_score
            + 0.28 * lightbar_score
            + 0.12 * red_glow_score
        )

    score = float(np.clip(score, 0.0, 1.0))
    details = {
        "gold_frac": round(gold_frac, 4),
        "hsv_only_frac": round(hsv_only_frac, 4),
        "oversat_frac": round(oversat_frac, 4),
        "aspect_ratio": round(aspect, 3),
        "lightbar_score": round(lightbar_score, 4),
        "red_glow_frac": round(red_glow_frac, 4),
        "mean_luma": round(float(luma_body.mean() * 255.0), 1),
        "is_daytime": is_daytime,
    }
    return round(score, 4), details


def _tile_regions(width: int, height: int, overlap: float = 0.15) -> list[tuple[int, int, int, int]]:
    """Return 2x2 overlapping tiles for improved small distant vehicle recall."""
    tw = int(width * (0.5 + overlap / 2.0))
    th = int(height * (0.5 + overlap / 2.0))
    return [
        (0, 0, tw, th),
        (width - tw, 0, width, th),
        (0, height - th, tw, height),
        (width - tw, height - th, width, height),
    ]


def _box_iou(a: DetectionBox, b: DetectionBox) -> float:
    ix1, iy1 = max(a.x1, b.x1), max(a.y1, b.y1)
    ix2, iy2 = min(a.x2, b.x2), min(a.y2, b.y2)
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0.0:
        return 0.0
    area_a = max(0.0, a.x2 - a.x1) * max(0.0, a.y2 - a.y1)
    area_b = max(0.0, b.x2 - b.x1) * max(0.0, b.y2 - b.y1)
    return inter / max(1e-6, area_a + area_b - inter)


def _nms(boxes: list[DetectionBox], iou_thresh: float = 0.5) -> list[DetectionBox]:
    boxes = sorted(boxes, key=lambda b: b.conf, reverse=True)
    kept: list[DetectionBox] = []
    for cand in boxes:
        if all(_box_iou(cand, prev) < iou_thresh for prev in kept):
            kept.append(cand)
    return kept


class VehicleDetector:
    """Lazy-loading YOLO wrapper supporting full-frame and optional 2x2 tiled passes."""

    def __init__(
        self,
        weights: str = "yolo11n.pt",
        imgsz: int = 1280,
        conf: float = 0.25,
        include_trucks: bool = False,
        tiled: bool = False,
    ) -> None:
        self.weights = weights
        self.imgsz = imgsz
        self.conf = conf
        self.classes = [COCO_CAR_ID, COCO_TRUCK_ID] if include_trucks else [COCO_CAR_ID]
        self.tiled = tiled
        self._model: Any = None

    def _load(self) -> Any:
        if self._model is None:
            from ultralytics import YOLO  # Lazy optional import

            self._model = YOLO(self.weights, task="detect")
        return self._model

    def _predict_single(self, img: Image.Image, offset: tuple[int, int] = (0, 0)) -> list[DetectionBox]:
        model = self._load()
        ox, oy = offset
        results = model.predict(
            source=img,
            imgsz=self.imgsz,
            conf=self.conf,
            classes=self.classes,
            verbose=False,
        )
        out: list[DetectionBox] = []
        if not results:
            return out
        boxes = results[0].boxes
        if boxes is None:
            return out
        xyxy = boxes.xyxy.cpu().numpy()
        confs = boxes.conf.cpu().numpy()
        clss = boxes.cls.cpu().numpy()
        for (x1, y1, x2, y2), cf, cid in zip(xyxy, confs, clss, strict=False):
            out.append(
                DetectionBox(
                    x1=float(x1) + ox,
                    y1=float(y1) + oy,
                    x2=float(x2) + ox,
                    y2=float(y2) + oy,
                    conf=float(cf),
                    class_id=int(cid),
                )
            )
        return out

    def detect(self, img: Image.Image) -> list[DetectionBox]:
        boxes = self._predict_single(img)
        if self.tiled:
            w, h = img.size
            for x1, y1, x2, y2 in _tile_regions(w, h):
                tile = img.crop((x1, y1, x2, y2))
                boxes.extend(self._predict_single(tile, offset=(x1, y1)))
            boxes = _nms(boxes, iou_thresh=0.5)
        return boxes


def _should_sample_negative(candidate_id: str, rate: float) -> bool:
    if rate <= 0.0:
        return False
    if rate >= 1.0:
        return True
    digest = hashlib.blake2b(candidate_id.encode("utf-8"), digest_size=4).digest()
    bucket = int.from_bytes(digest, "big") / 0x1_0000_0000
    return bucket < rate


def process_unprocessed_frames(
    settings: Settings,
    store: StateStore,
    detector: VehicleDetector | None = None,
    *,
    max_frames: int = 100,
    min_heuristic_to_save: float = 0.0,
    neg_sample_rate: float = 0.0,
    tiled: bool = False,
    weights: str | None = None,
    upload_crops: bool | None = None,
    som_min_heuristic: float | None = None,
    som_min_crop_dim: int | None = None,
) -> dict[str, int]:
    """Run Stage-1 detection + cropping + heuristic scoring on unprocessed frames."""
    settings.ensure_dirs()
    should_upload_crops = settings.upload_stage1_crops if upload_crops is None else upload_crops
    som_h = settings.verify_min_heuristic if som_min_heuristic is None else som_min_heuristic
    som_dim = settings.confirm_min_crop_dim if som_min_crop_dim is None else som_min_crop_dim
    frames = store.get_unprocessed_frames(limit=max_frames)
    if not frames:
        return {
            "frames_processed": 0,
            "vehicles_detected": 0,
            "candidates_saved": 0,
            "som_generated": 0,
            "sampled_negatives": 0,
            "filtered_low_score": 0,
        }

    if detector is None:
        detector = VehicleDetector(
            weights=weights or settings.yolo_weights,
            imgsz=settings.yolo_imgsz,
            conf=settings.yolo_conf,
            tiled=tiled,
        )

    summary = {
        "frames_processed": 0,
        "vehicles_detected": 0,
        "candidates_saved": 0,
        "som_generated": 0,
        "sampled_negatives": 0,
        "filtered_low_score": 0,
    }
    upload_items: list[tuple[str, bytes | Path, str]] = []

    for row in frames:
        frame_path = Path(row["local_path"])
        if not frame_path.exists():
            store.set_frame_vehicle_count(row["frame_id"], 0)
            continue

        with Image.open(frame_path) as raw_img:
            img = ImageOps.exif_transpose(raw_img).convert("RGB")

        boxes = detector.detect(img)
        store.set_frame_vehicle_count(row["frame_id"], len(boxes))
        summary["frames_processed"] += 1
        summary["vehicles_detected"] += len(boxes)

        is_daytime = bool(row["is_daytime"])
        for idx, box in enumerate(boxes):
            bw = box.x2 - box.x1
            bh = box.y2 - box.y1
            if min(bw, bh) < settings.min_crop_dim:
                continue

            cx1, cy1, cx2, cy2 = compute_padded_crop_box(
                (box.x1, box.y1, box.x2, box.y2),
                img.size,
                pad_ratio=settings.crop_pad_ratio,
            )
            crop = img.crop((cx1, cy1, cx2, cy2))
            score, details = score_cybercab_heuristic(crop, is_daytime=is_daytime)
            cand_id = f"{row['frame_id']}_det{idx:03d}"

            sampled_neg = False
            if score < min_heuristic_to_save:
                if _should_sample_negative(cand_id, neg_sample_rate):
                    sampled_neg = True
                    details["sampled_negative"] = True
                else:
                    summary["filtered_low_score"] += 1
                    continue

            crop_path = settings.crops_dir / f"{cand_id}.jpg"
            crop.save(crop_path, format="JPEG", quality=92)

            needs_som = score >= som_h and min(crop.size[0], crop.size[1]) >= som_dim
            context_path_str: str | None = None
            if needs_som:
                ctx_path = settings.context_dir / f"{cand_id}.jpg"
                label = f"cam {row['camera_id']} | h={score:.2f}"
                ctx_img = make_som_context(img, (box.x1, box.y1, box.x2, box.y2), label=label)
                ctx_img.save(ctx_path, format="JPEG", quality=85)
                context_path_str = str(ctx_path)
                summary["som_generated"] += 1

            if should_upload_crops:
                upload_items.append((f"crops/{cand_id}.jpg", crop_path, "image/jpeg"))
                if context_path_str is not None:
                    upload_items.append((f"context/{cand_id}.jpg", Path(context_path_str), "image/jpeg"))

            store.insert_candidate(
                candidate_id=cand_id,
                frame_id=row["frame_id"],
                camera_id=row["camera_id"],
                bbox=[round(box.x1, 1), round(box.y1, 1), round(box.x2, 1), round(box.y2, 1)],
                crop_width=crop.size[0],
                crop_height=crop.size[1],
                yolo_conf=round(box.conf, 4),
                heuristic_score=score,
                heuristic_details=details,
                crop_path=str(crop_path),
                context_path=context_path_str,
            )
            summary["candidates_saved"] += 1
            if sampled_neg:
                summary["sampled_negatives"] += 1

    if upload_items:
        upload_batch_if_configured(
            settings.gcs_bucket,
            upload_items,
            max_workers=settings.gcs_upload_workers,
        )

    return summary
