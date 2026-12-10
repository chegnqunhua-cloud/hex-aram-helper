"""Fetch and cache DDragon, CommunityDragon, and czgreat/aramhex-data sources (stdlib only)."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from aram_balance import fetch_aram_balance_cache
CACHE_DIR = ROOT / "cache"
USER_AGENT = "hex-aram-helper-pipeline/1.0"
TIMEOUT_SEC = 30
MAX_RETRIES = 4


def _download_bytes(url: str) -> bytes:
    last_exc: Exception | None = None
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"})
            with urllib.request.urlopen(req, timeout=TIMEOUT_SEC) as resp:
                return resp.read()
        except Exception as exc:
            last_exc = exc
            if attempt < MAX_RETRIES:
                time.sleep(attempt * 1.5)
    assert last_exc is not None
    raise last_exc


def fetch_cached_json(url: str, dest: Path, force: bool = False, expected_sha256: str | None = None) -> Any:
    """Download JSON to cache if missing/forced, verifying optional sha256."""
    if dest.exists() and not force:
        raw = dest.read_bytes()
        if expected_sha256 is None or hashlib.sha256(raw).hexdigest() == expected_sha256:
            return json.loads(raw.decode("utf-8"))

    print(f"Fetching {dest.relative_to(CACHE_DIR)} ...")
    dest.parent.mkdir(parents=True, exist_ok=True)
    raw = _download_bytes(url)
    if expected_sha256 is not None:
        actual = hashlib.sha256(raw).hexdigest()
        if actual != expected_sha256:
            raise ValueError(f"SHA256 mismatch for {url}: expected {expected_sha256}, got {actual}")
    dest.write_bytes(raw)
    return json.loads(raw.decode("utf-8"))


def _match_ddragon_version(versions: list[str], patch_prefix: str) -> str:
    """Find newest DDragon version matching major.minor prefix (e.g. '16.23' -> '16.23.1')."""
    for v in versions:
        if v.startswith(f"{patch_prefix}."):
            return v
    print(
        f"WARNING: DDragon version for patch {patch_prefix} not found; falling back to latest {versions[0]}",
        file=sys.stderr,
    )
    return versions[0]


def fetch_all(force: bool = False, strict: bool = False) -> dict[str, Any]:
    """Download current and prior patch datasets into data-pipeline/cache/."""
    # 1. Resolve latest aramhex-data patch & prior patch
    aram_base = "https://raw.githubusercontent.com/czgreat/aramhex-data/main"
    latest_meta = fetch_cached_json(
        f"{aram_base}/latest.json",
        CACHE_DIR / "aramhex" / "latest.json",
        force=force,
    )
    curr_patch = str(latest_meta["patch"])
    curr_rel_path = str(latest_meta["path"])

    index_data = fetch_cached_json(
        f"{aram_base}/index.json",
        CACHE_DIR / "aramhex" / "index.json",
        force=force,
    )
    # Determine prior regular patch cleanly
    prior_patch = None
    patches_list = index_data.get("patches") if isinstance(index_data, dict) else None
    if isinstance(patches_list, list):
        normal_patches = [
            str(p.get("patch"))
            for p in patches_list
            if isinstance(p, dict) and p.get("patch") and "-" not in str(p.get("patch"))
        ]
        if curr_patch in normal_patches:
            idx = normal_patches.index(curr_patch)
            if idx + 1 < len(normal_patches):
                prior_patch = normal_patches[idx + 1]
            elif idx > 0:
                prior_patch = normal_patches[idx - 1]
    if prior_patch is None:
        parts = curr_patch.split(".")
        if len(parts) == 2 and parts[1].isdigit() and int(parts[1]) > 1:
            prior_patch = f"{parts[0]}.{int(parts[1]) - 1}"

    # 2. DDragon versions + zh_CN champion & item for current & prior patch
    dd_versions = fetch_cached_json(
        "https://ddragon.leagueoflegends.com/api/versions.json",
        CACHE_DIR / "ddragon" / "versions.json",
        force=force,
    )
    curr_dd_ver = _match_ddragon_version(dd_versions, curr_patch)
    for dd_ver in sorted({curr_dd_ver, _match_ddragon_version(dd_versions, prior_patch or curr_patch)}):
        fetch_cached_json(
            f"https://ddragon.leagueoflegends.com/cdn/{dd_ver}/data/zh_CN/champion.json",
            CACHE_DIR / "ddragon" / dd_ver / "champion.json",
            force=force,
        )
        fetch_cached_json(
            f"https://ddragon.leagueoflegends.com/cdn/{dd_ver}/data/zh_CN/item.json",
            CACHE_DIR / "ddragon" / dd_ver / "item.json",
            force=force,
        )

    # 3. CommunityDragon cherry-augments (current & prior) + queues.json
    fetch_cached_json(
        "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/zh_cn/v1/queues.json",
        CACHE_DIR / "cdragon" / "queues.json",
        force=force,
    )
    for cd_ver in sorted({curr_patch, prior_patch or curr_patch}):
        fetch_cached_json(
            f"https://raw.communitydragon.org/{cd_ver}/plugins/rcp-be-lol-game-data/global/zh_cn/v1/cherry-augments.json",
            CACHE_DIR / "cdragon" / cd_ver / "cherry-augments.json",
            force=force,
        )

    # 4. aramhex-data current files (with SHA-256 verification from latest.json)
    file_hashes: dict[str, Any] = latest_meta.get("files", {})
    curr_needed = [
        "meta.json",
        "augments.json",
        "heroes.json",
        "hero_augments.json",
        "core_builds.json",
        "hero_augment_items.json",
        "hero_item_recommendations.json",
        # 全量装备持有统计（{英雄: {装备: {games, wins, win_rate, low_sample}}}，约 3.3 MB）。
        # 客户端当前**没有消费**它：现有推荐与流派卡都用 core_builds / hero_item_recommendations。
        # 留着是因为下一步「按敌方阵容推装备」必须用装备口径（覆盖面比三件套大两个数量级），
        # 而两套口径不能混比——不提前落盘，到时候又要为一次 3 MB 的下载重新对齐整包 sha。
        "hero_item_holdings.json",
        "hero_spells.json",
        "item_metadata.json",
        "bands/casual/heroes.json",
        "bands/casual/hero_augments.json",
        "bands/mid/heroes.json",
        "bands/mid/hero_augments.json",
        "bands/high/heroes.json",
        "bands/high/hero_augments.json",
    ]
    for rel in curr_needed:
        sha = file_hashes.get(rel, {}).get("sha256")
        fetch_cached_json(
            f"{aram_base}/{curr_rel_path}/{rel}",
            CACHE_DIR / "aramhex" / curr_patch / rel,
            force=force,
            expected_sha256=sha,
        )

    # 5. aramhex-data prior patch raw files (for cross-patch Diff & Bayesian prior)
    if prior_patch:
        for rel in ["meta.json", "augments.json", "heroes.json", "hero_augments.json"]:
            try:
                fetch_cached_json(
                    f"{aram_base}/patches/{prior_patch}/normal/{rel}",
                    CACHE_DIR / "aramhex" / prior_patch / rel,
                    force=force,
                )
            except Exception as exc:
                if strict:
                    raise RuntimeError(f"Strict mode: prior patch {prior_patch}/{rel} fetch failed") from exc
                print(f"Warning: prior patch {prior_patch}/{rel} unavailable ({exc})", file=sys.stderr)
                prior_patch = None
                break

    # 6. Official League Wiki ARAM balance multipliers (dmg_dealt/dmg_taken/healing/shielding/ah/tenacity)
    try:
        bal_map = fetch_aram_balance_cache(CACHE_DIR, force=force)
        print(f"Fetched ARAM balance multipliers for {len(bal_map)} modified champions.")
    except Exception as exc:
        print(f"Warning: ARAM balance fetch failed ({exc}); continuing without balance table", file=sys.stderr)

    summary = {
        "curr_patch": curr_patch,
        "prior_patch": prior_patch,
        "curr_dd_ver": curr_dd_ver,
        "curr_rel_path": curr_rel_path,
    }
    (CACHE_DIR / "fetch_summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description="Fetch upstream data sources into cache/.")
    parser.add_argument("--force", action="store_true", help="Re-download even if cached.")
    parser.add_argument("--strict", action="store_true", help="Fail instead of downgrading when prior patch is unavailable.")
    args = parser.parse_args()
    summary = fetch_all(force=args.force, strict=args.strict)
    print("Fetch completed:", json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
