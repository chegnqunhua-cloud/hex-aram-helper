"""Unit and end-to-end NDJSON + real RapidOCR tests for ocr-worker."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

WORKER_DIR = Path(__file__).resolve().parents[1]
ROOT_DIR = WORKER_DIR.parent
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from calibration import CalibrationStore, detect_aspect_ratio, project_rect
from eval_regression import render_synthetic_card_frame
from matcher import AugmentMatcher, MatchResult, is_noise_text
from vision import (
    DetLocator,
    RecEngine,
    RoundStateTracker,
    _auto_locate_and_calibrate,
    compute_anchor_stats,
    compute_cards_phash,
    hamming_distance,
    recognize_frame,
)

BUNDLE_PATH = ROOT_DIR / "client" / "snapshots" / "bundle_16.23.json"
ALIASES_PATH = ROOT_DIR / "client" / "snapshots" / "aliases.json"


class TestMatcher(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.user_aliases_path = Path(self.tmpdir.name) / "user_aliases.json"
        self.matcher = AugmentMatcher(BUNDLE_PATH, ALIASES_PATH, user_aliases_path=self.user_aliases_path)

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def test_exact_transmute_protection_and_collision(self) -> None:
        # Standalone '质变：混沌' must match 1243 directly as exact without stripping prefix
        res1 = self.matcher.match_title("质变：混沌")
        self.assertEqual((res1.augment_id, res1.mode), ("1243", "exact"))

        # Unknown prefix + valid title strips prefix into transmuted_exact
        res2 = self.matcher.match_title("质变：珠光护手")
        self.assertEqual(res2.mode, "transmuted_exact")
        self.assertTrue(res2.is_transmuted)
        self.assertEqual(res2.matched_name, "珠光护手")

        # Punctuation keeps 3004 罪恶快感！ separate from 1322/3004 collision
        res3 = self.matcher.match_title("罪恶快感！")
        self.assertEqual((res3.augment_id, res3.mode), ("3004", "exact"))

        res4 = self.matcher.match_title("罪恶快感")
        self.assertEqual(res4.mode, "ambiguous")
        self.assertEqual(res4.ambiguous_ids, ["1322", "3004"])

    def test_fuzzy_pinyin_noise_and_user_alias(self) -> None:
        # Homophone pinyin recovery: 朱光护手 -> 珠光护手
        res_py = self.matcher.match_title("朱光护手")
        self.assertEqual(res_py.matched_name, "珠光护手")
        self.assertIn(res_py.mode, ("fuzzy", "pinyin"))

        # Real-game clipped/suffixed OCR recoveries from live 4K matches
        res_clip = self.matcher.match_title("死悟道")
        self.assertEqual((res_clip.augment_id, res_clip.matched_name), ("2107", "濒死悟道"))

        res_suffix = self.matcher.match_title("灵魂虹吸勳")
        self.assertEqual((res_suffix.augment_id, res_suffix.matched_name), ("1077", "灵魂虹吸"))

        # Ambiguous colliding title remains dual-candidate while genuine noise stays rejected
        res_amb = self.matcher.match_title("罪恶快感")
        self.assertEqual(res_amb.mode, "ambiguous")
        self.assertEqual(res_amb.ambiguous_ids, ["1322", "3004"])

        for junk in ("スズ", "福XX", "取的溢出治疗效果转化为护盾"):
            self.assertIsNone(self.matcher.match_title(junk).augment_id, f"Expected unmatched for {junk!r}")

        # Noise rejection
        for noise in ("250", "+30%", "12s", "3/5", "A", "这是一段明显超过二十个字符的完整海克斯描述说明文本"):
            self.assertTrue(is_noise_text(noise), f"Expected noise for {noise!r}")

        # User alias persistence
        self.matcher.save_user_alias("朱光测试别名", res_py.augment_id or "1046")
        res_u = self.matcher.match_title("朱光测试别名")
        self.assertEqual((res_u.augment_id, res_u.mode), (res_py.augment_id, "user_alias"))


class TestVisionAndCalibration(unittest.TestCase):
    def test_calibration_corrupt_recovery_and_rect_clamp(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cal_path = Path(tmpdir) / "calibration.json"
            cal_path.write_text("{corrupt json", encoding="utf-8")
            store = CalibrationStore(cal_path)
            self.assertTrue(cal_path.with_suffix(".json.bak").exists())
            self.assertIsNotNone(store.get_profile("16:9", 100, 3))
            self.assertEqual(detect_aspect_ratio(2560, 1080), "21:9")
            box = project_rect([0.0, 0.0, 1.0, 1.0], 1920, 1080, pad_px=4, pad_ratio=0.05)
            self.assertEqual(box, (0, 0, 1920, 1080))

            # Built-in verified profiles exist out of the box, and get_or_project_profile projects any aspect/scale
            self.assertIsNone(store.get_profile("16:9", 90, 3))
            self.assertIsNotNone(store.get_profile("16:9", 100, 3, allow_uncalibrated=False))
            self.assertTrue(store.has_calibrated_profile("16:9", 100, 3))
            self.assertTrue(store.has_calibrated_profile("16:9", 100, 4))
            proj32 = store.get_or_project_profile("32:9", 90, 4)
            self.assertEqual(proj32["slot_count"], 4)
            self.assertEqual(len(proj32["title_rects"]), 4)

            # P2-9: out-of-bounds rect rejected
            bad_prof = dict(store.get_profile("16:9", 100, 3))
            bad_prof["anchor_rect"] = [0.9, 0.1, 0.25, 0.05]
            with self.assertRaises(ValueError):
                store.upsert_profile(bad_prof)

    def test_partial_4card_det_must_not_poison_3slot_profile(self) -> None:
        """4 卡画面只认出 3 张时，不能把它当 3 卡档写盘（会把下一轮真 3 卡整轮废掉）。"""
        # 真 3 卡中心是严格对称的 0.3081 / 0.5 / 0.6919（内置档实测值）；4 卡是 0.2275 / 0.4092 / 0.5908 / 0.7725。
        # 取 4 卡的前三张，三个中心的中位数为 0.4092，明显偏离 0.5 —— 必须识别为"疑似 4 卡残缺"。
        cases = {
            "4card_first3": ([0.2275, 0.4092, 0.5908], False),
            "4card_last3": ([0.4092, 0.5908, 0.7725], False),
            "true_3card": ([0.3081, 0.5, 0.6919], True),
        }

        class _FakeDet:
            def __init__(self, centers: list[float]) -> None:
                self.centers = centers

            def detect_title_boxes(self, img_rgb):  # noqa: ANN001
                return [[round(cx - 0.065, 5), 0.383, 0.13, 0.028] for cx in self.centers]

        class _FakeRec:
            def recognize_batch(self, crops):  # noqa: ANN001
                return [(f"假卡{i}", 0.95) for i in range(len(crops))]

        class _FakeMatcher:
            def match_title(self, raw_text: str, ocr_conf: float = 1.0):
                return MatchResult(
                    raw_text=raw_text,
                    augment_id=raw_text.replace("假卡", "h"),
                    matched_name=raw_text,
                    mode="exact",
                    score=100.0,
                )

        for name, (centers, should_persist) in cases.items():
            with tempfile.TemporaryDirectory() as tmpdir:
                cal_path = Path(tmpdir) / "calibration.json"
                store = CalibrationStore(cal_path)
                img = np.random.default_rng(0).integers(0, 255, (1080, 1920, 3), dtype=np.uint8)
                saved, outcomes = _auto_locate_and_calibrate(
                    img, "16:9", 100, store, _FakeMatcher(), _FakeRec(), _FakeDet(centers)
                )
                self.assertIsNotNone(saved, name)
                self.assertEqual(len(outcomes), 3, name)
                reloaded = CalibrationStore(cal_path)
                persisted = [
                    p
                    for p in reloaded.list_profiles()
                    if p["aspect_ratio"] == "16:9" and not p["builtin"] and p["slot_count"] == 3
                ]
                if should_persist:
                    self.assertEqual(len(persisted), 1, f"{name} 真 3 卡必须写盘")
                    got = [round(r[0] + r[2] / 2.0, 4) for r in persisted[0]["title_rects"]]
                    self.assertEqual(got, [0.3081, 0.5, 0.6919], f"{name} 写盘中心应保持内置实测值")
                else:
                    self.assertEqual(persisted, [], f"{name} 残缺 4 卡绝不能覆盖 3 卡校准档")
                    self.assertTrue(saved["builtin"], f"{name} 应回退到投影档而不是新学一份")

    def test_collapse_safe_round_tracker_and_phash_isolation(self) -> None:
        tracker = RoundStateTracker()
        r1, rr1 = tracker.on_cards_recognized(["1001", "1002", "1003"], game_level=3)
        self.assertEqual((r1, rr1), (1, [False, False, False]))

        # Player collapses UI -> round must stay 1, reroll state intact
        tracker.on_anchor_absent()
        self.assertFalse(tracker.overlay_visible)
        self.assertEqual(tracker.round_num, 1)

        # Reroll slot 1 -> stays round 1 with slot 1 marked True
        r1_after, rr1_after = tracker.on_cards_recognized(["1001", "1009", "1003"], game_level=3, slot_phashes=[10, 20, 30])
        self.assertEqual((r1_after, rr1_after), (1, [False, True, False]))

        # Reroll slot 0 -> new card fails OCR (None) while slot pHash changes -> clears stale '1001' & marks rerolled
        r1_none, rr1_none = tracker.on_cards_recognized([None, "1009", "1003"], game_level=3, slot_phashes=[10 ^ 0xFFFF, 20, 30])
        self.assertEqual((r1_none, rr1_none), (1, [True, True, False]))
        self.assertIsNone(tracker.last_aug_ids[0])

        # Level crosses bracket 7 with new cards -> advances to round 2
        r2, rr2 = tracker.on_cards_recognized(["1010", "1011", "1012"], game_level=7)
        self.assertEqual((r2, rr2), (2, [False, False, False]))

        # Stitched pHash must stay unchanged when background outside title_rects changes completely
        with tempfile.TemporaryDirectory() as tmpdir:
            store = CalibrationStore(Path(tmpdir) / "cal.json")
            prof = store.get_profile("16:9", 100, 3)
            assert prof is not None
            img_a = render_synthetic_card_frame(["珠光护手", "魔法飞弹", "小丑学院"], 1920, 1080, 100, store)
            img_b = img_a.copy()
            img_b[0:80, 0:400] = [220, 30, 30]  # alter outer background corner
            h_a = compute_cards_phash(img_a, prof["title_rects"])
            h_b = compute_cards_phash(img_b, prof["title_rects"])
            self.assertEqual(hamming_distance(h_a, h_b), 0)


class TestEndToEndRealOcrAndNdjson(unittest.TestCase):
    def test_4card_auto_fallback_and_ndjson_subprocess(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cal_path = Path(tmpdir) / "calibration.json"
            store = CalibrationStore(cal_path)
            matcher = AugmentMatcher(BUNDLE_PATH, ALIASES_PATH)
            rec = RecEngine()
            tracker = RoundStateTracker()

            # Pick 4 known distinct augments
            chosen = [
                (aid, info["n"])
                for aid, info in list(matcher.augments.items())[:10]
                if aid not in ("1322", "3004")
            ][:4]
            gt_ids = [c[0] for c in chosen]
            gt_names = [c[1] for c in chosen]

            img4 = render_synthetic_card_frame(gt_names, 1920, 1080, 100, store)
            # Calibrate 4-slot anchor_ref
            prof4 = dict(store.get_profile("16:9", 100, 4))
            st4 = compute_anchor_stats(img4, prof4["anchor_rect"])
            prof4["anchor_ref"] = {
                "enabled": True,
                "mean_luma": st4["mean_luma"],
                "std_luma": st4["std_luma"],
                "bright_ratio": st4["bright_ratio"],
                "warm_ratio": st4["warm_ratio"],
                "mean_tol": 45.0,
                "std_min": 10.0,
                "bright_tol": 0.25,
                "warm_tol": 0.25,
            }
            prof4["calibrated"] = True
            store.upsert_profile(prof4)

            # Call recognize_frame WITHOUT slot_count_hint -> must auto-fallback from 3-slot to 4-slot!
            res = recognize_frame(img4, store, matcher, rec, tracker, force=True, ui_scale=100, slot_count_hint=None)
            self.assertEqual(res.kind, "ok")
            self.assertEqual(res.slot_count, 4)
            self.assertEqual([s.match.augment_id for s in res.slots], gt_ids)

            # Save PNG and test live NDJSON subprocess protocol with engine.py
            png_path = Path(tmpdir) / "jhin4.png"
            Image.fromarray(img4).save(png_path)
            cmd = [
                sys.executable,
                "-X",
                "utf8",
                str(WORKER_DIR / "engine.py"),
                "--bundle",
                str(BUNDLE_PATH),
                "--aliases",
                str(ALIASES_PATH),
                "--calibration",
                str(cal_path),
            ]
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
            )
            try:
                assert proc.stdin and proc.stdout
                reqs = [
                    {"req_id": 1, "cmd": "ping"},
                    {"req_id": 2, "cmd": "warmup"},
                    {"req_id": 3, "cmd": "recognize_image", "image_path": str(png_path), "force": True},
                    {"req_id": 4, "cmd": "shutdown"},
                ]
                out, err = proc.communicate("\n".join(json.dumps(r) for r in reqs) + "\n", timeout=30)
                self.assertEqual(proc.returncode, 0, f"stderr: {err}")
                lines = [json.loads(ln) for ln in out.splitlines() if ln.strip()]
                self.assertEqual(len(lines), 4, f"Unexpected stdout lines: {out!r}")
                self.assertEqual(lines[0]["req_id"], 1)
                self.assertTrue(lines[0]["ready"])
                self.assertTrue(lines[1]["warmed"])
                self.assertEqual(lines[2]["req_id"], 3)
                self.assertEqual(lines[2]["slot_count"], 4)
                self.assertEqual([s["augment_id"] for s in lines[2]["slots"]], gt_ids)
                self.assertTrue(lines[3]["shutdown"])
            finally:
                if proc.poll() is None:
                    proc.kill()

    def test_zero_calibration_det_fallback_for_shifted_4card(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            render_store = CalibrationStore(Path(tmpdir) / "render_only.json")
            shifted_prof = dict(render_store.get_or_project_profile("16:9", 100, 4))
            shifted_prof["title_rects"] = [[r[0], 0.455, r[2], 0.032] for r in shifted_prof["title_rects"]]
            render_store.upsert_profile(shifted_prof)

            cal_path = Path(tmpdir) / "fresh_calibration.json"
            store = CalibrationStore(cal_path)
            matcher = AugmentMatcher(BUNDLE_PATH, ALIASES_PATH)
            rec = RecEngine()
            det = DetLocator()
            tracker = RoundStateTracker()

            gt_ids = ["1046", "1243", "2005", "1030"]
            titles = [matcher.augments[i]["n"] for i in gt_ids]
            img_shifted = render_synthetic_card_frame(titles, 1920, 1080, 100, render_store)

            res = recognize_frame(
                img_shifted,
                store,
                matcher,
                rec,
                tracker,
                force=True,
                ui_scale=100,
                slot_count_hint=None,
                det_locator=det,
            )
            self.assertEqual(res.kind, "ok")
            self.assertEqual(res.slot_count, 4)
            self.assertEqual(res.matched_count, 4)
            self.assertEqual([s.match.augment_id for s in res.slots], gt_ids)
            # Silent self-calibration must have persisted the learned non-builtin 4-card profile
            self.assertTrue(cal_path.exists())
            reloaded = CalibrationStore(cal_path)
            learned = reloaded.get_profile("16:9", 100, 4, allow_uncalibrated=False)
            self.assertIsNotNone(learned)
            self.assertFalse(bool(learned.get("builtin", True)))
            self.assertAlmostEqual(learned["title_rects"][0][1], 0.455, delta=0.025)

            # Partial-hit (< min_required) animation frame must return stage_skip (never 'ok') while keeping raw_text
            img_partial = render_synthetic_card_frame(["尤里卡", "无意义杂字", "乱码文本"], 1920, 1080, 100, store)
            res_part = recognize_frame(img_partial, store, matcher, rec, RoundStateTracker(), force=True, ui_scale=100)
            self.assertEqual(res_part.kind, "stage_skip")
            self.assertEqual(res_part.code, "PARTIAL_SLOTS_HIT")
            self.assertEqual(res_part.matched_count, 1)
            self.assertEqual(len(res_part.slots), 3)

            # Shop gold prices (e.g. '-2530', '404001200') without CJK must skip Layer 2 DetLocator when force=False
            class _SpyDetLocator:
                def __init__(self) -> None:
                    self.calls = 0

                def locate(self, *_args, **_kwargs):
                    self.calls += 1
                    return []

            img_shop_nums = render_synthetic_card_frame(["-2530", "404001200", "1300"], 1920, 1080, 100, store)
            spy_det = _SpyDetLocator()
            res_shop = recognize_frame(
                img_shop_nums,
                store,
                matcher,
                rec,
                RoundStateTracker(),
                force=False,
                ui_scale=100,
                det_locator=spy_det,  # type: ignore[arg-type]
            )
            self.assertEqual(spy_det.calls, 0)
            self.assertFalse(res_shop.det_used)
            self.assertEqual(res_shop.kind, "stage_skip")


if __name__ == "__main__":
    unittest.main()
