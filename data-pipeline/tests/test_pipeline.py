"""Unit and artifact verification tests for data-pipeline (stdlib unittest)."""

from __future__ import annotations

import hashlib
import io
import json
import sys
import unittest
from contextlib import redirect_stderr
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from build_bundle import select_hero_item_rows
from fetch_sources import _match_ddragon_version
from stats_math import (
    bayesian_prior_fuse,
    detect_fdr_mutations,
    match_augment_title,
    merge_tear_items,
    normalize_title,
    reroll_slot_advice,
    sample_tier,
    wilson_lower_bound,
    wilson_upper_bound,
)

DIST_DIR = ROOT / "dist"


class TestStatsMath(unittest.TestCase):
    def test_wilson_bounds_and_sample_tiers(self) -> None:
        # 60% over 30 games must rank below 55% over 20,000 games
        lb_small = wilson_lower_bound(18, 30)
        lb_large = wilson_lower_bound(11000, 20000)
        self.assertLess(lb_small, lb_large)

        # 0 misrecognitions over 300 frames -> 95% upper bound <= ~1.3% (well under 1.5%)
        ub_zero_300 = wilson_upper_bound(0, 300)
        self.assertLess(ub_zero_300, 0.013)

        self.assertEqual(sample_tier(99), "insufficient")
        self.assertEqual(sample_tier(100), "low")
        self.assertEqual(sample_tier(249), "low")
        self.assertEqual(sample_tier(250), "medium")
        self.assertEqual(sample_tier(1000), "high")

    def test_non_recursive_bayesian_prior(self) -> None:
        # Even if old_raw_games is huge (100,000), prior weight is capped at n_cap=400
        fused, eff_n = bayesian_prior_fuse(
            new_wins=60,
            new_games=100,
            old_raw_wr=0.50,
            old_raw_games=100_000,
            alpha=1.0,
            n_cap=400,
        )
        # (60 + 400*0.5) / (100 + 400) = 260 / 500 = 0.52
        self.assertAlmostEqual(fused, 0.52, places=6)
        self.assertAlmostEqual(eff_n, 500.0, places=6)

        # Zero alpha discards prior completely
        fused_zero, eff_zero = bayesian_prior_fuse(60, 100, 0.50, 100_000, alpha=0.0, n_cap=400)
        self.assertAlmostEqual(fused_zero, 0.60, places=6)
        self.assertAlmostEqual(eff_zero, 100.0, places=6)

    def test_fdr_mutation_circuit_breaker(self) -> None:
        records = [
            # Strong real shift: 60% vs 50% over 2000 games each -> confirmed
            {"key": "157:1001", "new_wins": 1200, "new_games": 2000, "old_wins": 1000, "old_games": 2000},
            # Small sample (<500) -> ignored
            {"key": "157:1002", "new_wins": 140, "new_games": 200, "old_wins": 100, "old_games": 200},
        ]
        # Pad 200 stable items so FDR multiple testing denominator m=201
        for i in range(200):
            records.append(
                {"key": f"1:{2000+i}", "new_wins": 500, "new_games": 1000, "old_wins": 500, "old_games": 1000}
            )
        status = detect_fdr_mutations(records, q_threshold=0.05, min_games=500, min_delta=0.03)
        self.assertEqual(status.get("157:1001"), "confirmed")
        self.assertNotIn("157:1002", status)

    def test_merge_tear_items(self) -> None:
        raw = {
            "3003": {"games": 100, "wins": 50},  # Archangel
            "3040": {"games": 200, "wins": 120},  # Seraph
            "3089": {"games": 500, "wins": 270},
        }
        merged = merge_tear_items(raw)
        self.assertNotIn("3040", merged)
        self.assertEqual(merged["3003"], {"games": 300, "wins": 170})
        self.assertEqual(merged["3089"], {"games": 500, "wins": 270})

    def test_transmute_prefix_protection(self) -> None:
        exact: dict[str, str | list[str]] = {
            normalize_title("质变：混沌"): "1243",
            normalize_title("珠光护手"): "3081",
            "罪恶快感": ["1322", "3004"],
            "罪恶快感!": "3004",
        }
        aliases: dict[str, str | list[str]] = {}

        # Must match standalone '质变：混沌' as exact without stripping prefix
        ids1, mode1 = match_augment_title("质变：混沌", exact, aliases)
        self.assertEqual((ids1, mode1), (["1243"], "exact"))

        # Must strip '质变：' only after exact miss to resolve '质变：珠光护手'
        ids2, mode2 = match_augment_title("质变：珠光护手", exact, aliases)
        self.assertEqual((ids2, mode2), (["3081"], "transmuted_exact"))

        # Punctuation distinguishes '罪恶快感！' (3004) from normalized collision ['1322', '3004']
        ids3, mode3 = match_augment_title("罪恶快感！", exact, aliases)
        self.assertEqual((ids3, mode3), (["3004"], "exact"))
        ids4, mode4 = match_augment_title("罪恶快感", exact, aliases)
        self.assertEqual((ids4, mode4), (["1322", "3004"], "ambiguous"))

    def test_per_slot_reroll_advice(self) -> None:
        # 3-card normal case: best is slot 1 (0.56 > pool mean 0.51), non-best unrerolled slots -> 先刷博上限
        adv1 = reroll_slot_advice([0.48, 0.56, 0.49], [False, False, False], [0.51, 0.51, 0.51])
        self.assertEqual(adv1, ["先刷博上限", "保底别换", "先刷博上限"])

        # 4-card Jhin map case where all other 3 slots already rerolled and best is awful (< 0.51 - 0.01)
        adv2 = reroll_slot_advice([0.42, 0.45, 0.44, 0.41], [True, False, True, True], [0.51, 0.51, 0.51, 0.51])
        self.assertEqual(adv2, ["已刷新", "保底也烂·换", "已刷新", "已刷新"])

    def test_match_ddragon_version_warning_on_fallback(self) -> None:
        versions = ["16.24.1", "16.23.1", "16.22.1"]
        self.assertEqual(_match_ddragon_version(versions, "16.23"), "16.23.1")
        buf = io.StringIO()
        with redirect_stderr(buf):
            fallback = _match_ddragon_version(versions, "16.99")
        self.assertEqual(fallback, "16.24.1")
        self.assertIn("WARNING: DDragon version for patch 16.99 not found", buf.getvalue())


