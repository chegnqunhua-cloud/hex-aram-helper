"""Offline regression evaluator for ocr-worker (supports labeled manifest.jsonl or synthetic 3/4-card self-test)."""

from __future__ import annotations

import argparse
import json
import math
import random
import statistics
import sys
import tempfile
import zlib
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

WORKER_DIR = Path(__file__).resolve().parent
ROOT_DIR = WORKER_DIR.parent
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from calibration import CalibrationStore, detect_aspect_ratio
from matcher import AugmentMatcher
from vision import RecEngine, RoundStateTracker, compute_anchor_stats, recognize_frame


def wilson_lower(k: int, n: int, z: float = 1.96) -> float:
    if n <= 0:
        return 0.0
    p = k / n
    z2 = z * z
    denom = 1.0 + z2 / n
    center = p + z2 / (2.0 * n)
    margin = z * math.sqrt((p * (1.0 - p) + z2 / (4.0 * n)) / n)
    return max(0.0, (center - margin) / denom)


def wilson_upper(k: int, n: int, z: float = 1.96) -> float:
    if n <= 0:
        return 1.0
    p = k / n
    z2 = z * z
    denom = 1.0 + z2 / n
    center = p + z2 / (2.0 * n)
    margin = z * math.sqrt((p * (1.0 - p) + z2 / (4.0 * n)) / n)
    return min(1.0, (center + margin) / denom)


def _find_cn_font(size_px: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        Path(r"C:\Windows\Fonts\msyh.ttc"),
        Path(r"C:\Windows\Fonts\msyhbd.ttc"),
        Path(r"C:\Windows\Fonts\simhei.ttf"),
        Path(r"C:\Windows\Fonts\simsun.ttc"),
    ]
    for p in candidates:
        if p.exists():
            return ImageFont.truetype(str(p), size=size_px)
    return ImageFont.load_default()


