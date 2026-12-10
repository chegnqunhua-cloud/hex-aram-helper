"""Pure statistical, cross-patch prior, FDR, reroll, and matching helpers (stdlib only)."""

from __future__ import annotations

import math
import re
import unicodedata
from typing import Any

# Tear item evolution pairs merged to reduce survivorship / game-length bias:
# Archangel's Staff (3003) + Seraph's Embrace (3040) -> 3003
# Manamune (3004) + Muramana (3042) -> 3004
# Winter's Approach (3119) + Fimbulwinter (3121) -> 3119
TEAR_MERGE_MAP: dict[str, str] = {
    "3040": "3003",
    "3042": "3004",
    "3121": "3119",
}

TRANSMUTE_PREFIXES = ("质变：", "质变:", "转化：", "转化:", "Transmuted:", "Transmute:")


def wilson_lower_bound(wins: int, games: int, z: float = 1.96) -> float:
    """Compute Wilson score 95% confidence interval lower bound."""
    if games <= 0:
        return 0.0
    p = max(0.0, min(1.0, wins / games))
    z2 = z * z
    denom = 1.0 + z2 / games
    center = p + z2 / (2.0 * games)
    margin = z * math.sqrt((p * (1.0 - p) + z2 / (4.0 * games)) / games)
    return max(0.0, (center - margin) / denom)


def wilson_upper_bound(errors: int, total: int, z: float = 1.96) -> float:
    """Compute Wilson score 95% confidence interval upper bound (e.g. error rate)."""
    if total <= 0:
        return 1.0
    p = max(0.0, min(1.0, errors / total))
    z2 = z * z
    denom = 1.0 + z2 / total
    center = p + z2 / (2.0 * total)
    margin = z * math.sqrt((p * (1.0 - p) + z2 / (4.0 * total)) / total)
    return min(1.0, (center + margin) / denom)


def sample_tier(games: int) -> str:
    """Non-contradictory 4-level sample classification."""
    if games < 100:
        return "insufficient"
    if games < 250:
        return "low"
    if games < 1000:
        return "medium"
    return "high"


def bayesian_prior_fuse(
    new_wins: int,
    new_games: int,
    old_raw_wr: float | None,
    old_raw_games: int,
    alpha: float,
    n_cap: int = 400,
) -> tuple[float, float]:
    """Non-recursive Bayesian prior fusion using ONLY prior-patch raw unfused winrate.

    Returns (fused_win_rate, effective_n).
    """
    if new_games <= 0:
        if old_raw_wr is not None and old_raw_games > 0 and alpha > 0:
            eff_prior = alpha * min(old_raw_games, n_cap)
            return old_raw_wr, eff_prior
        return 0.5, 0.0

    if old_raw_wr is None or old_raw_games <= 0 or alpha <= 0.0:
        return new_wins / new_games, float(new_games)

    prior_n = alpha * min(old_raw_games, n_cap)
    fused = (new_wins + prior_n * old_raw_wr) / (new_games + prior_n)
    return fused, float(new_games) + prior_n


def two_proportion_p_value(w1: int, n1: int, w2: int, n2: int) -> float:
    """Two-sided z-test p-value for difference between two proportions."""
    if n1 <= 0 or n2 <= 0:
        return 1.0
    p1 = w1 / n1
    p2 = w2 / n2
    pooled = (w1 + w2) / (n1 + n2)
    se2 = pooled * (1.0 - pooled) * (1.0 / n1 + 1.0 / n2)
    if se2 <= 0.0:
        return 1.0
    z = abs(p1 - p2) / math.sqrt(se2)
    # Normal survival function via erfc
    return math.erfc(z / math.sqrt(2.0))


def detect_fdr_mutations(
    records: list[dict[str, Any]],
    q_threshold: float = 0.05,
    min_games: int = 500,
    min_delta: float = 0.03,
) -> dict[str, str]:
    """Benjamini-Hochberg FDR circuit breaker across candidate patch-over-patch shifts.

    Each record requires: key, new_wins, new_games, old_wins, old_games.
    Returns mapping {key: 'confirmed' | 'candidate'}.
    """
    candidates: list[tuple[str, float, float]] = []
    for rec in records:
        n1 = int(rec["new_games"])
        n2 = int(rec["old_games"])
        if n1 < min_games or n2 < min_games:
            continue
        w1 = int(rec["new_wins"])
        w2 = int(rec["old_wins"])
        delta = abs((w1 / n1) - (w2 / n2))
        if delta < min_delta:
            continue
        pval = two_proportion_p_value(w1, n1, w2, n2)
        candidates.append((str(rec["key"]), delta, pval))

    if not candidates:
        return {}

    # Benjamini-Hochberg across all eligible tested items (use total eligible count if provided, else m=len)
    eligible_m = sum(1 for r in records if int(r["new_games"]) >= min_games and int(r["old_games"]) >= min_games)
    m = max(len(candidates), eligible_m)
    candidates.sort(key=lambda x: x[2])

    max_pass_rank = -1
    for rank_idx, (_, _, pval) in enumerate(candidates, start=1):
        if pval <= (rank_idx / m) * q_threshold:
            max_pass_rank = rank_idx

    status: dict[str, str] = {}
    for idx, (key, _, _) in enumerate(candidates, start=1):
        if idx <= max_pass_rank:
            status[key] = "confirmed"
        else:
            status[key] = "candidate"
    return status