class TestHeroItemRows(unittest.TestCase):
    """`hero_items` 的发布契约：最常买的那几件必须能进表，哪怕 Wilson 下界把它们排到后面。"""

    def test_volume_items_survive_the_wilson_slice(self) -> None:
        merged: dict[str, dict[str, int]] = {
            # 大样本：下界被收敛压到 ≈0.511，排不进前 10
            "big": {"games": 1_000_000, "wins": 512_000},
        }
        # 200 局的 59%：下界 ≈0.521，能把上面那件挤出去
        for i in range(10):
            merged[f"noise{i}"] = {"games": 200, "wins": 118}

        rows = select_hero_item_rows(merged)
        ids = [r[0] for r in rows]
        self.assertIn("big", ids, "买得最多的那件被 Wilson 排序挤出前 10，定位判断就少一条关键证据")
        # 纯追加：原有 10 条一条不少，大样本那件挂在最后
        self.assertEqual(len(rows), 11)
        self.assertEqual(ids[-1], "big")
        self.assertEqual(len(ids), len(set(ids)), "补位不能重复收录同一件")

    def test_thin_items_are_dropped(self) -> None:
        merged = {
            "thin": {"games": 10, "wins": 9},
            "ok": {"games": 60, "wins": 31},
        }
        rows = select_hero_item_rows(merged)
        self.assertEqual([r[0] for r in rows], ["ok"], "低于 HERO_ITEMS_MIN_GAMES 的样本不该发布")


