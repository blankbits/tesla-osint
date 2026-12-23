"""Tests for padded cropping, SoM context generation, gold heuristic, and synthetic compositing."""

from __future__ import annotations

from PIL import Image

from tesla_osint.detector import (
    compute_padded_crop_box,
    make_som_context,
    score_cybercab_heuristic,
)
from tesla_osint.synthetic import composite_cutout_onto_frame, xyxy_to_yolo


def test_compute_padded_crop_box_clamps_to_bounds() -> None:
    box = compute_padded_crop_box((10, 5, 110, 85), (120, 100), pad_ratio=0.25)
    assert box == (0, 0, 120, 100)

    inner = compute_padded_crop_box((100, 100, 200, 200), (500, 500), pad_ratio=0.25)
    assert inner == (75, 75, 225, 225)


def test_make_som_context_resizes_and_preserves_rgb() -> None:
    img = Image.new("RGB", (1920, 1080), color=(90, 95, 100))
    ctx = make_som_context(img, (400, 500, 620, 660), label="cam 9 | h=0.77", max_width=1280)
    assert ctx.size == (1280, 720)
    assert ctx.mode == "RGB"


def test_gold_heuristic_separates_champagne_from_other_colors() -> None:
    gold_car = Image.new("RGB", (120, 80), color=(196, 170, 118))  # metallic champagne/gold
    white_car = Image.new("RGB", (120, 80), color=(240, 240, 240))
    blue_car = Image.new("RGB", (120, 80), color=(35, 75, 180))
    black_car = Image.new("RGB", (120, 80), color=(20, 20, 22))
    school_bus_yellow = Image.new("RGB", (120, 80), color=(255, 215, 0))

    s_gold, d_gold = score_cybercab_heuristic(gold_car, is_daytime=True)
    s_white, _ = score_cybercab_heuristic(white_car, is_daytime=True)
    s_blue, _ = score_cybercab_heuristic(blue_car, is_daytime=True)
    s_black, _ = score_cybercab_heuristic(black_car, is_daytime=True)
    s_bus, _ = score_cybercab_heuristic(school_bus_yellow, is_daytime=True)

    assert d_gold["gold_frac"] > 0.9
    assert s_gold > 0.85
    assert s_gold > s_white + 0.5
    assert s_gold > s_blue + 0.5
    assert s_gold > s_black + 0.5
    assert s_gold > s_bus + 0.4


def test_synthetic_composite_and_yolo_labels() -> None:
    bg = Image.new("RGB", (640, 360), color=(110, 110, 115))
    cut = Image.new("RGBA", (100, 60), color=(200, 175, 120, 255))
    comp, box = composite_cutout_onto_frame(
        bg,
        cut,
        (200, 180, 320, 250),
        jpeg_quality=55,
        blur_radius=0.5,
    )
    assert comp.size == (640, 360)
    assert box == (200, 180, 320, 250)

    label = xyxy_to_yolo(box, comp.size, class_id=0)
    parts = label.split()
    assert parts[0] == "0"
    coords = [float(p) for p in parts[1:]]
    assert all(0.0 <= c <= 1.0 for c in coords)