def merge_tear_items(item_stats: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Merge stacked Tear items into base items by summing games and wins."""
    merged: dict[str, dict[str, Any]] = {}
    for item_id, row in item_stats.items():
        target_id = TEAR_MERGE_MAP.get(str(item_id), str(item_id))
        games = int(row.get("games", 0))
        wins = int(row.get("wins", 0))
        if target_id not in merged:
            merged[target_id] = {"games": games, "wins": wins}
        else:
            merged[target_id]["games"] += games
            merged[target_id]["wins"] += wins
    return merged


def normalize_title(text: str) -> str:
    """Normalize OCR/title strings (NFKC, lowercase, strip spaces and trailing punctuation)."""
    s = unicodedata.normalize("NFKC", text).strip().lower()
    s = re.sub(r"\s+", "", s)
    s = re.sub(r"[。，、；：？！.!?,;:'\"`·]+$", "", s)
    return s


def match_augment_title(
    raw_text: str,
    exact_index: dict[str, str | list[str]],
    alias_index: dict[str, str | list[str]],
) -> tuple[list[str], str]:
    """Exact-first lookup protecting standalone '质变：混沌/黄金阶/棱彩阶' before stripping prefix.

    Checks whitespace-stripped raw key (preserving punctuation like '！') before normalized key.
    Returns (candidate_augment_ids, match_mode).
    """
    raw_clean = re.sub(r"\s+", "", unicodedata.normalize("NFKC", raw_text).strip().lower())
    norm = normalize_title(raw_text)

    def _as_list(val: str | list[str]) -> list[str]:
        return [val] if isinstance(val, str) else list(val)

    for key in (raw_clean, norm):
        if key in exact_index:
            cands = _as_list(exact_index[key])
            return cands, ("exact" if len(cands) == 1 else "ambiguous")
    for key in (raw_clean, norm):
        if key in alias_index:
            cands = _as_list(alias_index[key])
            return cands, ("alias" if len(cands) == 1 else "ambiguous")

    for prefix in TRANSMUTE_PREFIXES:
        norm_prefix = normalize_title(prefix)
        raw_stripped = raw_text.strip()
        if raw_stripped.lower().startswith(prefix.lower()):
            stripped = normalize_title(raw_stripped[len(prefix):])
            if stripped in exact_index:
                return _as_list(exact_index[stripped]), "transmuted_exact"
            if stripped in alias_index:
                return _as_list(alias_index[stripped]), "transmuted_alias"
        elif norm.startswith(norm_prefix) and len(norm) > len(norm_prefix):
            stripped = norm[len(norm_prefix):]
            if stripped in exact_index:
                return _as_list(exact_index[stripped]), "transmuted_exact"
            if stripped in alias_index:
                return _as_list(alias_index[stripped]), "transmuted_alias"

    return [], "unmatched"


def reroll_slot_advice(
    slot_win_rates: list[float],
    rerolled_flags: list[bool],
    pool_means: list[float],
    margin: float = 0.01,
) -> list[str]:
    """Exact per-slot 1-time free reroll advice based on single-card pool mean E[single].

    - Non-best unrerolled slot: zero downside -> '先刷博上限'
    - Best unrerolled slot >= E[single] - margin -> '保底别换'
    - Best unrerolled slot < E[single] - margin and other slots already rerolled -> '保底也烂·换'
    - Already rerolled slot -> '已刷新'
    """
    if not slot_win_rates:
        return []
    best_idx = max(range(len(slot_win_rates)), key=lambda i: slot_win_rates[i])
    others_all_used = all(rerolled_flags[i] for i in range(len(slot_win_rates)) if i != best_idx)

    advice: list[str] = []
    for idx, wr in enumerate(slot_win_rates):
        if rerolled_flags[idx]:
            advice.append("已刷新")
        elif idx != best_idx:
            advice.append("先刷博上限")
        else:
            e_single = pool_means[idx]
            if others_all_used and wr < e_single - margin:
                advice.append("保底也烂·换")
            else:
                advice.append("保底别换")
    return advice