class TestDistArtifacts(unittest.TestCase):
    def test_built_bundle_contract(self) -> None:
        manifest_path = DIST_DIR / "manifest.json"
        self.assertTrue(manifest_path.exists(), "manifest.json missing; run build_bundle.py first")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

        patch = manifest["default_patch"]
        p_info = manifest["patches"][patch]
        bundle_path = DIST_DIR / p_info["bundle"]
        aliases_path = DIST_DIR / manifest["aliases"]["file"]

        # Core size strictly < 1 MB
        total_bytes = bundle_path.stat().st_size + aliases_path.stat().st_size
        self.assertLess(total_bytes, 1_048_576, f"Core bundle + aliases too large: {total_bytes} B")

        # SHA-256 verification
        self.assertEqual(hashlib.sha256(bundle_path.read_bytes()).hexdigest(), p_info["sha256"])
        self.assertEqual(hashlib.sha256(aliases_path.read_bytes()).hexdigest(), manifest["aliases"]["sha256"])

        bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(bundle["heroes"]), 170)
        self.assertTrue(all(str(h.get("en", "")).isascii() and len(str(h.get("en", ""))) > 0 for h in bundle["heroes"].values()))
        self.assertEqual(bundle["heroes"]["103"]["en"], "Ahri")
        self.assertEqual(bundle["heroes"]["62"]["en"], "MonkeyKing")
        self.assertGreaterEqual(len(bundle["augments"]), 230)
        self.assertLess(len(bundle["augments"]), 300)  # must exclude Arena/disabled 600-entry bloat

        # Verify 4-int hero_augments tuple contract & no icon binaries in bundle
        sample_hid = next(iter(bundle["hero_augments"]))
        sample_row = next(iter(bundle["hero_augments"][sample_hid].values()))
        self.assertEqual(len(sample_row), 4)
        self.assertTrue(all(isinstance(x, int) for x in sample_row))
        self.assertNotIn("data:image/", bundle_path.read_text(encoding="utf-8"))

        # Verify all active augment IDs (including colliding 1322/3004) exist in aliases.json
        aliases = json.loads(aliases_path.read_text(encoding="utf-8"))
        covered_ids: set[str] = set()
        for v in aliases.values():
            if isinstance(v, str):
                covered_ids.add(v)
            else:
                covered_ids.update(v)
        missing_from_aliases = set(bundle["augments"].keys()) - covered_ids
        self.assertEqual(missing_from_aliases, set(), f"Augments lost in aliases: {missing_from_aliases}")
        if "1322" in bundle["augments"] and "3004" in bundle["augments"]:
            self.assertEqual(aliases.get("罪恶快感"), ["1322", "3004"])

        # Ensure KIWI queueIds (2400/2410/3240) exist and classic ARAM (450) is NOT marked supported=1
        kiwi_queues = [q for q in bundle["queues"].values() if q["m"] == "KIWI"]
        self.assertGreaterEqual(len(kiwi_queues), 6)
        self.assertTrue(all(q["s"] == 1 for q in kiwi_queues))
        self.assertEqual(bundle["queues"]["2400"]["s"], 1)
        self.assertEqual(bundle["queues"]["450"]["m"], "ARAM")
        self.assertEqual(bundle["queues"]["450"]["s"], 0)

    def test_damage_profile_contract(self) -> None:
        """六维画像：形状/取值自洽，且标签钳制确实压住了"只看出装份额"的失真。"""
        manifest = json.loads((DIST_DIR / "manifest.json").read_text(encoding="utf-8"))
        bundle = json.loads(
            (DIST_DIR / manifest["patches"][manifest["default_patch"]]["bundle"]).read_text(encoding="utf-8")
        )
        profile = bundle.get("hero_damage_profile")
        self.assertIsInstance(profile, dict, "hero_damage_profile missing; run build_bundle.py first")
        self.assertEqual(bundle.get("damage_profile_source"), "item_share_clamped_v1")
        self.assertEqual(set(profile.keys()), set(bundle["heroes"].keys()))

        for hid, row in profile.items():
            self.assertEqual(len(row), 6, f"{hid} 六维长度不对")
            self.assertTrue(all(isinstance(v, int) for v in row), f"{hid} 必须全是整数")
            self.assertEqual(row[0] + row[1], 100, f"{hid} 物理+魔法必须等于 100")
            self.assertTrue(all(5 <= v <= 99 for v in row), f"{hid} 六维越界: {row}")

        # 标签钳制：安妮（法师）必须偏法伤；盖伦（近战坦克）必须偏物理
        self.assertGreaterEqual(profile["1"][1], 60)
        self.assertLessEqual(profile["86"][1], 30)
        # 艾希是"Marksman + 55% 局买法系装"的经典坑：不能算成法伤为主
        self.assertLessEqual(profile["22"][1], 50, "艾希被判成法伤为主 → 出装份额没被标签钳制")
        # 阿木木（Tank+Support）确实近乎全法伤，钳制不能把它压成物理
        self.assertGreaterEqual(profile["32"][1], 60)
        # 烬（DDragon 同时给 Marksman+Mage）仍是纯物理
        self.assertLessEqual(profile["202"][1], 30)

    def test_item_rules_contract(self) -> None:
        """规则表是"某英雄不能推某件装 / 某强化直接给某件装"的唯一真相源，必须自洽。"""
        rules_path = DIST_DIR / "item_rules.json"
        self.assertTrue(rules_path.exists(), "item_rules.json missing; run build_item_rules.py first")
        rules = json.loads(rules_path.read_text(encoding="utf-8"))

        manifest = json.loads((DIST_DIR / "manifest.json").read_text(encoding="utf-8"))
        bundle = json.loads((DIST_DIR / manifest["patches"][manifest["default_patch"]]["bundle"]).read_text(encoding="utf-8"))
        items = bundle["items"]

        self.assertEqual(rules["schema_version"], 1)
        self.assertTrue(rules["rules_version"], "rules_version must be present for traceability")
        self.assertEqual(rules["patch"], bundle["patch"])

        # 老版重复项（77xxxx）归一到有样本的正版 id，且自身不可购买
        for legacy, canonical in rules["id_alias"].items():
            self.assertIn(legacy, items)
            self.assertIn(canonical, items)
            self.assertEqual(items[legacy]["n"], items[canonical]["n"])
            self.assertIn(legacy, rules["non_purchasable"])

        # 12xxxx 是本模式真实新装，绝不能被当成不可购买项
        for real_new in ("126697", "123430", "124011"):
            self.assertNotIn(real_new, rules["non_purchasable"])

        # 流派表覆盖全部装备；禁推表只收成装
        self.assertEqual(set(rules["school"].keys()), set(items.keys()))
        self.assertTrue(set(rules["school"].values()) <= {"ad", "ap", "tank", "support", "neutral"})
        for archetype in ("ap", "ad"):
            for iid in rules["archetype_block"][archetype]:
                self.assertGreaterEqual(items[iid].get("g", 0), 2000)

        # 强化授予映射：目标必须存在，升级类必须命中正版 id 而不是老版
        self.assertTrue(rules["grants"], "expected upgrade/grant mappings")
        for aid, targets in rules["grants"].items():
            self.assertIn(aid, bundle["augments"])
            for iid in targets:
                self.assertIn(iid, items)
        self.assertEqual(rules["grants"].get("1336"), ["3031"])
        self.assertEqual(rules["grants"].get("1318"), ["3157"])


if __name__ == "__main__":
    unittest.main()
