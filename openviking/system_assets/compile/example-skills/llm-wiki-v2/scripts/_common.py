"""Shared pure-stdlib helpers for LLM Wiki compile scripts (no domain-specific vocabularies)."""

import math
import random
import re
import time
from collections import Counter, OrderedDict, defaultdict
from pathlib import Path

HUMAN_FIX_PLAN = "用户手动解决内容冲突，修正后的内容如正文所示"
TRAILER_RE = re.compile(r"<!--\s*CONFLICTS_CONTENT\b(.*?)-->", re.DOTALL)
FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.DOTALL)
ANCHOR_RE = re.compile(r"\[\[([A-Za-z0-9][A-Za-z0-9_-]*)\]\](.+?)\[\[/\1\]\]")
PREFIX_RE = re.compile(r"^([^:：|｜\-]{2,60}?)(?::\s+|：\s*|\s+-\s+|\s*[|｜]\s*)\S")
ID_OR_DATE_RE = re.compile(
    r"^(?:\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?|[A-Za-z]{1,6}[-_#]?\d+|#?\d+|v\d+(?:\.\d+)*)$",
    re.I,
)
ABBREVIATIONS = {"e.g", "i.e", "vs", "etc", "mr", "mrs", "ms", "dr", "prof", "inc", "ltd", "approx", "max", "min", "fig", "no"}
STOP_WORDS = frozenset(
    "a an the and or but if then else of to in on at by for with from as is are was were be been being this that these those "
    "it its into about over under again more most other some such own same so than too very can will just should now "
    "you your yours we our us they their them he she his her not no yes all any each few do does did doing have has had".split()
)
SUFFIXES = (
    ("ization", "ize"), ("ational", "ate"), ("fulness", "ful"), ("ousness", "ous"), ("iveness", "ive"),
    ("biliti", "ble"), ("ation", "ate"), ("ities", "ity"), ("ivity", "ive"), ("ies", "y"), ("sses", "ss"),
    ("ied", "y"), ("ing", ""), ("ed", ""), ("ly", ""), ("s", ""),
)


def stem(word: str) -> str:
    """Light suffix stripper so inflected English forms share one key."""
    for suffix, replacement in SUFFIXES:
        if len(word) > len(suffix) + 2 and word.endswith(suffix):
            word = word[: len(word) - len(suffix)] + replacement
            break
    if len(word) > 3 and word[-1] == word[-2] and word[-1] not in "aeioulsz":
        word = word[:-1]
    if len(word) > 4 and word.endswith("e"):
        word = word[:-1]
    return word


def tokenize(text: str) -> list:
    """Content tokens: lower-cased English word stems plus CJK character bigrams."""
    tokens = [
        stem(word)
        for word in re.findall(r"[a-z0-9]+", text.lower())
        if len(word) >= 3 and word not in STOP_WORDS and not word.isdigit()
    ]
    for run in re.findall(r"[\u4e00-\u9fff]+", text):
        tokens.extend(run[i : i + 2] for i in range(len(run) - 1))
    return tokens


def cosine(left: dict, right: dict) -> float:
    if len(left) > len(right):
        left, right = right, left
    return sum(value * right[token] for token, value in left.items() if token in right)


def centroid(vectors: dict, members: list) -> dict:
    merged: dict = {}
    for key in members:
        for token, value in vectors[key].items():
            merged[token] = merged.get(token, 0.0) + value
    norm = math.sqrt(sum(value * value for value in merged.values())) or 1.0
    return {token: value / norm for token, value in merged.items()}


def read_entry(entry: dict, workspace: Path) -> str:
    """Read a ledger entry's text from disk (local) or staged cache (viking://)."""
    if entry.get("local_path"):
        return Path(entry["local_path"]).read_bytes().decode("utf-8")
    return (workspace / entry["cached_path"]).read_bytes().decode("utf-8")


def safe_name(title: str) -> str:
    return re.sub(r'[\\/:*?"<>|]+', "-", title).strip() or "Untitled"


def parse_frontmatter(text: str, parse_lists: bool = False):
    """Return (OrderedDict | None, body, duplicate_keys)."""
    match = FRONTMATTER_RE.match(text)
    if not match:
        return None, text, []
    fm: "OrderedDict[str, object]" = OrderedDict()
    duplicates = []
    for line in match.group(1).splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, _, value = line.partition(":")
        key, value = key.strip(), value.strip().strip("\"'")
        if key in fm:
            duplicates.append(key)
        if parse_lists and value.startswith("["):
            fm[key] = [item.strip().strip("\"'") for item in value.strip("[]").split(",") if item.strip()]
        else:
            fm[key] = value
    return fm, text[match.end():], duplicates


def detect_corpus_affixes(prefixed: list) -> tuple:
    """Statistically detect dominant leading (>=25%) and trailing (>=10%, >=3 stems) prefix affixes."""
    lead_strip: set = set()
    trail_strip: set = set()
    if len(prefixed) < 5:
        return lead_strip, trail_strip
    first_w: Counter = Counter()
    last_w_cnt: Counter = Counter()
    last_w_stems: dict = defaultdict(set)
    for p in prefixed:
        toks = p.split()
        if len(toks) >= 2:
            first_w[toks[0].lower()] += 1
            last_w_cnt[toks[-1].lower()] += 1
            last_w_stems[toks[-1].lower()].add(" ".join(toks[:-1]).lower())
    for w, cnt in first_w.items():
        if cnt >= 0.25 * len(prefixed) and len(w) >= 2 and w not in STOP_WORDS:
            lead_strip.add(w)
    for w, cnt in last_w_cnt.items():
        if cnt >= max(3, 0.10 * len(prefixed)) and len(last_w_stems[w]) >= 3 and len(w) >= 3 and w not in STOP_WORDS:
            trail_strip.add(w)
    return lead_strip, trail_strip


