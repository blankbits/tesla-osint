"""Synthetic-to-real RGBA copy-paste compositing for Day-1 Cybercab bootstrapping."""

from __future__ import annotations

import io
import random
from collections.abc import Sequence
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter


def composite_cutout_onto_frame(
    bg_img: Image.Image,
    cutout_rgba: Image.Image,
    target_box: tuple[int, int, int, int],
    *,
    jpeg_quality: int = 60,
    blur_radius: float = 0.8,
    brightness_jitter: float = 1.0,
) -> tuple[Image.Image, tuple[int, int, int, int]]:
    """Composite a transparent RGBA vehicle render onto a real Austin CCTV frame.

    Adds a soft elliptical under-car shadow, matches brightness, applies subtle
    CCTV blur, and re-encodes through JPEG compression to reduce synthetic-to-real gap.
    Returns (composited_rgb_image, clamped_xyxy_bbox).
    """
    bg = bg_img.convert("RGB")
    bw, bh = bg.size
    tx1, ty1, tx2, ty2 = target_box
    tx1 = max(0, min(bw - 2, tx1))
    ty1 = max(0, min(bh - 2, ty1))
    tx2 = max(tx1 + 1, min(bw, tx2))
    ty2 = max(ty1 + 1, min(bh, ty2))
    tw, th = tx2 - tx1, ty2 - ty1

    cutout = cutout_rgba.convert("RGBA").resize((tw, th), Image.Resampling.LANCZOS)

    # Optional brightness matching to target patch
    if abs(brightness_jitter - 1.0) > 1e-3:
        arr = np.asarray(cutout, dtype=np.float32)
        arr[..., :3] = np.clip(arr[..., :3] * brightness_jitter, 0.0, 255.0)
        cutout = Image.fromarray(arr.astype(np.uint8), mode="RGBA")

    # Soft cast shadow underneath the vehicle
    canvas = bg.convert("RGBA")
    shadow_layer = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
    draw = ImageDraw.Draw(shadow_layer)
    sx0 = int(tx1 + tw * 0.06)
    sx1 = int(tx2 - tw * 0.06)
    sy0 = int(ty2 - th * 0.16)
    sy1 = int(min(bh, ty2 + th * 0.08))
    if sx1 > sx0 and sy1 > sy0:
        draw.ellipse((sx0, sy0, sx1, sy1), fill=(0, 0, 0, 115))
        shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=max(1.0, th * 0.05)))
        canvas = Image.alpha_composite(canvas, shadow_layer)

    canvas.alpha_composite(cutout, dest=(tx1, ty1))
    out = canvas.convert("RGB")

    if blur_radius > 0:
        out = out.filter(ImageFilter.GaussianBlur(radius=blur_radius))

    if 1 <= jpeg_quality <= 95:
        buf = io.BytesIO()
        out.save(buf, format="JPEG", quality=jpeg_quality)
        buf.seek(0)
        with Image.open(buf) as reloaded:
            out = reloaded.convert("RGB").copy()

    return out, (tx1, ty1, tx2, ty2)


def xyxy_to_yolo(
    box: tuple[int, int, int, int],
    image_size: tuple[int, int],
    class_id: int = 0,
) -> str:
    """Convert pixel (x1, y1, x2, y2) to normalized YOLO label string."""
    img_w, img_h = image_size
    x1, y1, x2, y2 = box
    cx = ((x1 + x2) / 2.0) / img_w
    cy = ((y1 + y2) / 2.0) / img_h
    w = (x2 - x1) / img_w
    h = (y2 - y1) / img_h
    return f"{class_id} {cx:.6f} {cy:.6f} {w:.6f} {h:.6f}"


def generate_synthetic_dataset(
    bg_paths: Sequence[Path],
    cutout_paths: Sequence[Path],
    output_dir: Path,
    *,
    num_samples: int = 50,
    class_id: int = 0,
    seed: int = 42,
) -> dict[str, int]:
    """Generate a synthetic YOLO detection + crop dataset from RGBA renders and CCTV frames."""
    if not bg_paths or not cutout_paths:
        raise ValueError("Both bg_paths and cutout_paths must be non-empty")

    rng = random.Random(seed)
    images_dir = output_dir / "images"
    labels_dir = output_dir / "labels"
    crops_dir = output_dir / "crops"
    images_dir.mkdir(parents=True, exist_ok=True)
    labels_dir.mkdir(parents=True, exist_ok=True)
    crops_dir.mkdir(parents=True, exist_ok=True)

    for idx in range(num_samples):
        bg_p = rng.choice(bg_paths)
        cut_p = rng.choice(cutout_paths)

        with Image.open(bg_p) as bg, Image.open(cut_p) as cut:
            bw, bh = bg.size
            cw, ch = cut.size
            aspect = cw / max(1.0, float(ch))

            # Realistic CCTV vehicle heights (lower third/middle roadway region)
            target_h = rng.randint(max(28, int(bh * 0.04)), max(48, int(bh * 0.14)))
            target_w = max(24, int(round(target_h * aspect)))
            if target_w >= bw:
                target_w = bw - 4
                target_h = max(16, int(round(target_w / max(0.2, aspect))))

            y1 = rng.randint(int(bh * 0.35), max(int(bh * 0.35), bh - target_h - 1))
            x1 = rng.randint(0, max(0, bw - target_w - 1))
            box = (x1, y1, x1 + target_w, y1 + target_h)

            comp, final_box = composite_cutout_onto_frame(
                bg,
                cut,
                box,
                jpeg_quality=rng.randint(45, 78),
                blur_radius=rng.uniform(0.3, 1.1),
                brightness_jitter=rng.uniform(0.75, 1.2),
            )

        stem = f"synth_{idx:05d}"
        comp.save(images_dir / f"{stem}.jpg", format="JPEG", quality=85)
        (labels_dir / f"{stem}.txt").write_text(
            xyxy_to_yolo(final_box, comp.size, class_id=class_id) + "\n",
            encoding="utf-8",
        )
        # Save padded crop for Stage-2 classifier bootstrapping
        fx1, fy1, fx2, fy2 = final_box
        pad_x = int((fx2 - fx1) * 0.25)
        pad_y = int((fy2 - fy1) * 0.25)
        crop = comp.crop(
            (
                max(0, fx1 - pad_x),
                max(0, fy1 - pad_y),
                min(comp.size[0], fx2 + pad_x),
                min(comp.size[1], fy2 + pad_y),
            )
        )
        crop.save(crops_dir / f"{stem}.jpg", format="JPEG", quality=90)

    return {"samples_generated": num_samples}
