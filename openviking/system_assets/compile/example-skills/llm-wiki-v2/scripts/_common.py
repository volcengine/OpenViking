"""Shared pure-stdlib helpers for LLM Wiki compile scripts (no domain-specific vocabularies)."""

import random
import re
import time
from collections import OrderedDict
from pathlib import Path

HUMAN_FIX_PLAN = "用户手动解决内容冲突，修正后的内容如正文所示"
TRAILER_RE = re.compile(r"<!--\s*CONFLICTS_CONTENT\b(.*?)-->", re.DOTALL)
FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.DOTALL)
ANCHOR_RE = re.compile(r"\[\[([A-Za-z0-9][A-Za-z0-9_-]*)\]\](.+?)\[\[/\1\]\]")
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


def read_entry(entry: dict, workspace: Path) -> str:
    """Read a ledger entry's text from disk (local) or staged cache (viking://)."""
    if entry.get("local_path"):
        return Path(entry["local_path"]).read_bytes().decode("utf-8")
    return (workspace / entry["cached_path"]).read_bytes().decode("utf-8")


def normalise_title(title: str) -> str:
    """A title reduced to its letters and digits, so two spellings of one title compare equal."""
    return re.sub(r"[\W_]+", "", title).casefold()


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


def sentence_count(text: str) -> int:
    """Sentences in a span, ignoring decimals, abbreviations, and dots inside version numbers."""
    stripped = text.strip().rstrip("\"'”’)]}*")
    if not stripped or stripped[-1] not in ".!?。！？":
        return 0
    count = 1
    for pos, char in enumerate(stripped[:-1]):
        if char not in ".!?。！？":
            continue
        if char == "." and not sentence_end(stripped, pos):
            continue
        following = stripped[pos + 1 : pos + 2]
        if not following or following.isspace() or char in "。！？" or following.isupper() or following.isdigit():
            count += 1
    return count


def is_anchor_text(text: str) -> bool:
    """Whether a conflict anchor may hold this text: one sentence, or two that belong together.

    A claim and the exception to it often need a second sentence; forcing them into one
    produced anchors that read wrongly or failed the check.
    """
    return 0 < sentence_count(text) <= 2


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
