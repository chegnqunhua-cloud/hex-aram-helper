"""Parse official League Wiki Module:ChampionData/data for ARAM balance multipliers (stdlib only)."""

from __future__ import annotations

import json
import re
import urllib.request
from pathlib import Path
from typing import Any

WIKI_CHAMPION_DATA_URL = "https://wiki.leagueoflegends.com/en-us/Module:ChampionData/data?action=raw"
USER_AGENT = "hex-aram-helper-pipeline/1.0"

# Compact key mapping and neutral defaults (only non-neutral values are emitted to keep bundle tiny)
ARAM_KEY_SPEC: dict[str, tuple[str, float]] = {
    "dmg_dealt": ("d", 1.0),
    "dmg_taken": ("t", 1.0),
    "healing": ("h", 1.0),
    "shielding": ("s", 1.0),
    "ability_haste": ("ah", 0.0),
    "tenacity": ("ten", 1.0),
    "attack_speed": ("as", 1.0),
    "energy_regen": ("er", 1.0),
}

_BLOCK_SPLIT_RE = re.compile(r'\n  \[(?="[^"]+")')
_ID_RE = re.compile(r'\["id"\]\s*=\s*(\d+)')
_ARAM_BLOCK_RE = re.compile(r'\["aram"\]\s*=\s*\{([^}]*)\}')
_KV_RE = re.compile(r'\["([^"]+)"\]\s*=\s*(-?\d+(?:\.\d+)?)')


def parse_wiki_aram_balance(lua_text: str) -> dict[str, dict[str, float | int]]:
    """Extract {championId: {short_key: non_neutral_value}} from Module:ChampionData/data Lua."""
    result: dict[str, dict[str, float | int]] = {}
    blocks = _BLOCK_SPLIT_RE.split(lua_text)
    for blk in blocks[1:]:
        m_id = _ID_RE.search(blk)
        if not m_id:
            continue
        cid = m_id.group(1)
        m_aram = _ARAM_BLOCK_RE.search(blk)
        if not m_aram:
            continue
        compact: dict[str, float | int] = {}
        for k, raw_v in _KV_RE.findall(m_aram.group(1)):
            spec = ARAM_KEY_SPEC.get(k)
            if not spec:
                continue
            short_key, neutral = spec
            val = float(raw_v)
            if abs(val - neutral) < 1e-6:
                continue
            compact[short_key] = int(round(val)) if short_key == "ah" else round(val, 4)
        if compact:
            result[cid] = compact
    return result


def fetch_aram_balance_cache(cache_dir: Path, force: bool = False) -> dict[str, dict[str, Any]]:
    """Download and cache ARAM balance multipliers into cache/wiki/aram_balance.json."""
    out_json = cache_dir / "wiki" / "aram_balance.json"
    raw_lua = cache_dir / "wiki" / "champion_data.lua"
    if out_json.exists() and not force:
        return json.loads(out_json.read_text(encoding="utf-8"))

    out_json.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(WIKI_CHAMPION_DATA_URL, headers={"User-Agent": USER_AGENT, "Connection": "close"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        lua_text = resp.read().decode("utf-8", errors="replace")
    raw_lua.write_text(lua_text, encoding="utf-8")
    parsed = parse_wiki_aram_balance(lua_text)
    out_json.write_text(json.dumps(parsed, ensure_ascii=False, indent=2), encoding="utf-8")
    return parsed
