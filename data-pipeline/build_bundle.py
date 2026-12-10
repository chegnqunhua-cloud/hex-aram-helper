"""Build compact (<1 MB) versioned bundle, aliases, manifest, and sha256sum from cached sources."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from stats_math import (
    bayesian_prior_fuse,
    detect_fdr_mutations,
    merge_tear_items,
    normalize_title,
    sample_tier,
    wilson_lower_bound,
)

CACHE_DIR = ROOT / "cache"
DIST_DIR = ROOT / "dist"
MAX_CORE_BYTES = 1_048_576  # 1 MB strict limit for bundle_<patch>.json + aliases.json

RARITY_CODE = {
    "silver": 0,
    "kSilver": 0,
    "gold": 1,
    "kGold": 1,
    "prismatic": 2,
    "kPrismatic": 2,
}

# Attribute tag mapping for dynamic counter-item filtering (independent of hardcoded item IDs)
TAG_TO_CODE = {
    "Armor": "arm",
    "SpellBlock": "mr",
    "MagicResist": "mr",
    # ZA 物品里 Damage / SpellDamage 是伤害类型的主要标记；不映射的话大帽子/兰德里一类
    # 纯 AP 装会变成"无标签"，在客户端的通用装候补池里被整批过滤掉。
    "Damage": "ad",
    "SpellDamage": "ap",
    "ArmorPenetration": "arpen",
    "MagicPenetration": "mpen",
    "Health": "hp",
    "LifeSteal": "ls",
    "SpellVamp": "sv",
    "AttackSpeed": "as",
    "CriticalStrike": "crit",
    "CooldownReduction": "ah",
    "AbilityHaste": "ah",
    "Slow": "slow",
    "Tenacity": "ten",
    "AntiHeal": "gw",
    "ShieldBreak": "sb",
    "Boots": "boots",
}


KIWI_QUEUE_IDS: set[int] = {2400, 2401, 2403, 2405, 2410, 2450, 3240, 3270, 3280}
CLASSIC_ARAM_QUEUE_IDS: set[int] = {450, 930, 931}


def _classify_queue(qid: int, qname: str, group: str) -> tuple[str, int]:
    """Classify CDragon queue into (mode_tag, supported_flag) without relying on absent gameMode key."""
    clean_name = qname.strip()
    if qid in KIWI_QUEUE_IDS or clean_name.startswith("海克斯大乱斗"):
        return "KIWI", 1
    if qid in CLASSIC_ARAM_QUEUE_IDS or group == "kARAM":
        return "ARAM", 0
    if "斗魂竞技场" in clean_name:
        return "CHERRY", 0
    return group or "OTHER", 0


def _data_stamp(cache_dir: Path) -> str:
    """数据新鲜度时间戳 = 源缓存里最新 json 的 mtime，而不是构建时刻。

    用 now() 会让每次重建都改字节 → 快照 sha 漂移、git diff 看不出实质变化，
    而且诊断里显示的"数据生成于"会假装数据刚更新过。取源数据 mtime 后重建是幂等的。
    """
    newest = 0.0
    for path in cache_dir.rglob("*.json"):
        try:
            newest = max(newest, path.stat().st_mtime)
        except OSError:
            continue
    if newest <= 0:
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return datetime.fromtimestamp(newest, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _compact_json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def _extract_item_tags(item_obj: dict[str, Any]) -> list[str]:
    tags: set[str] = set()
    for t in item_obj.get("tags", []):
        code = TAG_TO_CODE.get(str(t))
        if code:
            tags.add(code)
    desc = str(item_obj.get("description", ""))
    plaintext = str(item_obj.get("plaintext", ""))
    combined = desc + " " + plaintext
    if "重伤" in combined:
        tags.add("gw")
    if "护盾" in combined and ("破坏" in combined or "削减" in combined or "巨蛇" in str(item_obj.get("name", ""))):
        tags.add("sb")
    return sorted(tags)


# 六维伤害画像：多标签英雄取"最可信"的一条（Mage / Marksman 常同时带 Support）。
_DAMAGE_TAG_PRIORITY = ("Mage", "Marksman", "Assassin", "Tank", "Fighter", "Support")
_TAG_MAGIC_PRIOR = {
    "Mage": 0.88,
    "Support": 0.62,
    "Tank": 0.30,
    "Fighter": 0.18,
    "Assassin": 0.25,
    "Marksman": 0.10,
}
_TAG_DIM_BASE = {
    "burst": {"Assassin": 85, "Mage": 72, "Fighter": 58, "Marksman": 55, "Tank": 32, "Support": 38},
    "cc": {"Tank": 68, "Support": 66, "Mage": 52, "Fighter": 42, "Assassin": 28, "Marksman": 22},
    "heal": {"Support": 58, "Fighter": 44, "Tank": 38, "Mage": 22, "Assassin": 16, "Marksman": 14},
    "front": {"Tank": 90, "Fighter": 62, "Support": 42, "Assassin": 18, "Mage": 18, "Marksman": 12},
}


def _prior_magic_share(tags: list[str]) -> float:
    # 烬/卡莎这类 DDragon 同时给 Marksman+Mage（因为被动带法伤），单取 Mage 会把烬算成 60% 法伤。
    # 双标签时给中性先验，让出装份额说话。
    if "Marksman" in tags and "Mage" in tags:
        return 0.45
    for tag in _DAMAGE_TAG_PRIORITY:
        if tag in tags:
            return _TAG_MAGIC_PRIOR[tag]
    return 0.4


def _dim_base(dim: str, tags: list[str]) -> int:
    return max((_TAG_DIM_BASE[dim].get(t, 0) for t in tags), default=40)


def _build_damage_profile(
    hero_items_out: dict[str, list[list[Any]]],
    dd_items: dict[str, Any],
    heroes_out: dict[str, Any],
) -> dict[str, list[int]]:
    """六维 phys/magic/burst/cc/heal/front（0–100 整数）。

    phys/magic 用「出装份额 + 标签先验对半收缩 + 钳制」，不只是出装份额：艾希（Marksman+Support）
    有 55% 的局在买残疫/帝国指令/视界专注，纯按份额会把她的伤害算成 100% 魔法，进而让敌方有艾希
    就无脑堆魔抗——这是实测过的坑。burst/cc/heal/front 是粗启发式（标签 + 出装占比），只用于展示
    与后续阵容判断，不单独驱动推荐，所以产物里标 `item_share_clamped_v1` 以示估算而非实测。
    """
    tag_by_item = {iid: _extract_item_tags(obj) for iid, obj in dd_items.items()}
    out: dict[str, list[int]] = {}

    for hid, rows in hero_items_out.items():
        tags = list(heroes_out.get(hid, {}).get("tags") or [])
        phys_g = 0.0
        magic_g = 0.0
        pen_g = 0.0
        heal_g = 0.0
        front_g = 0.0
        total_g = 0.0

        for iid, games, _wins in rows[:10]:
            obj = dd_items.get(str(iid)) or {}
            it_tags = set(tag_by_item.get(str(iid), []))
            stats = obj.get("stats") or {}
            # 伤害类型按 DDragon 的数值属性判（与 build_item_rules 的流派判定同口径）：
            # 光看 tags 不可靠——大帽子/兰德里这类纯 AP 装在 ZA 里 tags 常常是空的。
            flat_ap = float(stats.get("FlatMagicDamageMod") or 0)
            flat_ad = float(stats.get("FlatPhysicalDamageMod") or 0)
            crit = float(stats.get("FlatCritChanceMod") or 0)
            raw_tags = set(obj.get("tags") or [])
            is_magic = flat_ap >= 40 or "MagicPenetration" in raw_tags or "mpen" in it_tags
            is_phys = (
                flat_ad >= 30
                or crit > 0
                or "ArmorPenetration" in raw_tags
                or "arpen" in it_tags
                or "crit" in it_tags
            )

            g = float(games)
            if g <= 0:
                continue
            total_g += g
            # 双属性装（三相/破败一类）两边都不投票，避免把混合收益算成单一伤害类型
            if is_magic and not is_phys:
                magic_g += g
            elif is_phys and not is_magic:
                phys_g += g
            if "mpen" in it_tags or "arpen" in it_tags:
                pen_g += g
            if "ls" in it_tags or "sv" in it_tags:
                heal_g += g
            if it_tags & {"hp", "arm", "mr"}:
                front_g += g

        prior = _prior_magic_share(tags)
        denom = phys_g + magic_g
        observed = (magic_g / denom) if denom > 0 else None
        # 收缩：观测值占 7 成（每行都是几万局，可信），3 成留给出装流派与伤害类型脱钩的情况
        magic = prior if observed is None else 0.7 * observed + 0.3 * prior

        is_dual_mark_mage = "Marksman" in tags and "Mage" in tags
        if is_dual_mark_mage:
            pass  # 烬（纯 AD）与卡莎（AP 流）都在这类，交给数据判断
        elif "Mage" in tags:
            magic = max(0.60, min(1.0, magic))
        elif "Marksman" in tags:
            magic = max(0.0, min(0.50, magic))
        # Tank/Fighter/Support 不做钳制：阿木木确实近乎全法伤，盖伦也确实近乎全物理

        magic_pct = max(5, min(95, int(round(magic * 100))))
        phys_pct = 100 - magic_pct

        pen_share = (pen_g / total_g) if total_g > 0 else 0.0
        heal_share = (heal_g / total_g) if total_g > 0 else 0.0
        front_share = (front_g / total_g) if total_g > 0 else 0.0

        def _clamp(v: float) -> int:
            return max(5, min(99, int(round(v))))

        out[hid] = [
            phys_pct,
            magic_pct,
            _clamp(_dim_base("burst", tags) + pen_share * 15),
            _clamp(_dim_base("cc", tags)),
            _clamp(_dim_base("heal", tags) + heal_share * 25),
            _clamp(_dim_base("front", tags) + front_share * 20),
        ]

    return out


# 每个英雄发布的常出装条数，以及「按场次额外保底」的件数
HERO_ITEMS_LIMIT = 10
HERO_ITEMS_BY_GAMES = 3
HERO_ITEMS_MIN_GAMES = 50


def select_hero_item_rows(merged: dict[str, dict[str, Any]]) -> list[list[int | str]]:
    """把一个英雄的装备样本压成 `[[itemId, games, wins], ...]`。

    先按 Wilson 下界取前 10，**再并上买得最多的 3 件**：Wilson 下界在大样本上会收敛到点估计
    （约 0.50），反而是 200 局的 59% 能算到 0.52，于是最常买的装备被挤出前 10——而这件装恰恰是
    客户端判定位最需要的一条（`inferArchetypeFromStats` 按场次加权）。

    16.23 seq25 实测：贾克斯的黄昏与黎明（120 万局）、死亡之舞（117 万局）、三相之力（104 万局）
    全部落榜，前十里塞着 640 / 1258 / 200 局的冷门高胜率装；结果他被判成法系位，
    三套物理核心装全被「定位不符」拦死。按场次补是**纯追加**，不挤掉任何原有条目。
    """
    ranked = sorted(
        merged.items(),
        key=lambda kv: wilson_lower_bound(kv[1]["wins"], kv[1]["games"]) if kv[1]["games"] >= 100 else -1.0,
        reverse=True,
    )[:HERO_ITEMS_LIMIT]
    by_games = sorted(merged.items(), key=lambda kv: kv[1]["games"], reverse=True)[:HERO_ITEMS_BY_GAMES]
    ranked_ids = {iid for iid, _ in ranked}
    ranked = ranked + [kv for kv in by_games if kv[0] not in ranked_ids]

    rows: list[list[int | str]] = []
    for iid, st in ranked:
        if st["games"] >= HERO_ITEMS_MIN_GAMES:
            rows.append([iid, st["games"], st["wins"]])
    return rows


def build_all(cache_dir: Path = CACHE_DIR, dist_dir: Path = DIST_DIR) -> dict[str, Any]:
    summary = _load_json(cache_dir / "fetch_summary.json")
    curr_patch = str(summary["curr_patch"])
    prior_patch = summary.get("prior_patch")
    curr_dd_ver = str(summary["curr_dd_ver"])

    # Load static sources
    dd_champs = _load_json(cache_dir / "ddragon" / curr_dd_ver / "champion.json")["data"]
    dd_items = _load_json(cache_dir / "ddragon" / curr_dd_ver / "item.json")["data"]
    cd_curr_list = _load_json(cache_dir / "cdragon" / curr_patch / "cherry-augments.json")
    cd_curr = {str(x["id"]): x for x in cd_curr_list}

    cd_prior: dict[str, dict[str, Any]] = {}
    if prior_patch and (cache_dir / "cdragon" / prior_patch / "cherry-augments.json").exists():
        cd_prior_list = _load_json(cache_dir / "cdragon" / prior_patch / "cherry-augments.json")
        cd_prior = {str(x["id"]): x for x in cd_prior_list}

    queues_raw = _load_json(cache_dir / "cdragon" / "queues.json")

    # Load optional ARAM balance multipliers (non-neutral entries only)
    aram_balance: dict[str, dict[str, Any]] = {}
    bal_path = cache_dir / "wiki" / "aram_balance.json"
    if bal_path.exists():
        aram_balance = _load_json(bal_path)

    # Load aramhex current patch
    ah_curr_dir = cache_dir / "aramhex" / curr_patch
    ah_meta = _load_json(ah_curr_dir / "meta.json")
    ah_augments = _load_json(ah_curr_dir / "augments.json")
    ah_heroes = _load_json(ah_curr_dir / "heroes.json")
    ah_hero_augs = _load_json(ah_curr_dir / "hero_augments.json")
    ah_core_builds = _load_json(ah_curr_dir / "core_builds.json")
    ah_hero_aug_items = _load_json(ah_curr_dir / "hero_augment_items.json")
    ah_hero_items = _load_json(ah_curr_dir / "hero_item_recommendations.json")
    ah_hero_spells = _load_json(ah_curr_dir / "hero_spells.json")

    # Load aramhex prior patch raw stats (for non-recursive prior & FDR diff)
    ah_prior_augs: dict[str, Any] = {}
    ah_prior_heroes: dict[str, Any] = {}
    ah_prior_hero_augs: dict[str, Any] = {}
    if prior_patch and (cache_dir / "aramhex" / prior_patch / "hero_augments.json").exists():
        ah_prior_dir = cache_dir / "aramhex" / prior_patch
        ah_prior_augs = _load_json(ah_prior_dir / "augments.json")
        ah_prior_heroes = _load_json(ah_prior_dir / "heroes.json")
        ah_prior_hero_augs = _load_json(ah_prior_dir / "hero_augments.json")

    # 1. Active augment pool (strictly intersected with aramhex active pool -> excludes disabled/Arena-only)
    missing_in_cd = sorted(set(ah_augments.keys()) - set(cd_curr.keys()))
    if missing_in_cd:
        raise RuntimeError(f"aramhex-data augment IDs missing from CDragon: {missing_in_cd[:20]}")

    augments_out: dict[str, Any] = {}
    aliases_out: dict[str, str | list[str]] = {}
    aug_changed_set: set[str] = set()

    def _add_alias(key: str, aug_id: str) -> None:
        if not key:
            return
        existing = aliases_out.get(key)
        if existing is None:
            aliases_out[key] = aug_id
        elif isinstance(existing, str):
            if existing != aug_id:
                aliases_out[key] = sorted([existing, aug_id], key=lambda x: int(x) if x.isdigit() else 999999)
        else:
            if aug_id not in existing:
                aliases_out[key] = sorted([*existing, aug_id], key=lambda x: int(x) if x.isdigit() else 999999)

    for aid, ah_info in sorted(ah_augments.items(), key=lambda kv: int(kv[0]) if kv[0].isdigit() else 999999):
        cd_info = cd_curr.get(aid, {})
        name = str(cd_info.get("nameTRA") or ah_info.get("name") or "")
        rarity_str = str(ah_info.get("rarity") or cd_info.get("rarity") or "silver")
        rarity_code = RARITY_CODE.get(rarity_str, 0)

        changed = False
        if aid not in ah_prior_augs:
            changed = True
        else:
            prev_cd = cd_prior.get(aid, {})
            if prev_cd:
                if (
                    prev_cd.get("nameTRA") != cd_info.get("nameTRA")
                    or prev_cd.get("summaryDescription") != cd_info.get("summaryDescription")
                    or prev_cd.get("rarity") != cd_info.get("rarity")
                ):
                    changed = True
            # Retain old name in aliases if renamed
            old_name = str(ah_prior_augs[aid].get("name") or prev_cd.get("nameTRA") or "")
            if old_name and old_name != name:
                _add_alias(normalize_title(old_name), aid)

        if changed:
            aug_changed_set.add(aid)

        augments_out[aid] = {
            "n": name,
            "r": rarity_code,
            "c": 1 if changed else 0,
        }
        _add_alias(normalize_title(name), aid)
        raw_punct_key = re.sub(r"\s+", "", unicodedata.normalize("NFKC", name).strip().lower())
        if raw_punct_key != normalize_title(name):
            _add_alias(raw_punct_key, aid)
        # Also include aramhex name if slightly different from CDragon nameTRA
        ah_name = str(ah_info.get("name") or "")
        if ah_name:
            _add_alias(normalize_title(ah_name), aid)

    # 2. Global FDR mutation detection on hero x augment pairs
    fdr_records: list[dict[str, Any]] = []
    for hid, aug_map in ah_hero_augs.items():
        prior_map = ah_prior_hero_augs.get(hid, {})
        for aid, row in aug_map.items():
            if aid not in augments_out:
                continue
            prev_row = prior_map.get(aid)
            if prev_row and int(prev_row.get("games", 0)) >= 500 and int(row.get("games", 0)) >= 500:
                fdr_records.append(
                    {
                        "key": f"{hid}:{aid}",
                        "new_wins": int(row["wins"]),
                        "new_games": int(row["games"]),
                        "old_wins": int(prev_row["wins"]),
                        "old_games": int(prev_row["games"]),
                    }
                )
    fdr_status = detect_fdr_mutations(fdr_records, q_threshold=0.05, min_games=500, min_delta=0.03)

    # 3. Heroes + fused hero_augments + per-rarity exact E[single]
    dd_champ_by_key = {str(v["key"]): v for v in dd_champs.values()}
    heroes_out: dict[str, Any] = {}
    hero_augments_out: dict[str, dict[str, list[int]]] = {}

    for hid, hinfo in ah_heroes.items():
        h_games = int(hinfo["games"])
        h_wins = int(hinfo["wins"])
        prior_h = ah_prior_heroes.get(hid)
        h_old_wr = (prior_h["wins"] / prior_h["games"]) if prior_h and prior_h.get("games", 0) > 0 else None
        h_old_g = int(prior_h["games"]) if prior_h else 0
        h_fused_wr, _ = bayesian_prior_fuse(h_wins, h_games, h_old_wr, h_old_g, alpha=1.0, n_cap=400)

        dd_c = dd_champ_by_key.get(hid, {})
        tags = dd_c.get("tags", [])
        en_id = str(dd_c.get("id", "")).strip()
        if not en_id:
            raise RuntimeError(f"Missing DDragon English id for hero {hid} ({hinfo.get('name')})")

        aug_map = ah_hero_augs.get(hid, {})
        prior_aug_map = ah_prior_hero_augs.get(hid, {})
        compact_augs: dict[str, list[int]] = {}
        rarity_sums = {0: [0.0, 0], 1: [0.0, 0], 2: [0.0, 0]}

        for aid, row in aug_map.items():
            if aid not in augments_out:
                continue
            g = int(row["games"])
            w = int(row["wins"])
            pair_key = f"{hid}:{aid}"
            mut = fdr_status.get(pair_key)

            if aid in aug_changed_set or mut == "confirmed":
                alpha = 0.0
            elif mut == "candidate":
                alpha = 0.25
            else:
                alpha = 1.0

            prev_row = prior_aug_map.get(aid)
            old_raw_wr = (prev_row["wins"] / prev_row["games"]) if prev_row and prev_row.get("games", 0) > 0 else None
            old_raw_g = int(prev_row["games"]) if prev_row else 0
            fused_wr, eff_n = bayesian_prior_fuse(w, g, old_raw_wr, old_raw_g, alpha=alpha, n_cap=400)

            delta_bps = int(round((fused_wr - h_fused_wr) * 10000))
            fused_wr_bps = int(round(fused_wr * 10000))
            tier = sample_tier(g)
            flag = (
                (1 if (aid in aug_changed_set or mut == "confirmed") else 0)
                | (2 if tier == "insufficient" else 0)
                | (4 if tier == "low" else 0)
            )
            # Compact 4-int tuple: [games, wins, fused_wr_bps, flags]
            # (client computes delta_bps = fused_wr_bps - hero.b and wilson_lower_bound(w, g) in <1ms)
            compact_augs[aid] = [g, w, fused_wr_bps, flag]

            r_code = augments_out[aid]["r"]
            if g >= 100:
                rarity_sums[r_code][0] += fused_wr
                rarity_sums[r_code][1] += 1

        # Exact single-slot pool mean E[single] per rarity (basis points, 0..10000)
        e_single_bps = [
            int(round((rarity_sums[r][0] / rarity_sums[r][1]) * 10000)) if rarity_sums[r][1] > 0 else int(round(h_fused_wr * 10000))
            for r in (0, 1, 2)
        ]

        hero_entry: dict[str, Any] = {
            "en": en_id,
            "n": hinfo["name"],
            "t": hinfo["title"],
            "tags": tags,
            "g": h_games,
            "w": h_wins,
            "rk": int(hinfo.get("rank", 0)),
            "b": int(round(h_fused_wr * 10000)),
            "es": e_single_bps,
        }
        if hid in aram_balance and aram_balance[hid]:
            hero_entry["bal"] = aram_balance[hid]
        heroes_out[hid] = hero_entry
        hero_augments_out[hid] = compact_augs

    # 4. Items, core_builds, merged hero_items, hero_augment_items, hero_spells
    active_item_ids: set[str] = set(dd_items.keys())
    referenced_items: set[str] = set()

    core_builds_out: dict[str, list[list[Any]]] = {}
    for hid, builds in ah_core_builds.items():
        valid_builds = []
        for b in builds:
            its = [str(i) for i in b.get("items", []) if str(i) in active_item_ids]
            if len(its) == len(b.get("items", [])) and its:
                # 第 4 位：选择率（万分比整数）。上游 pick 是该套在"该英雄全部有出装记录的局"里的占比，
                # 用来区分"热门但胜率一般"与"冷门但真强"，此前被我们整表丢弃。
                valid_builds.append(
                    [
                        its,
                        int(b["games"]),
                        int(b["wins"]),
                        int(round(float(b.get("pick") or 0) * 10000)),
                    ]
                )
        # 按 Wilson 下界排序再截断：上游近似按点估计胜率排，直接把前 5 套搬过来会让
        # 1000–4000 局的冷门高胜率套排在 2 万局的正经套前面（下界能自动扣掉小样本的运气）。
        # hero_items 早就是这个口径，这里与之统一。
        valid_builds.sort(
            key=lambda e: (
                wilson_lower_bound(e[2], e[1]) if e[1] > 0 else -1.0,
                e[1],
            ),
            reverse=True,
        )
        if valid_builds:
            core_builds_out[hid] = valid_builds[:5]
            for e in valid_builds[:5]:
                referenced_items.update(e[0])

    hero_items_out: dict[str, list[list[int | str]]] = {}
    for hid, imap in ah_hero_items.items():
        filtered = {iid: row for iid, row in imap.items() if iid in active_item_ids}
        merged = merge_tear_items(filtered)
        rows = select_hero_item_rows(merged)
        for iid, _games, _wins in rows:
            referenced_items.add(str(iid))
        if rows:
            hero_items_out[hid] = rows

    hero_aug_items_out: dict[str, dict[str, list[list[int | str]]]] = {}
    for hid, amap in ah_hero_aug_items.items():
        h_out: dict[str, list[list[int | str]]] = {}
        for aid, obj in amap.items():
            if aid not in augments_out:
                continue
            items_list = obj.get("items", [])
            top_items = []
            for it in items_list:
                iid = str(it.get("item", ""))
                if iid in active_item_ids and int(it.get("games", 0)) >= 100:
                    # 第 4/5 位：同组对照组（选了该强化的其余对局）的局数与胜数。
                    # 全组共用同一个 control 值，但按行携带可避免客户端做组级状态机。
                    ctrl = it.get("control") or {}
                    top_items.append(
                        [
                            iid,
                            int(it["games"]),
                            int(it["wins"]),
                            int(ctrl.get("games") or 0),
                            int(ctrl.get("wins") or 0),
                        ]
                    )
                    referenced_items.add(iid)
                if len(top_items) >= 3:
                    break
            if top_items:
                h_out[aid] = top_items
        if h_out:
            hero_aug_items_out[hid] = h_out

    hero_spells_out: dict[str, list[list[Any]]] = {}
    for hid, smap in ah_hero_spells.items():
        ranked_s = sorted(smap.items(), key=lambda kv: int(kv[1].get("games", 0)), reverse=True)[:4]
        hero_spells_out[hid] = [[sp, int(st["games"]), int(st["wins"])] for sp, st in ranked_s]

    # 六维伤害画像（P1-5）：由出装份额 + 标签先验钳制得到，客户端再可用本地对局实测值覆盖
    damage_profile_out = _build_damage_profile(hero_items_out, dd_items, heroes_out)

    # Include buildable counter/recipe items + referenced items (excluding deprecated/unpurchasable noise)
    items_out: dict[str, Any] = {}
    # Expand recipe tree one level so death prompt always has component prices
    queue_expand = list(referenced_items)
    seen_expand = set(referenced_items)
    while queue_expand:
        cur_id = queue_expand.pop()
        obj = dd_items.get(cur_id)
        if not obj:
            continue
        for comp in obj.get("from", []):
            if str(comp) in active_item_ids and str(comp) not in seen_expand:
                seen_expand.add(str(comp))
                queue_expand.append(str(comp))

    for iid, obj in dd_items.items():
        tags = _extract_item_tags(obj)
        is_purchasable = obj.get("gold", {}).get("purchasable", False)
        maps = obj.get("maps", {})
        # Keep items referenced in builds/recs, recipe components, or ARAM counter-items
        if iid in seen_expand or (is_purchasable and maps.get("12", False) and tags):
            items_out[iid] = {
                "n": obj.get("name", ""),
                "g": int(obj.get("gold", {}).get("total", 0)),
                "f": [str(x) for x in obj.get("from", [])],
                "t": tags,
            }

    # 5. Queues (compact mapping marking KIWI queueIds as supported; preserves first id=0 as custom)
    queues_out: dict[str, Any] = {}
    if isinstance(queues_raw, list):
        for q in queues_raw:
            qid_int = int(q.get("id", -1))
            qid = str(qid_int)
            qname = str(q.get("name", "")).strip()
            group = str(q.get("gameSelectModeGroup", ""))
            # Avoid id=0 duplicates overwriting real custom entry unless not yet set
            if qid_int == 0 and qid in queues_out:
                continue
            mode_tag, supported = _classify_queue(qid_int, qname, group)
            queues_out[qid] = {"n": qname, "m": mode_tag, "s": supported}
    elif isinstance(queues_raw, dict):
        for qid, q in queues_raw.items():
            qid_int = int(qid) if str(qid).lstrip("-").isdigit() else -1
            qname = str(q.get("name", "")).strip() if isinstance(q, dict) else str(q).strip()
            group = str(q.get("gameSelectModeGroup", "")) if isinstance(q, dict) else ""
            mode_tag, supported = _classify_queue(qid_int, qname, group)
            queues_out[str(qid)] = {"n": qname, "m": mode_tag, "s": supported}

    # 数据截止时间：只认上游 meta.json 自报的 `snapshot_at`（这批统计"到哪天为止"的唯一权威值），
    # 缺失时退到 window.end_exclusive，再缺才退回构建戳（即旧行为）。
    #
    # 为什么不能直接用 generated_at：那是源缓存文件的 mtime，本地重建时幂等，但 CI 每次
    # checkout 都是空缓存、全部重新下载，mtime 恒等于当天 → 客户端算出的"N 天前"永远接近 0，
    # OverviewPage 的 7 天金色 / 14 天红色陈旧告警一条都不会触发。16.23 这份包就是实例：
    # generated_at 2026-12-07 说"3 天前"，而 meta.snapshot_at 2026-12-01 才是"9 天前"的真相。
    bundle_generated_at = _data_stamp(cache_dir)
    data_cutoff_iso = (
        str(ah_meta.get("snapshot_at") or "").strip()
        or str((ah_meta.get("window") or {}).get("end_exclusive") or "").strip()
        or bundle_generated_at
    )

    bundle = {
        "schema_version": 1,
        "patch": curr_patch,
        "prior_patch": prior_patch,
        "dd_version": curr_dd_ver,
        "generated_at": bundle_generated_at,
        # 完整 ISO（带时区）而不是 YYYY-MM-DD：客户端按 Date.parse 算天数，
        # 纯日期会被当成 UTC 零点，硬生生多算大半天（8.9 天会显示成 9 天）。
        "data_cutoff": data_cutoff_iso,
        "fdr_confirmed_mutations": sum(1 for v in fdr_status.values() if v == "confirmed"),
        "augments": augments_out,
        "heroes": heroes_out,
        "hero_augments": hero_augments_out,
        "core_builds": core_builds_out,
        "hero_items": hero_items_out,
        "hero_augment_items": hero_aug_items_out,
        "hero_spells": hero_spells_out,
        "hero_damage_profile": damage_profile_out,
        "damage_profile_source": "item_share_clamped_v1",
        "items": items_out,
        "queues": queues_out,
    }

    dist_dir.mkdir(parents=True, exist_ok=True)
    bundle_text = _compact_json(bundle)
    aliases_text = _compact_json(aliases_out)

    bundle_path = dist_dir / f"bundle_{curr_patch}.json"
    aliases_path = dist_dir / "aliases.json"
    bundle_path.write_text(bundle_text, encoding="utf-8")
    aliases_path.write_text(aliases_text, encoding="utf-8")

    # Separate optional skill-tier bands file so core bundle stays strictly < 1 MB
    bands_out: dict[str, Any] = {"patch": curr_patch, "bands": {}}
    for bname in ("casual", "mid", "high"):
        bdir = ah_curr_dir / "bands" / bname
        if (bdir / "heroes.json").exists() and (bdir / "hero_augments.json").exists():
            bh = _load_json(bdir / "heroes.json")
            bha = _load_json(bdir / "hero_augments.json")
            bands_out["bands"][bname] = {
                "heroes": {hid: [int(v["games"]), int(v["wins"])] for hid, v in bh.items()},
                "hero_augments": {
                    hid: {
                        aid: [int(r["games"]), int(r["wins"])]
                        for aid, r in am.items()
                        if aid in augments_out and int(r["games"]) >= 50
                    }
                    for hid, am in bha.items()
                },
            }
    bands_text = _compact_json(bands_out)
    bands_path = dist_dir / f"bands_{curr_patch}.json"
    bands_path.write_text(bands_text, encoding="utf-8")

    # Check strict < 1 MB budget on core bundle + aliases
    bundle_bytes = len(bundle_text.encode("utf-8"))
    aliases_bytes = len(aliases_text.encode("utf-8"))
    total_core_bytes = bundle_bytes + aliases_bytes

    section_sizes = {
        k: len(_compact_json(v).encode("utf-8"))
        for k, v in bundle.items()
    }
    print("Section sizes (bytes):", json.dumps(section_sizes, ensure_ascii=False))
    print(
        f"Core size check: bundle_{curr_patch}.json ({bundle_bytes} B) + aliases.json ({aliases_bytes} B) "
        f"= {total_core_bytes} B ({total_core_bytes / 1024:.1f} KB) | Limit: {MAX_CORE_BYTES} B"
    )
    if total_core_bytes >= MAX_CORE_BYTES:
        raise RuntimeError(f"Core bundle + aliases exceeded 1 MB budget: {total_core_bytes} B")

    def _sha(p: Path) -> str:
        return hashlib.sha256(p.read_bytes()).hexdigest()

    # 规则表由 build_item_rules.py 单独产出并登记到 manifest.item_rules。
    # 重跑本脚本时不能把这个节点抹掉：客户端读不到 item_rules 会静默降级，
    # 出装"通用兜底"直接变空列表（见 buildAdvisor.pickFallbackTargets）。
    manifest_path = dist_dir / "manifest.json"
    carried_item_rules: dict | None = None

    def _usable_rules_node(node: object) -> dict | None:
        """登记节点必须能找到文件、且哈希仍然对得上，否则视为不可用。"""
        if not isinstance(node, dict) or not node.get("file"):
            return None
        # 补丁号必须与本次构建一致：否则升级到 16.24 时会把 16.23 的旧规则节点原样搬过去
        if str(node.get("patch") or "") != curr_patch:
            return None
        rules_file = dist_dir / str(node["file"])
        if not rules_file.exists():
            return None
        declared = node.get("sha256")
        if declared and _sha(rules_file) != declared:
            return None
        return node

    if manifest_path.exists():
        try:
            prev_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:
            prev_manifest = {}
        if isinstance(prev_manifest, dict):
            carried_item_rules = _usable_rules_node(prev_manifest.get("item_rules"))

    # 自愈：节点已经丢了（旧版本本脚本重跑过），但规则表文件还在。
    # 按文件实际内容重建登记，避免"重跑一次就永久降级成没有兜底"。
    if carried_item_rules is None:
        orphan = dist_dir / "item_rules.json"
        if orphan.exists():
            try:
                rules_doc = json.loads(orphan.read_text(encoding="utf-8"))
            except Exception:
                rules_doc = None
            # 只认与当前补丁号一致的文件，跨版本残留宁可降级也不误导客户端
            if isinstance(rules_doc, dict) and rules_doc.get("patch") == curr_patch:
                carried_item_rules = {
                    "file": orphan.name,
                    "sha256": _sha(orphan),
                    "bytes": orphan.stat().st_size,
                    "rules_version": rules_doc.get("rules_version"),
                    "patch": rules_doc.get("patch"),
                }

    min_client_ver = os.environ.get("HEX_MIN_CLIENT_VERSION", "0.1.0").strip() or "0.1.0"
    latest_client_ver = os.environ.get("HEX_LATEST_CLIENT_VERSION", "0.1.0").strip() or "0.1.0"
    client_dl_url = os.environ.get("HEX_CLIENT_DOWNLOAD_URL", "").strip()
    # manifest 里保留日期形态（设置页那句"截止 YYYY-MM-DD"直接用），完整 ISO 留在 bundle 里
    data_cutoff = os.environ.get("HEX_DATA_CUTOFF", "").strip() or bundle["data_cutoff"][:10]

    manifest = {
        "schema_version": 1,
        "min_client_version": min_client_ver,
        "latest_client_version": latest_client_ver,
        "generated_at": bundle["generated_at"],
        "data_cutoff": data_cutoff,
        "default_patch": curr_patch,
        "aliases": {"file": "aliases.json", "sha256": _sha(aliases_path), "bytes": aliases_bytes},
        "patches": {
            curr_patch: {
                "bundle": bundle_path.name,
                "sha256": _sha(bundle_path),
                "bytes": bundle_bytes,
                "bands": bands_path.name,
                "bands_sha256": _sha(bands_path),
                "bands_bytes": len(bands_text.encode("utf-8")),
            }
        },
    }
    if client_dl_url:
        manifest["client_download_url"] = client_dl_url
    if carried_item_rules is not None:
        manifest["item_rules"] = carried_item_rules
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")

    hashed_files = [bundle_path, aliases_path, bands_path, manifest_path]
    if carried_item_rules is not None:
        hashed_files.append(dist_dir / str(carried_item_rules["file"]))
    sha_lines = [
        f"{_sha(p)}  {p.name}"
        for p in sorted(hashed_files, key=lambda x: x.name)
    ]
    (dist_dir / "sha256sum.txt").write_text("\n".join(sha_lines) + "\n", encoding="utf-8", newline="\n")

    return {
        "patch": curr_patch,
        "heroes": len(heroes_out),
        "augments": len(augments_out),
        "items": len(items_out),
        "queues": len(queues_out),
        "core_bytes": total_core_bytes,
        "fdr_confirmed_mutations": bundle["fdr_confirmed_mutations"],
    }


def main() -> None:
    res = build_all()
    print("Build completed:", json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
