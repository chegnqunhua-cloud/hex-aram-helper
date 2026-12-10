"""4-stage closed-set Chinese augment matching with Transmute prefix protection."""

from __future__ import annotations

import json
import math
import os
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from pypinyin import Style, lazy_pinyin
from rapidfuzz import fuzz


PUNCT_RE = re.compile(r"[\s·•・\-—_:：,，.。!！?？'\"“”‘’()（）\[\]【】]+")
TRANSMUTE_PREFIX_RE = re.compile(r"^(?:质变|转化|transmuted)\s*[:：]?\s*", re.IGNORECASE)
PURE_NUMERIC_UNIT_RE = re.compile(r"^[+\-]?\d+(?:[.,]\d+)?\s*(?:%|秒|s|ms|层|次|点|金币|g)?$", re.IGNORECASE)
RATIO_TEXT_RE = re.compile(r"^\d+\s*/\s*\d+$")
OCR_HOMOGLYPH_TRANS = str.maketrans("鸣己未曰千士", "呜已末日干土")


def normalize_title(text: str) -> str:
    """Normalize augment text: NFKC -> lower -> strip spaces & punctuation."""
    s = unicodedata.normalize("NFKC", text).strip().lower()
    return PUNCT_RE.sub("", s)


def raw_punct_key(text: str) -> str:
    """Normalize width/case/spaces while keeping punctuation (distinguishes 3004 罪恶快感！)."""
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text).strip().lower())


def to_pinyin_key(text: str) -> str:
    norm = normalize_title(text)
    if not norm:
        return ""
    return "".join(lazy_pinyin(norm, style=Style.NORMAL, errors="default"))


def is_noise_text(text: str) -> bool:
    """5-category OCR noise rejection before closed-set lookup."""
    s = unicodedata.normalize("NFKC", text).strip()
    if not s:
        return True
    if RATIO_TEXT_RE.match(s):
        return True
    if PURE_NUMERIC_UNIT_RE.match(s):
        return True
    norm = normalize_title(s)
    if len(norm) < 2:
        return True
    if len(norm) > 20:
        return True
    return False


def compute_icon_histogram(rgb_patch: Any) -> list[float]:
    """Compute a normalized 24-bin RGB color histogram for auxiliary icon disambiguation."""
    import numpy as np

    arr = np.asarray(rgb_patch)
    if arr.size == 0 or arr.ndim != 3:
        return []
    bins: list[float] = []
    for ch in range(3):
        hist, _ = np.histogram(arr[:, :, ch], bins=8, range=(0, 256))
        bins.extend(float(x) for x in hist)
    norm = math.sqrt(sum(v * v for v in bins))
    if norm <= 1e-9:
        return [0.0 for _ in bins]
    return [v / norm for v in bins]


