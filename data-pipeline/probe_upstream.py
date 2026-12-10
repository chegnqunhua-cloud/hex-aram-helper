"""M0 upstream & local environment probe (read-only, stdlib only)."""

from __future__ import annotations

import json
import subprocess
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
FIXTURES_DIR = ROOT / "fixtures"
TIMEOUT_SEC = 20
USER_AGENT = "hex-aram-helper-m0-probe/1.0"


def fetch_json(url: str) -> Any:
    """Fetch and decode JSON from a URL with explicit error reporting."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=TIMEOUT_SEC) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw)


def try_fetch_json(url: str) -> tuple[bool, Any, str]:
    """Non-throwing wrapper around fetch_json returning (ok, data, error)."""
    try:
        return True, fetch_json(url), ""
    except urllib.error.HTTPError as exc:
        return False, None, f"HTTP {exc.code}: {exc.reason}"
    except Exception as exc:
        return False, None, repr(exc)


def save_fixture(name: str, data: Any) -> None:
    """Write a JSON fixture for local inspection and unit test design."""
    FIXTURES_DIR.mkdir(parents=True, exist_ok=True)
    path = FIXTURES_DIR / name
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def probe_ddragon() -> dict[str, Any]:
    """Probe Riot Data Dragon versions, champions, and items."""
    print("=== 1. Riot Data Dragon ===")
    versions = fetch_json("https://ddragon.leagueoflegends.com/api/versions.json")
    latest_ver = versions[0]
    print(f"Latest DDragon versions: {versions[:5]}")

    champ_url = f"https://ddragon.leagueoflegends.com/cdn/{latest_ver}/data/zh_CN/champion.json"
    item_url = f"https://ddragon.leagueoflegends.com/cdn/{latest_ver}/data/zh_CN/item.json"
    champs = fetch_json(champ_url)
    items = fetch_json(item_url)

    champ_data = champs.get("data", {})
    item_data = items.get("data", {})
    print(f"Champions ({latest_ver}): {len(champ_data)} | Items: {len(item_data)}")

    sample_champ = next(iter(champ_data.values()))
    sample_item_id, sample_item = next(iter(item_data.items()))
    save_fixture(
        "ddragon_sample.json",
        {
            "version": latest_ver,
            "versions_top5": versions[:5],
            "champion_count": len(champ_data),
            "item_count": len(item_data),
            "sample_champion": sample_champ,
            "sample_item": {"id": sample_item_id, **sample_item},
        },
    )
    return {"version": latest_ver, "champions": champ_data, "items": item_data}


def probe_cdragon() -> dict[str, Any]:
    """Probe CommunityDragon zh_cn cherry-augments and any kiwi augment files."""
    print("\n=== 2. CommunityDragon ===")
    cherry_url = (
        "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/"
        "global/zh_cn/v1/cherry-augments.json"
    )
    augments = fetch_json(cherry_url)
    print(f"cherry-augments.json entries: {len(augments)}")

    kiwi_candidates = [
        "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/zh_cn/v1/kiwi-augments.json",
        "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/zh_cn/v1/aram-mayhem-augments.json",
    ]
    for url in kiwi_candidates:
        ok, data, err = try_fetch_json(url)
        print(f"Probe {url.rsplit('/', 1)[-1]}: {'FOUND (' + str(len(data)) + ')' if ok else err}")

    rarities: dict[str, int] = {}
    disabled_count = 0
    key_union: set[str] = set()
    by_id: dict[str, dict[str, Any]] = {}
    for entry in augments:
        key_union.update(entry.keys())
        r = str(entry.get("rarity"))
        rarities[r] = rarities.get(r, 0) + 1
        if entry.get("disabled") or entry.get("isDisabled") or entry.get("enabled") is False:
            disabled_count += 1
        aid = str(entry.get("id"))
        by_id[aid] = entry

    print(f"CDragon keys: {sorted(key_union)}")
    print(f"Rarity distribution: {rarities}")
    print(f"Explicit disabled flags count: {disabled_count}")

    save_fixture(
        "cdragon_augments_sample.json",
        {
            "total": len(augments),
            "keys": sorted(key_union),
            "rarities": rarities,
            "disabled_count": disabled_count,
            "samples": augments[:5],
        },
    )
    return {"augments": augments, "by_id": by_id}


def probe_aramhex_data(cdragon_by_id: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Probe czgreat/aramhex-data repository structure, schemas, and ID reconciliation."""
    print("\n=== 3. czgreat/aramhex-data ===")
    repo_info = fetch_json("https://api.github.com/repos/czgreat/aramhex-data")
    branch = repo_info.get("default_branch", "main")
    raw_base = f"https://raw.githubusercontent.com/czgreat/aramhex-data/{branch}"
    print(f"Default branch: {branch}")

    root_tree = fetch_json("https://api.github.com/repos/czgreat/aramhex-data/contents/")
    root_names = [f"{item['name']} ({item['type']})" for item in root_tree]
    print(f"Root entries: {root_names}")

    latest = fetch_json(f"{raw_base}/latest.json")
    print(f"latest.json keys: {list(latest.keys())}")
    print(f"latest.json content: {json.dumps(latest, ensure_ascii=False)}")

    # Locate the base directory from latest.json
    base_dir = latest.get("path") or latest.get("dir") or latest.get("base_path")
    if not base_dir:
        patch = latest.get("patch") or latest.get("version")
        if patch:
            base_dir = f"patches/{patch}/normal"
    print(f"Resolved dataset path: {base_dir}")

    dir_listing: list[str] = []
    if base_dir:
        ok, entries, err = try_fetch_json(
            f"https://api.github.com/repos/czgreat/aramhex-data/contents/{base_dir}"
        )
        if ok and isinstance(entries, list):
            dir_listing = [f"{e['name']} ({e['type']})" for e in entries]
            print(f"Files under {base_dir}: {dir_listing}")
        else:
            print(f"Listing {base_dir} failed: {err}")

    # Probe patches directory for prior patches
    ok_patches, patches_list, _ = try_fetch_json(
        "https://api.github.com/repos/czgreat/aramhex-data/contents/patches"
    )
    patch_dirs = [p["name"] for p in patches_list] if ok_patches and isinstance(patches_list, list) else []
    print(f"Available patches in repo: {patch_dirs}")

    # Inspect meta.json, heroes.json, hero_augments.json, and check bands/items/destiny
    meta = None
    heroes = None
    hero_augments = None
    extra_files: dict[str, Any] = {}
    if base_dir:
        for fname in ["meta.json", "heroes.json", "hero_augments.json", "augments.json", "items.json", "builds.json", "destiny.json"]:
            ok, data, err = try_fetch_json(f"{raw_base}/{base_dir}/{fname}")
            if ok:
                print(f"  [OK] {fname} (type={type(data).__name__}, len={len(data)})")
                if fname == "meta.json":
                    meta = data
                elif fname == "heroes.json":
                    heroes = data
                elif fname == "hero_augments.json":
                    hero_augments = data
                else:
                    extra_files[fname] = f"len={len(data)}"
            else:
                print(f"  [--] {fname}: {err}")

        # Check bands directory (either under base_dir or patch dir)
        patch_root = base_dir.rsplit("/", 1)[0] if "/" in base_dir else base_dir
        for band_parent in [base_dir, patch_root]:
            ok_b, b_entries, _ = try_fetch_json(
                f"https://api.github.com/repos/czgreat/aramhex-data/contents/{band_parent}/bands"
            )
            if ok_b and isinstance(b_entries, list):
                print(f"Bands under {band_parent}/bands: {[b['name'] for b in b_entries]}")

    # Extract augment IDs from hero_augments.json & reconcile with CDragon
    upstream_aug_ids: set[str] = set()
    sample_hero_entry = None
    sample_aug_entry = None

    if isinstance(heroes, dict) and heroes:
        k0 = next(iter(heroes))
        sample_hero_entry = {"key": k0, "val": heroes[k0]}
    elif isinstance(heroes, list) and heroes:
        sample_hero_entry = heroes[0]

    if isinstance(hero_augments, dict):
        # Could be {"157": {"augments": {...}}} or {"157": [...]} or {"data": ...}
        top_keys = list(hero_augments.keys())
        print(f"hero_augments top-level sample keys (first 5): {top_keys[:5]}")
        first_k = next(iter(hero_augments))
        first_v = hero_augments[first_k]
        sample_aug_entry = {"hero_key": first_k, "value_type": type(first_v).__name__}
        if isinstance(first_v, dict):
            sub_keys = list(first_v.keys())
            sample_aug_entry["sub_keys_sample"] = sub_keys[:5]
            if sub_keys:
                sample_aug_entry["first_sub_val"] = first_v[sub_keys[0]]
            # Collect augment IDs across all heroes
            for hk, hv in hero_augments.items():
                if isinstance(hv, dict):
                    if "augments" in hv and isinstance(hv["augments"], (dict, list)):
                        items = hv["augments"].keys() if isinstance(hv["augments"], dict) else [str(x.get("id") or x.get("augment_id")) for x in hv["augments"] if isinstance(x, dict)]
                        upstream_aug_ids.update(str(x) for x in items)
                    else:
                        for ak, av in hv.items():
                            if isinstance(av, dict) and any(f in av for f in ("games", "wins", "win_rate", "picks")):
                                upstream_aug_ids.add(str(ak))
                            elif isinstance(av, list):
                                for row in av:
                                    if isinstance(row, dict):
                                        aid = row.get("id") or row.get("augment_id") or row.get("augmentId")
                                        if aid is not None:
                                            upstream_aug_ids.add(str(aid))
                elif isinstance(hv, list):
                    for row in hv:
                        if isinstance(row, dict):
                            aid = row.get("id") or row.get("augment_id") or row.get("augmentId")
                            if aid is not None:
                                upstream_aug_ids.add(str(aid))
        elif isinstance(first_v, list):
            sample_aug_entry["first_elem"] = first_v[0] if first_v else None
            for hv in hero_augments.values():
                if isinstance(hv, list):
                    for row in hv:
                        if isinstance(row, dict):
                            aid = row.get("id") or row.get("augment_id") or row.get("augmentId")
                            if aid is not None:
                                upstream_aug_ids.add(str(aid))

    cdragon_ids = set(cdragon_by_id.keys())
    matched = upstream_aug_ids & cdragon_ids
    only_upstream = sorted(upstream_aug_ids - cdragon_ids)
    only_cdragon = sorted(cdragon_ids - upstream_aug_ids)

    print("\n=== 4. 100% Augment ID Reconciliation ===")
    print(f"Upstream unique augment IDs: {len(upstream_aug_ids)}")
    print(f"CDragon unique augment IDs: {len(cdragon_ids)}")
    print(f"Matched IDs: {len(matched)}")
    print(f"In upstream but MISSING from CDragon ({len(only_upstream)}): {only_upstream[:20]}")
    print(f"In CDragon but ABSENT from upstream ({len(only_cdragon)}): {only_cdragon[:20]}")

    only_cdragon_names = [
        {"id": cid, "name": cdragon_by_id[cid].get("nameTRA") or cdragon_by_id[cid].get("name"), "rarity": cdragon_by_id[cid].get("rarity")}
        for cid in only_cdragon
    ]

    save_fixture(
        "aramhex_probe.json",
        {
            "branch": branch,
            "root_entries": root_names,
            "latest": latest,
            "resolved_base_dir": base_dir,
            "dir_listing": dir_listing,
            "patch_dirs": patch_dirs,
            "extra_files": extra_files,
            "meta": meta,
            "sample_hero": sample_hero_entry,
            "sample_hero_augment": sample_aug_entry,
            "reconciliation": {
                "upstream_count": len(upstream_aug_ids),
                "cdragon_count": len(cdragon_ids),
                "matched_count": len(matched),
                "only_upstream": only_upstream,
                "only_cdragon": only_cdragon_names,
            },
        },
    )
    return {"latest": latest, "patch_dirs": patch_dirs, "reconciliation_matched": len(matched)}


def probe_local_lol() -> None:
    """Non-fatally check if local LeagueClientUx.exe / League of Legends.exe is running."""
    print("\n=== 5. Local LOL Process Check (Read-Only) ===")
    try:
        out = subprocess.check_output(
            ["tasklist", "/FO", "CSV", "/NH"],
            text=True,
            timeout=5,
            errors="ignore",
        )
        matches = [
            line.strip()
            for line in out.splitlines()
            if "LeagueClientUx.exe" in line or "League of Legends.exe" in line
        ]
        if not matches:
            print("LOL client/game is NOT currently running (clean check).")
        else:
            print("Running LOL processes:")
            for line in matches:
                print(" ", line)
    except Exception as exc:
        print(f"Process check skipped/failed cleanly: {exc}")


def main() -> None:
    probe_ddragon()
    cdragon = probe_cdragon()
    probe_aramhex_data(cdragon["by_id"])
    probe_local_lol()


if __name__ == "__main__":
    main()