def strip_affixes(text: str, lead_strip: set, trail_strip: set) -> str:
    toks = text.split()
    while len(toks) >= 2 and toks[0].lower() in lead_strip:
        toks = toks[1:]
    while len(toks) >= 2 and toks[-1].lower() in trail_strip:
        toks = toks[:-1]
    norm = " ".join(toks).strip(" -_")
    if not norm or len(norm) < 2 or norm.lower() in lead_strip or norm.lower() in trail_strip:
        return ""
    return norm


def sentence_end(line: str, pos: int) -> bool:
    before = line[:pos]
    if re.search(r"\d$", before) and re.match(r"\d", line[pos + 1 : pos + 2]):
        return False
    word = re.search(r"([A-Za-z][A-Za-z.]*)$", before)
    if not word:
        return True
    w = word.group(1)
    if "." in w:
        return False
    return w.lower() not in ABBREVIATIONS and not (w.isupper() and len(w) <= 2)


def is_single_sentence(text: str) -> bool:
    stripped = text.strip().rstrip("\"'”’)]}*")
    if not stripped or stripped[-1] not in ".!?。！？":
        return False
    for pos, char in enumerate(stripped[:-1]):
        if char in ".!?。！？":
            following = stripped[pos + 1 : pos + 2]
            if char == "." and not sentence_end(stripped, pos):
                continue
            if not following or following.isspace() or char in "。！？" or following.isupper() or following.isdigit():
                return False
    return True


LINK_TARGET_RE = re.compile(r"\]\((?:<[^>\n]+>|[^)\s]+)\)")
SOURCES_SECTION_RE = re.compile(r"(?im)^##\s+(?:sources?|来源|参考资料|references)\s*$.*", re.DOTALL)
MARKDOWN_TARGET_RE = re.compile(r"\[([^\]]*)\]\((?:<([^>\n]+?)>|([^\s)]+?))\)")
SOURCES_HEADING_RE = re.compile(r"(?im)^##\s+(?:sources?|来源|参考资料|references)\s*$")

# A transient failure is worth another attempt; a bad request or a missing path is not.
RETRYABLE_MARKERS = (
    "timeout", "timed out", "deadline exceeded", "connection reset", "connection refused",
    "connection aborted", "broken pipe", "temporarily unavailable", "service unavailable",
    "too many requests", "rate limit", "eof occurred", "internal server error",
    "bad gateway", "gateway timeout",
)
RETRYABLE_STATUS = ("429", "500", "502", "503", "504")


def link_references(text: str) -> "OrderedDict[str, str]":
    """Markdown link target (fragment stripped) -> first label that pointed at it.

    Sources-section links are read first so a page's canonical title wins over whatever
    label an inline citation happened to use.
    """
    def collect(segment: str, into: "OrderedDict[str, str]") -> None:
        for match in MARKDOWN_TARGET_RE.finditer(segment):
            target = (match.group(2) or match.group(3) or "").split("#", 1)[0].strip()
            if not target or target.startswith(("http://", "https://")) or target in into:
                continue
            into[target] = match.group(1).strip()

    references: "OrderedDict[str, str]" = OrderedDict()
    heading = SOURCES_HEADING_RE.search(text)
    if heading:
        collect(text[heading.start():], references)
    collect(text[: heading.start()] if heading else text, references)
    return references


def estimate_tokens(cjk_chars: int, latin_chars: int) -> int:
    """Cheap deterministic token estimate: one per CJK character, four latin characters each."""
    return int(cjk_chars) + (int(latin_chars) + 3) // 4


def text_token_estimate(text: str) -> int:
    cjk = len(re.findall(r"[\u3400-\u9fff\uf900-\ufaff]", text))
    return estimate_tokens(cjk, max(0, len(text) - cjk))


def atomic_write(path: Path, text: str) -> None:
    """Write through a sibling temp file so an interrupted run cannot leave a half file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(text, encoding="utf-8")
    temp.replace(path)


def is_retryable(returncode: int, stderr: str) -> bool:
    """Whether a failed `ov` invocation is worth another attempt."""
    detail = (stderr or "").lower()
    return any(marker in detail for marker in RETRYABLE_MARKERS) or any(status in detail for status in RETRYABLE_STATUS)


def with_retries(action, *, attempts: int = 4, base_delay: float = 0.5, max_delay: float = 8.0) -> tuple:
    """Run ``action() -> (returncode, stdout, stderr)`` with exponential backoff and jitter."""
    result = action()
    for attempt in range(1, attempts):
        if result[0] == 0 or not is_retryable(result[0], result[2]):
            return result
        time.sleep(min(max_delay, base_delay * 2 ** (attempt - 1)) + random.uniform(0, 0.25))
        result = action()
    return result



def prose_bytes(path: Path) -> int:
    """UTF-8 byte length of a page's prose, excluding citation URL targets, Sources section, and conflict trailer."""
    text = path.read_text(encoding="utf-8", errors="replace")
    text = TRAILER_RE.sub("", text)
    text = SOURCES_SECTION_RE.sub("", text)
    text = LINK_TARGET_RE.sub("]", text)
    return len(text.encode("utf-8"))