def cosine_similarity(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    return sum(x * y for x, y in zip(a, b))


@dataclass
class MatchResult:
    raw_text: str
    augment_id: str | None
    matched_name: str | None
    mode: str  # user_alias | exact | transmuted_exact | fuzzy | pinyin | icon_disambiguated | ambiguous | unmatched | noise
    score: float
    is_transmuted: bool = False
    ambiguous_ids: list[str] | None = None


class AugmentMatcher:
    """Closed-set matcher built from bundle_*.json + aliases.json + optional user_aliases.json."""

    def __init__(
        self,
        bundle_path: str | Path,
        aliases_path: str | Path,
        user_aliases_path: str | Path | None = None,
        icon_refs: dict[str, list[float]] | None = None,
    ) -> None:
        self.bundle_path = Path(bundle_path)
        self.aliases_path = Path(aliases_path)
        self.user_aliases_path = Path(user_aliases_path) if user_aliases_path else None
        self.icon_refs: dict[str, list[float]] = dict(icon_refs or {})

        bundle = json.loads(self.bundle_path.read_text(encoding="utf-8"))
        self.augments: dict[str, dict[str, Any]] = bundle.get("augments", {})
        raw_aliases: dict[str, str | list[str]] = json.loads(self.aliases_path.read_text(encoding="utf-8"))

        self.exact_map: dict[str, str | list[str]] = {}
        self.norm_candidates: list[tuple[str, str]] = []  # (norm_key, augment_id)
        self.pinyin_candidates: list[tuple[str, str]] = []  # (pinyin_key, augment_id)
        self.user_aliases: dict[str, str] = {}

        def _register_exact(key: str, val: str | list[str]) -> None:
            if not key:
                return
            ids = [val] if isinstance(val, str) else list(val)
            existing = self.exact_map.get(key)
            if existing is None:
                self.exact_map[key] = ids[0] if len(ids) == 1 else ids
            else:
                prev_ids = [existing] if isinstance(existing, str) else list(existing)
                merged = sorted(set(prev_ids) | set(ids), key=lambda x: int(x) if x.isdigit() else 999999)
                self.exact_map[key] = merged[0] if len(merged) == 1 else merged

        for k, v in raw_aliases.items():
            _register_exact(k, v)
            _register_exact(raw_punct_key(k), v)

        seen_norm: set[tuple[str, str]] = set()
        for aid, info in self.augments.items():
            name = str(info.get("n", ""))
            if not name:
                continue
            rkey = raw_punct_key(name)
            nkey = normalize_title(name)
            _register_exact(rkey, aid)
            _register_exact(nkey, aid)
            if nkey and (nkey, aid) not in seen_norm:
                seen_norm.add((nkey, aid))
                self.norm_candidates.append((nkey, aid))
                py = to_pinyin_key(name)
                if py:
                    self.pinyin_candidates.append((py, aid))

        self.reload_user_aliases()

    def reload_user_aliases(self) -> None:
        self.user_aliases = {}
        if self.user_aliases_path and self.user_aliases_path.exists():
            try:
                loaded = json.loads(self.user_aliases_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    for k, v in loaded.items():
                        nkey = normalize_title(str(k))
                        if nkey and str(v) in self.augments:
                            self.user_aliases[nkey] = str(v)
            except Exception:
                self.user_aliases = {}

    def save_user_alias(self, raw_text: str, augment_id: str) -> None:
        if augment_id not in self.augments:
            raise ValueError(f"Unknown augment_id: {augment_id}")
        if not self.user_aliases_path:
            raise ValueError("user_aliases_path not configured")
        nkey = normalize_title(raw_text)
        if not nkey:
            raise ValueError("Cannot save empty user alias")
        self.user_aliases[nkey] = augment_id
        self.user_aliases_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.user_aliases_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.user_aliases, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.user_aliases_path)

    def _disambiguate_with_icon(
        self, candidate_ids: list[str], icon_hist: list[float] | None, min_sim: float = 0.85
    ) -> str | None:
        if not icon_hist or not self.icon_refs:
            return None
        scored: list[tuple[float, str]] = []
        for aid in candidate_ids:
            ref = self.icon_refs.get(aid)
            if ref:
                scored.append((cosine_similarity(icon_hist, ref), aid))
        if not scored:
            return None
        scored.sort(reverse=True)
        if scored[0][0] >= min_sim and (len(scored) == 1 or scored[0][0] - scored[1][0] >= 0.03):
            return scored[0][1]
        return None

    def _exact_lookup(self, text: str) -> list[str] | None:
        rkey = raw_punct_key(text)
        if rkey in self.exact_map:
            val = self.exact_map[rkey]
            return [val] if isinstance(val, str) else list(val)
        nkey = normalize_title(text)
        if nkey in self.exact_map:
            val = self.exact_map[nkey]
            return [val] if isinstance(val, str) else list(val)
        return None

    def match_title(
        self,
        raw_text: str,
        ocr_conf: float = 1.0,
        icon_hist: list[float] | None = None,
    ) -> MatchResult:
        r_check = raw_punct_key(raw_text)
        if not r_check or RATIO_TEXT_RE.match(raw_text.strip()) or PURE_NUMERIC_UNIT_RE.match(raw_text.strip()):
            return MatchResult(raw_text=raw_text, augment_id=None, matched_name=None, mode="noise", score=0.0)

        norm_q = normalize_title(raw_text)

        # Stage 0: user override (checked before short-length noise filter)
        if norm_q in self.user_aliases:
            aid = self.user_aliases[norm_q]
            return MatchResult(
                raw_text=raw_text,
                augment_id=aid,
                matched_name=self.augments[aid]["n"],
                mode="user_alias",
                score=100.0,
            )

        # Stage 1a: Exact lookup BEFORE noise length filter & BEFORE stripping prefix (protects 邦！ / 质变：混沌 / 罪恶快感！)
        exact_hits = self._exact_lookup(raw_text)
        is_transmuted = False
        used_query = raw_text

        # Stage 1b: Strip Transmute prefix ONLY if exact lookup missed
        if exact_hits is None and TRANSMUTE_PREFIX_RE.match(raw_text.strip()):
            stripped = TRANSMUTE_PREFIX_RE.sub("", raw_text.strip(), count=1).strip()
            if stripped:
                exact_hits = self._exact_lookup(stripped)
                if exact_hits is not None:
                    is_transmuted = True
                used_query = stripped
                norm_q = normalize_title(stripped)

        if exact_hits is not None:
            if len(exact_hits) == 1:
                aid = exact_hits[0]
                return MatchResult(
                    raw_text=raw_text,
                    augment_id=aid,
                    matched_name=self.augments[aid]["n"],
                    mode="transmuted_exact" if is_transmuted else "exact",
                    score=100.0,
                    is_transmuted=is_transmuted,
                )
            resolved = self._disambiguate_with_icon(exact_hits, icon_hist)
            if resolved is not None:
                return MatchResult(
                    raw_text=raw_text,
                    augment_id=resolved,
                    matched_name=self.augments[resolved]["n"],
                    mode="icon_disambiguated",
                    score=99.0,
                    is_transmuted=is_transmuted,
                )
            return MatchResult(
                raw_text=raw_text,
                augment_id=None,
                matched_name=None,
                mode="ambiguous",
                score=100.0,
                is_transmuted=is_transmuted,
                ambiguous_ids=exact_hits,
            )

        if is_noise_text(raw_text):
            return MatchResult(raw_text=raw_text, augment_id=None, matched_name=None, mode="noise", score=0.0)

        # Stage 2: Exact character edit similarity (fuzz.ratio) avoids short-substring bias in WRatio
        if not norm_q:
            return MatchResult(raw_text=raw_text, augment_id=None, matched_name=None, mode="unmatched", score=0.0)

        fuzzy_scored = sorted(
            ((fuzz.ratio(norm_q, cand_key), aid, cand_key) for cand_key, aid in self.norm_candidates),
            key=lambda x: x[0],
            reverse=True,
        )
        if fuzzy_scored:
            top1_score, top1_id, top1_key = fuzzy_scored[0]
            top2_score = fuzzy_scored[1][0] if len(fuzzy_scored) > 1 else 0.0
            if top1_score >= 88.0 and (top1_score - top2_score >= 4.0 or top1_score >= 97.0):
                return MatchResult(
                    raw_text=raw_text,
                    augment_id=top1_id,
                    matched_name=self.augments[top1_id]["n"],
                    mode="fuzzy",
                    score=float(top1_score),
                    is_transmuted=is_transmuted,
                )
            # Closed-set 1-glyph OCR clip/error guard (e.g. 死悟道 -> 濒死悟道 = 85.7 vs #2 33.3)
            if (
                len(norm_q) >= 3
                and len(top1_key) >= 4
                and abs(len(norm_q) - len(top1_key)) <= 1
                and top1_score >= 75.0
                and (top1_score - top2_score) >= 25.0
            ):
                return MatchResult(
                    raw_text=raw_text,
                    augment_id=top1_id,
                    matched_name=self.augments[top1_id]["n"],
                    mode="fuzzy",
                    score=float(top1_score),
                    is_transmuted=is_transmuted,
                )
            # Borderline fuzzy [80, 88) requires dual-condition icon confirmation
            if top1_score >= 80.0 and ocr_conf < 0.85:
                top_ids = [aid for sc, aid, _ in fuzzy_scored[:3] if sc >= 80.0]
                icon_aid = self._disambiguate_with_icon(top_ids, icon_hist, min_sim=0.85)
                if icon_aid is not None:
                    return MatchResult(
                        raw_text=raw_text,
                        augment_id=icon_aid,
                        matched_name=self.augments[icon_aid]["n"],
                        mode="icon_disambiguated",
                        score=float(top1_score),
                        is_transmuted=is_transmuted,
                    )

        # Stage 3: Pinyin fallback (e.g. homophone OCR error 朱光护手 -> 珠光护手)
        q_py = to_pinyin_key(used_query)
        if len(q_py) >= 4:
            py_scored = sorted(
                ((fuzz.WRatio(q_py, cand_py), aid) for cand_py, aid in self.pinyin_candidates),
                key=lambda x: x[0],
                reverse=True,
            )
            if py_scored:
                py1_score, py1_id = py_scored[0]
                py2_score = py_scored[1][0] if len(py_scored) > 1 else 0.0
                if py1_score >= 90.0 and (py1_score - py2_score >= 4.0 or py1_score >= 99.0):
                    return MatchResult(
                        raw_text=raw_text,
                        augment_id=py1_id,
                        matched_name=self.augments[py1_id]["n"],
                        mode="pinyin",
                        score=float(py1_score),
                        is_transmuted=is_transmuted,
                    )

        # Stage 3.5: Exact & unique one-way OCR homoglyph recovery (e.g. 喂鸣喂鸣 -> 喂呜喂呜)
        q_skel = norm_q.translate(OCR_HOMOGLYPH_TRANS)
        if q_skel != norm_q:
            exact_skel_ids = [aid for ck, aid in self.norm_candidates if ck.translate(OCR_HOMOGLYPH_TRANS) == q_skel]
            if len(exact_skel_ids) == 1:
                sk_id = exact_skel_ids[0]
                return MatchResult(
                    raw_text=raw_text,
                    augment_id=sk_id,
                    matched_name=self.augments[sk_id]["n"],
                    mode="fuzzy",
                    score=95.0,
                    is_transmuted=is_transmuted,
                )

        best_score = float(fuzzy_scored[0][0]) if fuzzy_scored else 0.0
        return MatchResult(
            raw_text=raw_text,
            augment_id=None,
            matched_name=None,
            mode="unmatched",
            score=best_score,
            is_transmuted=is_transmuted,
        )
