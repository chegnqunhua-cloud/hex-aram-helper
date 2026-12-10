"""Generate the declarative item-rule table consumed by the desktop client.

输出 `dist/item_rules.json`（随后由发布流程复制进 `client/snapshots/`）。

设计动机（对齐商业竞品 HexBox 的做法）："某英雄不能推某件装 / 某强化直接授予某件装"必须
是**带版本号的数据**，而不是散落在 `buildAdvisor.ts` 里的 if。规则表分两半：

* 机器推导：id 归一（老版重复项 → 正版）、不可购买项、装备流派（ad/ap/tank/support/neutral，
  取自 DDragon 内置属性而非稀疏标签）、纯防御混装、辅助功能装、强化 → 装备授予映射。
* 人工策展：`rules/item_rules_curated.json` 的覆盖项（流派修正、别名、额外禁用）。

用法：
    python build_item_rules.py            # 读 dist/bundle_<patch>.json
    python build_item_rules.py --bundle path/to/bundle.json
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
CACHE_DIR = ROOT / "cache"
DIST_DIR = ROOT / "dist"
CURATED_PATH = ROOT / "rules" / "item_rules_curated.json"

SCHEMA_VERSION = 1
# 22xxxx：强化直接授予、不可购买；77xxxx：老版本重复项（与正版同名不同价，且 0 样本）
NON_PURCHASABLE_PREFIXES = ("22", "77")
UPGRADE_AUGMENT_RE = ("升级", "任务")
# 与"推荐"相关的清单（禁推/辅助专属/纯防御）只收成装，组件与起手装不参与推荐，收进来只会让表失真
RECOMMEND_PRICE_FLOOR = 2000


def _load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def classify_school(item_obj: dict[str, Any]) -> str:
    """按 DDragon 内置属性判定装备流派；不看 tags（ZA 里大量装备 tags 为空）。"""
    stats = item_obj.get("stats") or {}
    tags = set(item_obj.get("tags") or [])
    ad = float(stats.get("FlatPhysicalDamageMod") or 0)
    ap = float(stats.get("FlatMagicDamageMod") or 0)
    crit = float(stats.get("FlatCritChanceMod") or 0)
    hp = float(stats.get("FlatHPPoolMod") or 0)
    armor = float(stats.get("FlatArmorMod") or 0)
    mr = float(stats.get("FlatSpellBlockMod") or 0)
    has_arpen = "ArmorPenetration" in tags
    has_mpen = "MagicPenetration" in tags

    if crit > 0 or has_arpen or ad >= 30:
        return "ad"
    if has_mpen or ap >= 40:
        return "ap"
    if hp >= 250 or armor >= 30 or mr >= 30:
        return "tank"
    return "neutral"


def classify_pure_defense(item_obj: dict[str, Any]) -> bool:
    """纯防御混装：护甲 + 魔抗 + 生命齐备且零输出属性（班德尔音管/基克的聚合/钢铁烈阳之匣）。"""
    stats = item_obj.get("stats") or {}
    ad = float(stats.get("FlatPhysicalDamageMod") or 0)
    ap = float(stats.get("FlatMagicDamageMod") or 0)
    crit = float(stats.get("FlatCritChanceMod") or 0)
    hp = float(stats.get("FlatHPPoolMod") or 0)
    armor = float(stats.get("FlatArmorMod") or 0)
    mr = float(stats.get("FlatSpellBlockMod") or 0)
    return armor > 0 and mr > 0 and hp > 0 and ad + ap == 0 and crit == 0


def _prefix(iid: str) -> str:
    return iid[:2]


def build_rules(bundle: dict[str, Any], ddragon_items: dict[str, Any], curated: dict[str, Any]) -> dict[str, Any]:
    items: dict[str, Any] = bundle["items"]
    augments: dict[str, Any] = bundle["augments"]
    heroes: dict[str, Any] = bundle.get("heroes") or {}
    games_by_item: dict[str, int] = {}
    games_by_item_tag: dict[str, dict[str, int]] = {}
    for hid, rows in (bundle.get("hero_items") or {}).items():
        tags = [t for t in (heroes.get(hid, {}).get("tags") or []) if t]
        for iid, games, _wins in rows:
            games_by_item[iid] = games_by_item.get(iid, 0) + games
            bucket = games_by_item_tag.setdefault(iid, {})
            for t in tags:
                bucket[t] = bucket.get(t, 0) + games

    # --- 1. 同名重复项归一到有样本的正版 id ---
    by_name: dict[str, list[str]] = {}
    for iid, meta in items.items():
        by_name.setdefault(meta["n"], []).append(iid)

    id_alias: dict[str, str] = {}
    for name, ids in by_name.items():
        if len(ids) < 2:
            continue

        def rank(iid: str) -> tuple[int, int, int]:
            return (
                1 if games_by_item.get(iid, 0) > 0 else 0,
                0 if _prefix(iid) in NON_PURCHASABLE_PREFIXES else 1,
                -int(iid),
            )

        ordered = sorted(ids, key=rank, reverse=True)
        canonical = ordered[0]
        for iid in ordered[1:]:
            id_alias[iid] = canonical

    # --- 2. 不可购买项 ---
    non_purchasable = sorted(
        iid for iid in items if _prefix(iid) in NON_PURCHASABLE_PREFIXES
    )
    np_set = set(non_purchasable)

    # --- 3. 流派 / 纯防御 ---
    school: dict[str, str] = {}
    pure_defense: list[str] = []
    for iid in items:
        dd = ddragon_items.get(iid)
        if not dd:
            continue
        school[iid] = classify_school(dd)
        if classify_pure_defense(dd):
            pure_defense.append(iid)

    overrides: dict[str, str] = curated.get("school_overrides") or {}
    for iid, value in overrides.items():
        if iid in items:
            school[iid] = value

    # 行为侧修正：辅助标签买家用局占比 ≥ 60%，且本体是"低法强/低血量/无攻速特效"的功能装，
    # 才判为辅助功能装。加这两个限定是因为纯属性判定会把「时光之杖」误判成辅助装，
    # 而只看买家画像又会把「瑞莱的冰晶节杖」「花晓之剑」这类法系主力装误判进来。
    support_share_floor = 0.6
    for iid, item in items.items():
        if iid not in school or int(item.get("g") or 0) < RECOMMEND_PRICE_FLOOR:
            continue
        if school[iid] == "ad":
            continue
        total = games_by_item.get(iid, 0)
        if total <= 0:
            continue
        support_games = games_by_item_tag.get(iid, {}).get("Support", 0)
        if support_games / total < support_share_floor:
            continue
        dd = ddragon_items.get(iid) or {}
        stats = dd.get("stats") or {}
        tags = set(dd.get("tags") or [])
        ap = float(stats.get("FlatMagicDamageMod") or 0)
        hp = float(stats.get("FlatHPPoolMod") or 0)
        if ap > 60 or hp > 250:
            continue
        if "OnHit" in tags or "CriticalStrike" in tags or "ArmorPenetration" in tags:
            continue
        school[iid] = "support"

    support_only = sorted(
        {iid for iid, s in school.items() if s == "support" and iid not in np_set}
        | {iid for iid in (curated.get("support_only_extra") or []) if iid in items}
    )

    # --- 4. 强化 → 装备授予（升级 / 任务 / 同名授予） ---
    name_to_id: dict[str, str] = {}
    for name, ids in by_name.items():
        name_to_id[name] = id_alias.get(ids[0], ids[0])

    target_alias: dict[str, str] = curated.get("augment_target_alias") or {}
    grants: dict[str, list[str]] = {}
    for aid, aug in augments.items():
        name = str(aug.get("n") or "")
        if not name:
            continue
        target_id: str | None = None
        for prefix in UPGRADE_AUGMENT_RE:
            if name.startswith(prefix) and "：" in name:
                target_name = name.split("：", 1)[1].strip()
                target_id = target_alias.get(target_name) or name_to_id.get(target_name)
                break
        if target_id is None:
            # 强化名与某件"不可购买装备"完全同名（如 终极九头蛇 / 沃格勒特的巫师帽）→ 该强化授予它
            candidate = name_to_id.get(name)
            if candidate and candidate in np_set:
                target_id = candidate
        if target_id and target_id in items:
            grants[aid] = [target_id]
    for aid, ids in (curated.get("grants_extra") or {}).items():
        if aid in augments:
            grants[aid] = [i for i in ids if i in items]

    # --- 5. 定位禁推策略（数据，不写死在客户端） ---
    def _completed(ids: set[str]) -> list[str]:
        return sorted(i for i in ids if int(items[i].get("g") or 0) >= RECOMMEND_PRICE_FLOOR)

    archetype_block = {
        "ap": _completed({iid for iid, s in school.items() if s == "ad"}),
        "ad": _completed({iid for iid, s in school.items() if s == "ap"}),
        "tank": [],
    }
    pure_defense = sorted(_completed(set(pure_defense)))

    # --- 6. 强化 → 装备互斥（伤害类型转换 / 硬禁 / 沉底） ---
    # 解决的是"选完强化后，按英雄定位挑出来的装备已经失效"：例如「物理转魔法」后护甲穿透
    # 整段归零，但 archetype_block 仍按物理位放行穿甲装。这里只做校验与透传，判定放在客户端
    # 的 evaluateItemGates —— 选品(pickCoreBuild)与门控文案共用同一函数，避免出现
    # "推荐了这件装、又给它挂一条禁用理由"的自相矛盾。
    augment_conflicts: dict[str, dict[str, Any]] = {}
    for aid, rule in (curated.get("augment_conflicts") or {}).items():
        if aid not in augments:
            raise SystemExit(f"augment_conflicts 引用了不存在的强化 id: {aid}")
        damage_type = rule.get("damage_type")
        if damage_type not in (None, "magic", "phys"):
            raise SystemExit(f"augment_conflicts[{aid}].damage_type 只能是 magic/phys，实际 {damage_type!r}")
        block_ids = [str(i) for i in (rule.get("block") or [])]
        demote_ids = [str(i) for i in (rule.get("demote") or [])]
        unknown = [i for i in block_ids + demote_ids if i not in items]
        if unknown:
            raise SystemExit(f"augment_conflicts[{aid}] 引用了不存在的装备 id: {unknown}")
        # 组件与起手装不参与推荐，写进来只会让规则"看起来生效、实际永远命中不了"
        too_cheap = [i for i in block_ids + demote_ids if int(items[i].get("g") or 0) < RECOMMEND_PRICE_FLOOR]
        if too_cheap:
            raise SystemExit(f"augment_conflicts[{aid}] 含非成装 id（价格<{RECOMMEND_PRICE_FLOOR}）: {too_cheap}")
        entry: dict[str, Any] = {}
        if damage_type:
            entry["damage_type"] = damage_type
        if block_ids:
            entry["block"] = sorted(set(block_ids))
        if demote_ids:
            entry["demote"] = sorted(set(demote_ids))
        if rule.get("note"):
            entry["note"] = str(rule["note"])
        augment_conflicts[aid] = entry

    unresolved = [aid for aid in grants if not grants[aid]]

    return {
        "schema_version": SCHEMA_VERSION,
        "rules_version": str(curated.get("rules_version") or ""),
        "patch": str(bundle.get("patch") or ""),
        "generated_at": str(bundle.get("generated_at") or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")),
        "id_alias": dict(sorted(id_alias.items())),
        "non_purchasable": non_purchasable,
        "school": dict(sorted(school.items())),
        "pure_defense": sorted(pure_defense),
        "support_only": support_only,
        "archetype_block": archetype_block,
        "grants": dict(sorted(grants.items())),
        "augment_conflicts": dict(sorted(augment_conflicts.items())),
        "stats": {
            "items": len(items),
            "aliased": len(id_alias),
            "non_purchasable": len(non_purchasable),
            "support_only": len(support_only),
            "pure_defense": len(pure_defense),
            "grants": len(grants),
            "augment_conflicts": len(augment_conflicts),
            "schools": {k: sum(1 for s in school.values() if s == k) for k in ("ad", "ap", "tank", "support", "neutral")},
            "grants_without_target": unresolved,
        },
    }


def register_in_manifest(out: Path, rules: dict[str, Any]) -> None:
    """把规则表登记进同目录的 manifest.json 与 sha256sum.txt（存在则更新，保持发布流程可重复）。"""
    import hashlib

    manifest_path = out.parent / "manifest.json"
    if not manifest_path.exists():
        return
    manifest = _load_json(manifest_path)
    manifest["item_rules"] = {
        "file": out.name,
        "sha256": hashlib.sha256(out.read_bytes()).hexdigest(),
        "bytes": out.stat().st_size,
        "rules_version": rules["rules_version"],
        "patch": rules["patch"],
    }
    order = ["schema_version", "min_client_version", "latest_client_version", "default_patch", "aliases", "patches", "item_rules"]
    manifest = {k: manifest[k] for k in order if k in manifest}
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")

    sha_path = out.parent / "sha256sum.txt"
    if sha_path.exists():
        names = [line.split("  ", 1)[-1] for line in sha_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        names = sorted(set(names) | {out.name})
        lines = [f"{hashlib.sha256((out.parent / n).read_bytes()).hexdigest()}  {n}" for n in names]
        sha_path.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")


def main() -> None:
    parser = argparse.ArgumentParser(description="Build declarative item rules table.")
    parser.add_argument("--bundle", type=Path, default=None, help="bundle_<patch>.json 路径")
    parser.add_argument("--ddragon-dir", type=Path, default=None, help="cache/ddragon/<ver> 目录")
    parser.add_argument("--out", type=Path, default=DIST_DIR / "item_rules.json")
    args = parser.parse_args()

    bundle_path = args.bundle
    if bundle_path is None:
        candidates = sorted(DIST_DIR.glob("bundle_*.json"))
        if not candidates:
            raise SystemExit("未找到 dist/bundle_*.json，请先运行 build_bundle.py")
        bundle_path = candidates[-1]
    bundle = _load_json(bundle_path)

    dd_dir = args.ddragon_dir
    if dd_dir is None:
        versions = sorted(p for p in (CACHE_DIR / "ddragon").glob("*") if p.is_dir() and (p / "item.json").exists())
        if not versions:
            raise SystemExit("未找到 cache/ddragon/*/item.json，请先运行 fetch_sources.py")
        # 优先取与本 bundle Patch 同版本的缓存目录，而不是写死 16.23.1：
        # 写死会导致升级到 16.24 后仍静默读 16.23 的装备表（新装备缺失、改版装备判定失真）。
        bundle_patch = str(bundle.get("patch") or "")
        pinned = next(
            (p for p in reversed(versions) if bundle_patch and p.name.startswith(bundle_patch + ".")),
            None,
        )
        if pinned is None and bundle_patch:
            print(f"[warn] cache/ddragon 里没有与 bundle.patch={bundle_patch} 同版本的目录，退回最新缓存 {versions[-1].name}")
        dd_dir = pinned or versions[-1]
    ddragon_items = _load_json(Path(dd_dir) / "item.json")["data"]

    curated = _load_json(CURATED_PATH)
    if curated.get("reviewed_patch") and str(curated["reviewed_patch"]) != str(bundle.get("patch")):
        raise SystemExit(
            f"策展规则版本不匹配：curated.reviewed_patch={curated['reviewed_patch']} bundle.patch={bundle.get('patch')}"
        )

    rules = build_rules(bundle, ddragon_items, curated)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(rules, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    register_in_manifest(out, rules)
    print(
        "item_rules built:",
        json.dumps(
            {
                "out": str(out),
                "bytes": out.stat().st_size,
                "rules_version": rules["rules_version"],
                **rules["stats"],
            },
            ensure_ascii=False,
        ),
    )


if __name__ == "__main__":
    sys.exit(main())
