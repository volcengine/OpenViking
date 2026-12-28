# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Language detection utilities.
"""

import locale
import os
import re
import time
from typing import Callable

from openviking_cli.utils import get_logger
from openviking_cli.utils.config import get_openviking_config

logger = get_logger(__name__)

_SCRIPT_MIN_CHARS = 2
_SCRIPT_MIN_RATIO = 0.20
_JAPANESE_KANA_MIN_CHARS = 3
_STRONG_DOMINANT_MIN_CHARS = 10
_STRONG_DOMINANT_RATIO = 0.95
_PRIMARY_LANGUAGES = {"zh-CN", "en"}
_LATIN_WORD_RE = re.compile(
    r"(?<![A-Za-z\u00c0-\u024f\d_])[A-Za-z\u00c0-\u024f]+"
    r"(?![A-Za-z\u00c0-\u024f\d_])"
)
# Bare import paths are machine tokens too: repeated .com domains otherwise
# count as the Portuguese stopword "com" in code skeletons.
_URI_LANGUAGE_NOISE_RE = re.compile(
    r"\b(?:(?:viking|https?)://|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}/)"
    r"[^\s<>\]\)\"'`]+"
)
_IMAGE_PLACEHOLDER_LANGUAGE_NOISE_RE = re.compile(r"\[Image\]\([^)]*\)")

_LATIN_STOPWORDS = {
    "en": set(
        "a an and are as be document for from in is of on please project that the this to user with".split()
    ),
    "it": set(
        "che con da del della di documento e il la le non per preferenze progetto questo questa un una utente".split()
    ),
    "fr": set(
        "avec ce cette de des document du et la le les pour préférences projet que un une utilisateur".split()
    ),
    "es": set(
        "con de del documento el esta este la las los para preferencias proyecto que un una usuario y".split()
    ),
    "de": set(
        "benutzer das der die diese dieser dokument ein eine für ist mit nicht projekt und zu".split()
    ),
    "pt": set(
        "a as com da de do documento e este esta o os para preferências preferencias projeto que um uma usuário usuario".split()
    ),
}

_LATIN_ACCENT_BONUSES = {
    "it": r"[àèéìòù]",
    "fr": r"[àâæçéèêëîïôœùûüÿ]",
    "es": r"[áéíóúüñ¿¡]",
    "de": r"[äöüß]",
    "pt": r"[áâãàçéêíóôõú]",
}
_LATIN_HINT_LANGUAGES = {"it", "fr", "es", "de", "pt"}

_LOCALE_LANGUAGE_PREFIXES = {
    "zh": "zh-CN",
    "ja": "ja",
    "ko": "ko",
    "ru": "ru",
    "ar": "ar",
    "it": "it",
    "fr": "fr",
    "es": "es",
    "de": "de",
    "pt": "pt",
    "en": "en",
    "chinese": "zh-CN",
    "japanese": "ja",
    "korean": "ko",
    "russian": "ru",
    "arabic": "ar",
    "italian": "it",
    "french": "fr",
    "spanish": "es",
    "german": "de",
    "portuguese": "pt",
    "english": "en",
}

# Use Timezone as a weak fallback signal.
_TIMEZONE_LANGUAGE_GROUPS = {
    "zh-CN": (
        "asia/shanghai",
        "asia/chongqing",
        "asia/harbin",
        "asia/urumqi",
        "asia/hong_kong",
        "asia/macau",
        "asia/taipei",
        "prc",
        "roc",
        "hongkong",
        "china standard time",
        "taipei standard time",
    ),
    "ja": ("asia/tokyo", "japan", "tokyo standard time"),
    "ko": ("asia/seoul", "rok", "korea standard time"),
    "ru": (
        # Every RU zone in tzdata zone.tab.
        "europe/astrakhan",
        "europe/kaliningrad",
        "europe/kirov",
        "europe/moscow",
        "europe/samara",
        "europe/saratov",
        "europe/ulyanovsk",
        "europe/volgograd",
        "asia/anadyr",
        "asia/barnaul",
        "asia/chita",
        "asia/irkutsk",
        "asia/kamchatka",
        "asia/khandyga",
        "asia/krasnoyarsk",
        "asia/magadan",
        "asia/novokuznetsk",
        "asia/novosibirsk",
        "asia/omsk",
        "asia/sakhalin",
        "asia/srednekolymsk",
        "asia/tomsk",
        "asia/ust-nera",
        "asia/vladivostok",
        "asia/yakutsk",
        "asia/yekaterinburg",
        "russian standard time",
    ),
    "ar": (
        "asia/riyadh",
        "asia/dubai",
        "asia/qatar",
        "asia/kuwait",
        "asia/baghdad",
        "africa/cairo",
        "africa/algiers",
        "africa/tunis",
        "arab standard time",
        "arabian standard time",
        "egypt standard time",
    ),
    "it": ("europe/rome",),
    "fr": ("europe/paris",),
    "es": ("europe/madrid",),
    "de": ("europe/berlin",),
    "pt": ("europe/lisbon", "america/sao_paulo"),
    "en": (
        "america/new_york",
        "america/chicago",
        "america/denver",
        "america/los_angeles",
        "america/phoenix",
        "america/anchorage",
        "pacific/honolulu",
        "us/eastern",
        "us/central",
        "us/mountain",
        "us/pacific",
        "europe/london",
        "europe/dublin",
        "gb",
        "gb-eire",
        "america/toronto",
        "america/vancouver",
        "canada/eastern",
        "canada/pacific",
        "australia/sydney",
        "australia/melbourne",
        "australia/brisbane",
        "australia/perth",
        "pacific/auckland",
        "nz",
        "eastern standard time",
        "pacific standard time",
        "gmt standard time",
    ),
}

_TIMEZONE_LANGUAGE_HINTS = {
    timezone_name: language
    for language, timezone_names in _TIMEZONE_LANGUAGE_GROUPS.items()
    for timezone_name in timezone_names
}


def _passes_threshold(count: int, total: int) -> bool:
    return count >= _SCRIPT_MIN_CHARS and total > 0 and count / total >= _SCRIPT_MIN_RATIO


def _language_allowed_by_fallback(language: str, fallback_language: str) -> bool:
    return language in _PRIMARY_LANGUAGES or language == fallback_language


def _is_strong_dominant(count: int, total: int) -> bool:
    return (
        count >= _STRONG_DOMINANT_MIN_CHARS
        and total > 0
        and count / total >= _STRONG_DOMINANT_RATIO
    )


def _language_from_locale_value(value: str) -> str:
    if not value:
        return ""
    normalized = value.split(":", 1)[0].split(".", 1)[0].split("@", 1)[0]
    normalized = normalized.strip().lower().replace("-", "_")
    if not normalized or normalized in {"c", "posix"}:
        return ""
    prefix = normalized.split("_", 1)[0].split(" ", 1)[0]
    return _LOCALE_LANGUAGE_PREFIXES.get(prefix, "")


def _language_from_timezone_value(value: str) -> str:
    if not value:
        return ""
    normalized = value.strip().lower().lstrip(":")
    if not normalized or normalized == "local":
        return ""
    return _TIMEZONE_LANGUAGE_HINTS.get(normalized, "")


def _language_from_local_timezone() -> str:
    try:
        path_parts = os.path.realpath("/etc/localtime").split(os.sep)
        for marker in ("zoneinfo", "zoneinfo.default"):
            if marker in path_parts:
                timezone_name = "/".join(path_parts[path_parts.index(marker) + 1 :])
                if language := _language_from_timezone_value(timezone_name):
                    return language
    except Exception:
        pass

    for timezone_name in time.tzname:
        if language := _language_from_timezone_value(timezone_name or ""):
            return language
    return ""


def _resolve_system_fallback_language(default_language: str = "en") -> str:
    """Resolve a weak fallback hint from system locale/timezone.

    The result is only used when text detection cannot identify a language.
    Explicit content and output_language_override still take precedence.
    """
    default = (default_language or "en").strip() or "en"
    english_locale_hint = ""

    for env_name in ("LC_ALL", "LC_MESSAGES", "LANGUAGE", "LANG"):
        language = _language_from_locale_value(os.environ.get(env_name, ""))
        if language and language != "en":
            return language
        if language == "en":
            english_locale_hint = language

    try:
        language = _language_from_locale_value(locale.getlocale()[0] or "")
        if language and language != "en":
            return language
        if language == "en":
            english_locale_hint = language
    except Exception:
        pass

    # Honor explicit TZ when set, mainly for Unix-like systems and CI/container environments.
    language = _language_from_timezone_value(os.environ.get("TZ", ""))
    if language:
        return language

    # Fall back to local timezone names; on Windows this may expose Standard Time names via time.tzname.
    language = _language_from_local_timezone()
    if language:
        return language

    if english_locale_hint:
        return english_locale_hint
    return default


def _detect_latin_language(text: str, fallback_language: str) -> str:
    """Best-effort detector for common Latin-script languages.

    This intentionally stays conservative: if the signal is weak or tied, it
    uses English instead of guessing a non-English Latin language.
    """
    words = re.findall(r"[a-z\u00c0-\u024f]+", text.lower())
    if len(words) < 3:
        return "en"

    # Keep the length guards, but do not score identifier fragments (e41 -> "e").
    language_words = _LATIN_WORD_RE.findall(text.lower())
    stopword_scores = {
        lang: sum(1 for word in language_words if word in stopwords)
        for lang, stopwords in _LATIN_STOPWORDS.items()
    }
    scores = dict(stopword_scores)

    lowered = text.lower()
    accent_hits = {}
    for lang, pattern in _LATIN_ACCENT_BONUSES.items():
        accent_hits[lang] = len(re.findall(pattern, lowered))
        scores[lang] += accent_hits[lang]

    language, score = max(scores.items(), key=lambda item: item[1])
    second_score = max((value for key, value in scores.items() if key != language), default=0)
    if language == "en" and score >= 2 and score > second_score:
        return "en"
    if language in _LATIN_HINT_LANGUAGES and len(words) >= 6:
        strong_hint = accent_hits.get(language, 0) > 0 or stopword_scores[language] >= 4
        strong_latin = len(words) >= 20 and score >= 6 and score >= scores.get("en", 0) + 4
        if (
            strong_hint
            and score >= 3
            and score >= scores.get("en", 0) + 2
            and (_language_allowed_by_fallback(language, fallback_language) or strong_latin)
        ):
            return language
    return "en"


def _detect_language_from_text(user_text: str, fallback_language: str) -> str:
    """Internal shared helper to detect dominant language from text."""
    fallback = (fallback_language or "en").strip() or "en"
    user_text = strip_language_detection_noise(user_text)

    if not user_text:
        return fallback

    counts = {
        "zh-CN": len(re.findall(r"[\u4e00-\u9fff]", user_text)),
        "ja_kana": len(re.findall(r"[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]", user_text)),
        "ko": len(re.findall(r"[\uac00-\ud7af]", user_text)),
        "ru": len(re.findall(r"[\u0400-\u04ff]", user_text)),
        "ar": len(re.findall(r"[\u0600-\u06ff]", user_text)),
        # Count Latin words, not the letter fragments of identifiers or field_names.
        "latin": sum(len(word) for word in _LATIN_WORD_RE.findall(user_text)),
    }
    signal_total = sum(counts.values())
    if signal_total == 0:
        return fallback

    japanese_total = counts["zh-CN"] + counts["ja_kana"]
    strong_japanese = (
        counts["ja_kana"] >= _STRONG_DOMINANT_MIN_CHARS
        and japanese_total / signal_total >= _STRONG_DOMINANT_RATIO
        and counts["ja_kana"] / japanese_total >= 0.30
    )
    if counts["ja_kana"] >= _JAPANESE_KANA_MIN_CHARS and (
        _language_allowed_by_fallback("ja", fallback) or strong_japanese
    ):
        return "ja"

    non_latin_candidates = {
        "zh-CN": counts["zh-CN"],
        "ko": counts["ko"],
        "ru": counts["ru"],
        "ar": counts["ar"],
    }
    language, score = max(non_latin_candidates.items(), key=lambda item: item[1])
    if _passes_threshold(score, signal_total) and (
        _language_allowed_by_fallback(language, fallback)
        or _is_strong_dominant(score, signal_total)
    ):
        return language

    if counts["latin"] > 0:
        return _detect_latin_language(user_text, fallback)
    return fallback


def _clearly_identified_language(text: str) -> str:
    """Return a language code only when the evidence leaves little doubt, else ``""``.

    Scripts shared by several languages need a letter check: Persian and Urdu also
    use Arabic script, and Ukrainian and Bulgarian also use Cyrillic.
    """
    letters = "".join(char for char in text if char.isalpha())

    def dominant(pattern: str) -> bool:
        return _is_strong_dominant(len(re.findall(pattern, letters)), len(letters))

    kana = len(re.findall(r"[\u3040-\u30ff]", letters))
    if kana >= 0.3 * len(letters) and dominant(r"[\u3040-\u30ff\u4e00-\u9fff]"):
        return "ja"
    if dominant(r"[\uac00-\ud7af]"):
        return "ko"
    if dominant(r"[\u0600-\u06ff]") and not re.search(r"[پچژگکیےٹڈڑں]", letters):
        return "ar"
    if dominant(r"[а-яА-ЯёЁ]") and re.search(r"[ыэЫЭ]", letters):
        return "ru"
    if not dominant(r"[A-Za-z\u00c0-\u024f]"):
        return ""
    words = _LATIN_WORD_RE.findall(text.lower())
    hits = {
        language: sum(word in stopwords for word in words)
        for language, stopwords in _LATIN_STOPWORDS.items()
    }
    language = max(hits, key=hits.__getitem__)
    best = hits.pop(language)
    if best >= 3 and best >= 0.2 * len(words) and best > 1.5 * max(hits.values()):
        return language
    return ""


def _follow_source_language(text: str, source: str, fallback_language: str) -> str:
    """Name a clearly identified language, else tell the model to follow ``source``.

    Small models follow a named language more reliably, but a wrong name forces a
    translation. The model reads the source itself, so it handles the languages and
    mixed text that the heuristics cannot. ``fallback_language`` covers text without
    any words, such as numbers or an image-only message.
    """
    text = strip_language_detection_noise(text)
    if not any(char.isalpha() for char in text):
        return fallback_language
    if identified := _clearly_identified_language(text):
        return identified
    language = f"the same language and script as {source}"
    # Models tend to simplify Traditional Chinese. Naming Chinese in every prompt would
    # instead pull English sources towards it, so say this only for mostly-Han text.
    han_chars = len(re.findall(r"[\u4e00-\u9fff]", text))
    has_kana = re.search(r"[\u3040-\u30ff]", text) is not None
    if han_chars > len(_LATIN_WORD_RE.findall(text)) and not has_kana:
        language += " (keep Traditional or Simplified Chinese characters as the source has them)"
    return language


def resolve_with_override(
    config, resolve: Callable[[], str], *, output_language_override: str | None = None
) -> str:
    """Return config override if set, else call `resolve()`.

    The callable returns the output language to name in prompts, letting callers
    choose how to derive it without duplicating the override resolution logic.
    An explicit string takes precedence over config; ``""`` follows the source,
    while ``None`` retains the legacy config lookup.
    """
    if output_language_override is None:
        if config is None:
            config = get_openviking_config()
        output_language_override = getattr(config, "output_language_override", None)
    override = (output_language_override or "").strip()
    if override:
        return override
    return resolve()


def resolve_output_language_from_text(
    text: str,
    config=None,
    *,
    source: str = "the source content",
    fallback_language: str = "en",
    output_language_override: str | None = None,
) -> str:
    """Resolve the output language to name in a prompt for ``text``.

    Without an override this is a phrase pointing the model at ``source``, which
    must describe where ``text`` appears in the prompt. ``fallback_language`` is
    used only when the text contains no words.

    Unlike ``resolve_output_language``, this helper does not consult locale or
    timezone. Use it when an empty or low-signal text should not inherit the
    runtime environment language.
    """
    fallback = (fallback_language or "en").strip() or "en"
    return resolve_with_override(
        config,
        lambda: _follow_source_language(text, source, fallback),
        output_language_override=output_language_override,
    )


def strip_language_detection_noise(text: str) -> str:
    """Remove URIs, image placeholders, and bare domain paths from language detection."""
    text = _IMAGE_PLACEHOLDER_LANGUAGE_NOISE_RE.sub(" ", text or "")
    return _URI_LANGUAGE_NOISE_RE.sub(" ", text)


def resolve_output_language(
    text: str,
    config=None,
    *,
    source: str = "the source content",
    output_language_override: str | None = None,
) -> str:
    """Like ``resolve_output_language_from_text``, with a locale/timezone fallback."""
    fallback = _resolve_system_fallback_language("en")
    return resolve_output_language_from_text(
        text,
        config=config,
        source=source,
        fallback_language=fallback,
        output_language_override=output_language_override,
    )


def resolve_output_language_from_conversation(
    conversation: str, config=None, *, output_language_override: str | None = None
) -> str:
    """Resolve the output language to name in a prompt about a conversation."""
    return resolve_output_language(
        _user_text_from_conversation(conversation),
        config=config,
        source="the user's messages",
        output_language_override=output_language_override,
    )


def _user_text_from_conversation(conversation: str) -> str:
    """Return user messages only, or the whole conversation when there are none.

    Assistant/system text must not bias the output language of stored memories.
    """
    # Try to extract user messages from conversation string.
    # Supports "[user]: ...", "User: ...", and indexed headers like
    # "[0][user][alice]: ...".
    user_lines = []
    for line in conversation.split("\n"):
        stripped = line.strip()
        line_lower = stripped.lower()
        if line_lower.startswith("[user]:") or line_lower.startswith("user:"):
            content = stripped.split(":", 1)[1].strip() if ":" in stripped else stripped
            if content:
                user_lines.append(content)
            continue
        if ":" in stripped:
            header, content = stripped.split(":", 1)
            if re.search(r"\[\s*user\s*\]", header.lower()):
                content = content.strip()
                if content:
                    user_lines.append(content)

    return "\n".join(user_lines) or conversation


def detect_language_from_conversation(conversation: str, fallback_language: str = "en") -> str:
    """Detect dominant language from user messages in conversation."""
    fallback = (fallback_language or "en").strip() or "en"
    return _detect_language_from_text(_user_text_from_conversation(conversation), fallback)


def detect_language(text: str, *, output_language_override: str | None = None) -> str:
    """Best-effort language code for text rendered without a model, such as fixed headings.

    Prompts should use the ``resolve_*`` helpers, which do not depend on detection.
    """
    override = (output_language_override or "").strip()
    return override or _detect_language_from_text(text, _resolve_system_fallback_language("en"))