def render_synthetic_card_frame(
    titles: list[str],
    width: int,
    height: int,
    ui_scale: int,
    store: CalibrationStore,
) -> np.ndarray:
    """Render realistic dark-gold Hextech ARAM 3/4-card selection image at target (aspect, ui_scale)."""
    aspect = detect_aspect_ratio(width, height)
    slots = len(titles)
    profile = store.get_profile(aspect, ui_scale, slots)
    assert profile is not None

    img = Image.new("RGB", (width, height), (11, 18, 28))
    draw = ImageDraw.Draw(img)

    # Subtle map background noise behind cards (deterministic across processes)
    seed_bytes = f"{'|'.join(titles)}|{width}x{height}@{ui_scale}".encode("utf-8")
    rng = random.Random(zlib.crc32(seed_bytes))
    for _ in range(40):
        x = rng.randint(0, width - 40)
        y = rng.randint(0, height - 40)
        draw.rectangle([x, y, x + rng.randint(20, 90), y + rng.randint(20, 90)], fill=(18, 28, 42))

    # Draw bright golden Hextech header anchor strip
    ax, ay, aw, ah = profile["anchor_rect"]
    ax1, ay1, ax2, ay2 = int(ax * width), int(ay * height), int((ax + aw) * width), int((ay + ah) * height)
    draw.rectangle([ax1, ay1, ax2, ay2], fill=(28, 34, 46), outline=(215, 178, 92), width=3)
    hdr_font = _find_cn_font(max(16, int((ay2 - ay1) * 0.55)))
    draw.text((ax1 + (ax2 - ax1) * 0.22, ay1 + (ay2 - ay1) * 0.16), "选择海克斯强化", fill=(246, 224, 152), font=hdr_font)

    # Draw cards and centered Chinese augment titles
    for idx, title in enumerate(titles):
        tx, ty, tw, th = profile["title_rects"][idx]
        x1, y1 = int(tx * width), int(ty * height)
        x2, y2 = int((tx + tw) * width), int((ty + th) * height)
        # Card outer frame
        draw.rectangle([x1 - 10, y1 - int(height * 0.14), x2 + 10, y2 + int(height * 0.18)], fill=(16, 24, 38), outline=(145, 118, 68), width=2)
        # Icon square placeholder
        if idx < len(profile.get("icon_rects", [])):
            ix, iy, iw, ih = profile["icon_rects"][idx]
            draw.rectangle(
                [int(ix * width), int(iy * height), int((ix + iw) * width), int((iy + ih) * height)],
                fill=(42, 74, 118),
                outline=(212, 175, 95),
                width=2,
            )
        # Title box
        font_sz = max(14, int((y2 - y1) * 0.54))
        font = _find_cn_font(font_sz)
        bbox = draw.textbbox((0, 0), title, font=font)
        tw_px = bbox[2] - bbox[0]
        th_px = bbox[3] - bbox[1]
        tx_pos = x1 + max(4, ((x2 - x1) - tw_px) // 2) - bbox[0]
        ty_pos = y1 + ((y2 - y1) - th_px) // 2 - bbox[1]
        draw.text((tx_pos, ty_pos), title, fill=(244, 236, 212), font=font)

    return np.asarray(img, dtype=np.uint8)


def run_synthetic_eval(bundle_path: Path, aliases_path: Path, count: int) -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as tmpdir:
        store = CalibrationStore(Path(tmpdir) / "calibration.json")
        matcher = AugmentMatcher(bundle_path, aliases_path)
        rec = RecEngine()
        rec._ensure_loaded()  # exclude one-time cold model load from per-frame latency
        tracker = RoundStateTracker()

        # Filter to clean single-ID augments so ground truth is unambiguous
        pool = [
            (aid, info["n"])
            for aid, info in matcher.augments.items()
            if info["n"] and aid != "1322" and aid != "3004"
        ]
        # Calibrate anchor_ref on one sample per (aspect, ui_scale)
        configs = [(1920, 1080, 100), (1920, 1080, 80), (2560, 1080, 100), (2560, 1080, 80)]
        for w, h, sc in configs:
            ar = detect_aspect_ratio(w, h)
            for slots in (3, 4):
                sample = render_synthetic_card_frame([p[1] for p in pool[:slots]], w, h, sc, store)
                prof = dict(store.get_profile(ar, sc, slots))
                st = compute_anchor_stats(sample, prof["anchor_rect"])
                prof["calibrated"] = True
                prof["anchor_ref"] = {
                    "enabled": True,
                    "mean_luma": st["mean_luma"],
                    "std_luma": st["std_luma"],
                    "bright_ratio": st["bright_ratio"],
                    "warm_ratio": st["warm_ratio"],
                    "mean_tol": 45.0,
                    "std_min": max(10.0, st["std_luma"] * 0.45),
                    "bright_tol": 0.25,
                    "warm_tol": 0.25,
                }
                store.upsert_profile(prof)

        rng = random.Random(20261207)
        hits = 0
        misrec = 0
        rejected = 0
        latencies: list[float] = []

        for i in range(count):
            w, h, sc = configs[i % len(configs)]
            slots = 4 if (i % 4 == 3) else 3
            chosen = rng.sample(pool, slots)
            gt_ids = [c[0] for c in chosen]
            gt_names = [c[1] for c in chosen]
            frame = render_synthetic_card_frame(gt_names, w, h, sc, store)
            tracker.reset()
            res = recognize_frame(frame, store, matcher, rec, tracker, force=False, ui_scale=sc, slot_count_hint=None)
            latencies.append(res.elapsed_ms)

            pred_ids = [s.match.augment_id for s in res.slots]
            if res.kind != "ok" or len(pred_ids) != slots or any(pid is None for pid in pred_ids):
                rejected += 1
                # Still check if any recognized slot misidentified
                for pid, gid in zip(pred_ids, gt_ids):
                    if pid is not None and pid != gid:
                        misrec += 1
                        break
            elif pred_ids == gt_ids:
                hits += 1
            else:
                misrec += 1

        lat_sorted = sorted(latencies)
        p50 = statistics.median(lat_sorted) if lat_sorted else 0.0
        p95 = lat_sorted[min(len(lat_sorted) - 1, int(math.ceil(0.95 * len(lat_sorted))) - 1)] if lat_sorted else 0.0

        return {
            "mode": "SYNTHETIC_SELF_TEST (not real-game n>=300 sign-off)",
            "frames": count,
            "hits": hits,
            "misrecognitions": misrec,
            "rejected": rejected,
            "hit_rate": round(hits / count, 4),
            "hit_wilson_lb95": round(wilson_lower(hits, count), 4),
            "misrec_wilson_ub95": round(wilson_upper(misrec, count), 4),
            "reject_rate": round(rejected / count, 4),
            "p50_ms": round(p50, 2),
            "p95_ms": round(p95, 2),
        }


def run_manifest_eval(manifest_path: Path, bundle_path: Path, aliases_path: Path, calibration_path: Path) -> dict[str, Any]:
    store = CalibrationStore(calibration_path)
    matcher = AugmentMatcher(bundle_path, aliases_path)
    rec = RecEngine()
    tracker = RoundStateTracker()

    rows = [json.loads(line) for line in manifest_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    hits = misrec = rejected = 0
    latencies: list[float] = []
    for row in rows:
        with Image.open(row["image_path"]) as im:
            frame = np.asarray(im.convert("RGB"))
        tracker.reset()
        res = recognize_frame(
            frame,
            store,
            matcher,
            rec,
            tracker,
            force=False,
            ui_scale=int(row.get("ui_scale", 100)),
        )
        latencies.append(res.elapsed_ms)
        gt = [str(x) for x in row["gt_augment_ids"]]
        pred = [s.match.augment_id for s in res.slots]
        if res.kind != "ok" or len(pred) != len(gt) or any(p is None for p in pred):
            rejected += 1
        elif pred == gt:
            hits += 1
        else:
            misrec += 1

    n = len(rows)
    lat_sorted = sorted(latencies)
    p50 = statistics.median(lat_sorted) if lat_sorted else 0.0
    p95 = lat_sorted[min(len(lat_sorted) - 1, int(math.ceil(0.95 * len(lat_sorted))) - 1)] if lat_sorted else 0.0
    return {
        "mode": "LABELED_DATASET",
        "frames": n,
        "hits": hits,
        "misrecognitions": misrec,
        "rejected": rejected,
        "hit_rate": round(hits / max(1, n), 4),
        "hit_wilson_lb95": round(wilson_lower(hits, n), 4),
        "misrec_wilson_ub95": round(wilson_upper(misrec, n), 4),
        "reject_rate": round(rejected / max(1, n), 4),
        "p50_ms": round(p50, 2),
        "p95_ms": round(p95, 2),
    }


def main() -> None:
    default_bundle = ROOT_DIR / "client" / "snapshots" / "bundle_16.23.json"
    default_aliases = ROOT_DIR / "client" / "snapshots" / "aliases.json"
    parser = argparse.ArgumentParser(description="Evaluate ocr-worker accuracy & latency")
    parser.add_argument("--bundle", default=str(default_bundle))
    parser.add_argument("--aliases", default=str(default_aliases))
    parser.add_argument("--calibration", default=str(WORKER_DIR / "calibration.json"))
    parser.add_argument("--manifest", default=None, help="Path to labeled JSONL dataset")
    parser.add_argument("--synthetic-self-test", action="store_true")
    parser.add_argument("--count", type=int, default=40)
    args = parser.parse_args()

    if args.synthetic_self_test:
        report = run_synthetic_eval(Path(args.bundle), Path(args.aliases), args.count)
    elif args.manifest:
        report = run_manifest_eval(Path(args.manifest), Path(args.bundle), Path(args.aliases), Path(args.calibration))
    else:
        raise SystemExit("Pass either --synthetic-self-test or --manifest <path>")

    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
