#!/usr/bin/env python3
"""Plan the compile: bucket the documents, then pack the buckets into nodes.

Which documents belong together is the one planning decision a model makes, and it
makes it from paths and titles alone. Everything around that decision is deterministic
and lives here, so a run is reproducible from its plan file:

    write_plan_inputs()  listing files and a task sheet for the plan worker
    check_plan()         what is wrong with a plan worker's answer
    normalize_plan()     repair that answer: unknown ids, duplicates, missing documents
    page_units()         changes that rewrite the same existing page, bound together
    pack_nodes()         cut the buckets into nodes under a token budget

Without a plan, fallback_plan() groups by directory, so the pipeline still runs.

The same protocol plans source documents (a bucket plan) and draft pages (semantic
groups): a listing entry is any {id, title, directory} object with an optional note.

Usage:
    python3 planning.py check --plan <bucket_plan.json> --input <plan_input.json>
"""

import argparse
import hashlib
import json
import re
import sys
from collections import Counter, OrderedDict, defaultdict
from pathlib import Path

DEFAULT_TOKEN_BUDGET = 60000
PLAN_LISTING_ENTRIES = 800   # rows in one listing file; a plan worker reads one per pass
PLAN_LISTING_CHARS = 16000   # and a listing never grows past this many characters
NODE_TAIL_SHARE = 0.35       # a bucket's last node is "nearly empty" below this share of the budget
NODE_TAIL_TOLERANCE = 1.15   # such a tail joins its neighbour when the two still fit this far over
SMALL_NODE_SHARE = 0.25      # a node below this share of the budget joins its small neighbours
SMALL_BUCKET_DOCUMENTS = 5   # the plan check reports buckets smaller than this
PLAN_FILE = "bucket_plan.json"
INPUT_FILE = "plan_input.json"


def directory_of(path: str, depth: int = 2) -> str:
    """The directory group of a path: at most two levels, so a deep tree stays readable."""
    parts = path.split("/")
    return "/".join(parts[:-1][:depth]) if len(parts) > 1 else ""


# Two documents are the same text when this share of their tokens is shared ...
NEAR_DUPLICATE_SHARE = 0.97
# ... and their fingerprints differ in at most this many bits.
NEAR_DUPLICATE_BITS = 3
# A band of templates that differ only in a value can hold thousands of documents. Each one
# is compared with its that many nearest neighbours in the band and no more, so folding stays
# close to linear; a duplicate farther away is simply compiled twice.
BAND_COMPARISONS = 200
_LANES, _LANE_BITS = 64, 16
# One counter per fingerprint bit, packed into a single integer so a text is folded in a
# few operations per shingle instead of sixty-four.
_NEUTRAL = sum(1 << (_LANE_BITS * lane) for lane in range(_LANES)) * 0x8000
_HALF = sum(1 << (_LANE_BITS * lane) for lane in range(_LANES))
_SPREAD = tuple(
    sum(((byte >> bit) & 1) << (_LANE_BITS * bit) for bit in range(8)) for byte in range(256)
)


def simhash(text: str, width: int = 4) -> int:
    """A 64-bit fingerprint of a text's token sequence.

    Each run of ``width`` tokens votes for the bits of its hash, so two texts that differ
    in a few words end up with fingerprints that differ in a few bits.
    """
    tokens = re.findall(r"[a-z0-9]+|[\u3400-\u9fff]", text.casefold())[:2000] or [""]
    counts = _NEUTRAL
    for start in range(max(1, len(tokens) - width + 1)):
        digest = hashlib.blake2b(" ".join(tokens[start : start + width]).encode("utf-8"), digest_size=8).digest()
        value = int.from_bytes(digest, "big")
        spread = 0
        for index in range(8):
            spread |= _SPREAD[(value >> (8 * index)) & 0xFF] << (_LANE_BITS * 8 * index)
        counts += 2 * spread - _HALF
    fingerprint = 0
    for lane in range(_LANES):
        if (counts >> (_LANE_BITS * lane)) & 0xFFFF >= 0x8000:
            fingerprint |= 1 << lane
    return fingerprint


def _hamming(left: int, right: int) -> int:
    return bin(left ^ right).count("1")


def _words(text: str) -> list:
    return re.findall(r"[a-z0-9]+|[\u3400-\u9fff]", text.casefold())


def _profile(text: str) -> tuple:
    """(tokens, token counts, sorted numbers) of a text, for comparing it with another."""
    tokens = _words(text)
    return tokens, Counter(tokens), sorted(re.findall(r"\d+", text))


def _same_text(left: tuple, right: tuple) -> bool:
    """Whether two documents say the same thing, numbers included.

    A document that differs in a value states something different, whatever its
    fingerprint says, so the numbers have to agree exactly.
    """
    left_tokens, left_counts, left_numbers = left
    right_tokens, right_counts, right_numbers = right
    if left_numbers != right_numbers:
        return False
    shared = sum(min(count, right_counts[token]) for token, count in left_counts.items())
    return 2 * shared >= NEAR_DUPLICATE_SHARE * (len(left_tokens) + len(right_tokens))


def fold_duplicates(texts: dict) -> dict:
    """Documents that carry nothing new: {document id: (kept document id, reason)}.

    An empty document is noise. Two documents are duplicates when their text is identical,
    or when their fingerprints are close and they say the same thing. Of a group the first
    document in path order is kept and the others point to it.
    """
    dropped, seen, fingerprints, profiles, bands = {}, {}, {}, {}, defaultdict(list)
    for document in sorted(texts):
        if not texts[document].strip():
            dropped[document] = (None, "empty document")
            continue
        digest = hashlib.sha256(" ".join(texts[document].split()).encode("utf-8")).hexdigest()
        if digest in seen:
            dropped[document] = (seen[digest], "identical text")
            continue
        seen[digest] = document
        fingerprints[document] = simhash(texts[document])
        profiles[document] = _profile(texts[document])
        # Four bands of sixteen bits: candidates must share at least one band.
        for band in range(4):
            bands[(band, (fingerprints[document] >> (16 * band)) & 0xFFFF)].append(document)
    for (band, _), members in bands.items():
        # Within a band those bits are equal, so ordering by the remaining bits puts the
        # closest fingerprints next to each other.
        members = sorted(members, key=lambda document: fingerprints[document] & ~(0xFFFF << (16 * band)))
        for position, kept in enumerate(members):
            if kept in dropped:
                continue
            misses = 0
            for distance in range(1, len(members)):
                for index in (position - distance, position + distance):
                    if not 0 <= index < len(members) or members[index] in dropped:
                        continue
                    other = members[index]
                    if _hamming(fingerprints[kept], fingerprints[other]) <= NEAR_DUPLICATE_BITS and _same_text(profiles[kept], profiles[other]):
                        dropped[other] = (kept, "near-duplicate text")
                    else:
                        misses += 1
                if misses > BAND_COMPARISONS:
                    break
    # A kept document may itself have been folded into an earlier one; point at the original.
    for document in sorted(dropped):
        kept = dropped[document][0]
        while kept in dropped:
            kept = dropped[kept][0]
        dropped[document] = (kept, dropped[document][1])
    return dropped


def listing_batches(entries: list) -> list:
    """Cut listing entries into files a plan worker reads in one pass."""
    batches, batch, used = [], [], 0
    for entry in entries:
        size = len(entry["id"]) + len(entry.get("title", "")) + len(entry.get("note", "")) + 24
        if batch and (len(batch) >= PLAN_LISTING_ENTRIES or used + size > PLAN_LISTING_CHARS):
            batches.append(batch)
            batch, used = [], 0
        batch.append(entry)
        used += size
    if batch:
        batches.append(batch)
    return batches


def needs_rows(directory: str, members: list, budget: int) -> bool:
    """Whether a directory is listed document by document instead of as one row.

    A flat corpus has no directory signal, and a directory that spans several nodes is
    too coarse a unit: both are listed by title.
    """
    if not directory:
        return len(members) > 1
    return sum(member.get("tokens", 0) for member in members) > 2 * budget


def render_listing(batch: list, number: int, total: int, heading: str, known: list, directories: list) -> str:
    lines = [
        f"# Plan listing {number}/{total} — {heading}",
        "",
        "Every row is one document. Refer to a document by its number, for example `#12`.",
        "",
    ]
    if known:
        lines += ["Buckets that already exist, reused by later batches of this run:", ""]
        for name, note in known:
            lines.append(f"- **{name}**" + (f" — {note}" if note else ""))
        lines.append("")
    if len(directories) > 1:
        lines += [
            "## Directories",
            "",
            "Assign a whole directory at once by naming it under `directories`. A directory listed below "
            "with its documents can also be split by naming single documents.",
            "",
            "| Directory | Documents | Tokens | Sample titles |",
            "| --- | --- | --- | --- |",
        ]
        for item in directories:
            titles = "; ".join(title.replace("|", "/") for title in item["titles"] if title)
            lines.append(f"| `{item['directory']}` | {item['documents']} | {item['tokens']} | {titles} |")
        lines.append("")
    lines += ["## Documents", "", "| # | Path | Title | Tokens |", "| --- | --- | --- | --- |"]
    for entry in batch:
        title = entry.get("title", "").replace("|", "/")
        note = (entry.get("note") or "").replace("|", "/")
        if note and note != title:
            title = f"{title} — {note}"
        lines.append(f"| {entry['number']} | `{entry['id']}` | {title} | {entry.get('tokens', 0)} |")
    return "\n".join(lines) + "\n"


def write_plan_inputs(entries: list, out_dir, *, skill_dir: str, output_path: str, known=None, heading="", guidance=()) -> dict:
    """Write plan_input.json, the listing files and the plan worker's task sheet.

    Returns {"input", "listings", "task"}. ``entries`` are {id, title, directory?, tokens?, note?}.
    """
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    budget = DEFAULT_TOKEN_BUDGET
    ordered = sorted(entries, key=lambda entry: entry["id"])
    for number, entry in enumerate(ordered, 1):
        entry["number"] = number
        entry.setdefault("directory", directory_of(entry["id"]))
    payload = {"entries": ordered, "budget": budget}
    input_path = out_dir / INPUT_FILE
    input_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    by_dir = OrderedDict()
    for entry in ordered:
        by_dir.setdefault(entry["directory"], []).append(entry)
    rows = []
    for directory, members in by_dir.items():
        if needs_rows(directory, members, budget) or len(by_dir) == 1:
            rows.extend(members)
    if not rows:
        rows = list(ordered)

    directories = [
        {
            "directory": directory or "(root)",
            "documents": len(members),
            "tokens": sum(member.get("tokens", 0) for member in members),
            "titles": [member.get("title", "") for member in members[:3]],
        }
        for directory, members in by_dir.items()
    ]

    batches = listing_batches(rows)
    listings = []
    for number, batch in enumerate(batches, 1):
        path = out_dir / f"plan_listing_{number:02d}.md"
        path.write_text(render_listing(batch, number, len(batches), heading, known or [], directories), encoding="utf-8")
        listings.append(path.as_posix())

    lines = [
        f"# Plan task — {heading}",
        "",
        "You are planning a Wiki compile. Group the listed documents into buckets. Documents in one "
        "bucket are compiled together, so put together what explains the same subject and keep apart "
        "what does not.",
        "",
        "## Read",
        "",
    ]
    for path in listings:
        lines.append(f"- `{path}`")
    lines += ["", "## Rules", ""]
    lines += [f"- {rule}" for rule in guidance]
    lines += [
        "- Use only paths and titles. Do not open the documents.",
        "- Every listed document belongs to exactly one bucket.",
        "- A document you name under `documents` follows that bucket even when its directory is named under another.",
        "- Name each bucket after its subject, in 1 to 4 words.",
        "- One bucket per document is not a plan: merge until each bucket holds a coherent subject.",
        "- `related` lists bucket pairs whose subjects overlap; a later stage uses it to look for conflicts between them.",
        "",
        "## Output — write only this",
        "",
        f"- `{output_path}`",
        "",
        "```json",
        '{"buckets": [{"name": "Billing", "directories": ["docs/billing"], "documents": ["#12"]}], "related": [["Billing", "Refunds"]]}',
        "```",
        "",
        "`documents` holds row numbers (`#12`) or exact paths. Then run this once and fix what it lists:",
        "",
        "```bash",
        f"python3 {skill_dir}/scripts/planning.py check --plan {output_path} --input {input_path.as_posix()}",
        "```",
        "",
        "It prints `plan: OK` when every document is in exactly one bucket.",
        "",
    ]
    task = out_dir / "plan_task.md"
    task.write_text("\n".join(lines), encoding="utf-8")
    (out_dir / "plan_directories.json").write_text(json.dumps(directories, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {"input": input_path.as_posix(), "listings": listings, "task": task.as_posix(), "directories": directories}


def bucket_key(name) -> str:
    return " ".join(str(name).split()).strip().lower() or "untitled"


def normalize_plan(entries: list, raw, strict: bool = False) -> tuple:
    """Turn a plan worker's answer into a complete bucket plan.

    A document is placed by its own entry first and by its directory otherwise. One the
    answer never mentions goes to a bucket named after its directory, so the plan is always
    complete; the returned problems say what had to be repaired.
    """
    entries = sorted(entries, key=lambda entry: entry["id"])
    ids = {entry["id"] for entry in entries}
    numbers = {str(number): entry["id"] for number, entry in enumerate(entries, 1)}
    directories = {entry.get("directory", "") for entry in entries}
    problems = []
    buckets = OrderedDict()
    by_directory, by_document = {}, {}

    def bucket(display) -> str:
        key = bucket_key(display)
        if key not in buckets:
            buckets[key] = {"name": str(display).strip() or "Untitled", "documents": []}
        return key

    def resolve(reference) -> str:
        reference = str(reference).strip()
        if reference.startswith("#") and reference[1:] in numbers:
            return numbers[reference[1:]]
        return reference

    for item in (raw or {}).get("buckets") or []:
        if not isinstance(item, dict):
            problems.append("a bucket is not an object")
            continue
        key = bucket(item.get("name") or "")
        for reference in item.get("directories") or []:
            reference = "" if str(reference).strip() == "(root)" else str(reference).strip()
            if reference not in directories:
                problems.append(f"unknown directory {reference or '(root)'}")
                continue
            if reference in by_directory and by_directory[reference] != key:
                problems.append(f"directory {reference} is in two buckets; the first one is kept")
                continue
            by_directory[reference] = key
        for reference in item.get("documents") or item.get("docs") or []:
            document = resolve(reference)
            if document not in ids:
                problems.append(f"unknown document {document[:60]}")
                continue
            if document in by_document and by_document[document] != key:
                problems.append(f"document {document[:60]} is in two buckets; the first one is kept")
                continue
            by_document[document] = key

    named_directories = set(by_directory)
    missing = 0
    assigned = set()
    fallback = {}
    for entry in entries:
        directory = entry.get("directory", "")
        if entry["id"] in by_document:
            key, placed = by_document[entry["id"]], True
        elif directory in named_directories:
            key, placed = by_directory[directory], True
        else:
            # Placed by fallback, which does not make it "named": a caller that treats an
            # unnamed draft as a standalone page must still see it as unnamed.
            missing += 1
            key, placed = fallback.setdefault(directory, bucket(directory or "(root)")), False
        if placed:
            assigned.add(entry["id"])
        buckets[key]["documents"].append(entry["id"])
    if missing:
        problems.append(f"{missing} document(s) are in no bucket; each was placed in a bucket named after its directory")

    names = {key: value["name"] for key, value in buckets.items()}
    related = []
    for pair in (raw or {}).get("related") or []:
        if isinstance(pair, (list, tuple)) and len(pair) == 2 and bucket_key(pair[0]) in names and bucket_key(pair[1]) in names:
            related.append([names[bucket_key(pair[0])], names[bucket_key(pair[1])]])
    plan = {
        "buckets": [value for value in buckets.values() if value["documents"]],
        "related": related,
        # What the answer named. The rest was placed by fallback, which a caller may want
        # to treat differently: an unassigned draft page should stand alone, not be merged.
        "assigned": sorted(assigned),
    }
    if strict and problems:
        raise SystemExit("plan: " + "; ".join(problems))
    return plan, problems


def fallback_plan(entries: list) -> dict:
    """Directory buckets in path order: the plan a run uses when no plan worker ran."""
    buckets = OrderedDict()
    for entry in sorted(entries, key=lambda entry: entry["id"]):
        name = entry.get("directory") or "(root)"
        buckets.setdefault(bucket_key(name), {"name": name, "documents": []})["documents"].append(entry["id"])
    return {"buckets": list(buckets.values()), "related": [], "assigned": sorted(entry["id"] for entry in entries)}


def covered_by(plan: dict) -> set:
    """Document ids an existing plan already places (an incremental run re-plans only the rest)."""
    return {document for bucket in (plan or {}).get("buckets") or [] for document in bucket.get("documents") or []}


def page_units(entries: list, pages_of) -> dict:
    """Bind documents that rewrite the same existing page: {document id: unit id}.

    ``pages_of(document)`` returns the existing pages a change touches. Two changes that
    touch one page are compiled by the same worker, or each rewrites the page without
    the other's changes.
    """
    parent = {}

    def find(item):
        parent.setdefault(item, item)
        while parent[item] != item:
            parent[item] = parent[parent[item]]
            item = parent[item]
        return item

    def union(left, right):
        left, right = find(left), find(right)
        if left != right:
            parent[max(left, right)] = min(left, right)

    owners = defaultdict(list)
    for entry in entries:
        for page in pages_of(entry) or []:
            owners[page].append(entry["id"])
    for members in owners.values():
        for member in members[1:]:
            union(members[0], member)
    return {document: find(document) for document in parent}


def bind_units(plan: dict, units: dict) -> None:
    """Move every document of a unit into the bucket of the unit's first document."""
    where = {document: bucket for bucket in plan["buckets"] for document in bucket["documents"]}
    members = defaultdict(list)
    for document, unit in units.items():
        members[unit].append(document)
    for group in members.values():
        group = sorted(document for document in group if document in where)
        if len(group) < 2:
            continue
        target = where[group[0]]
        for document in group[1:]:
            source = where[document]
            if source is target:
                continue
            source["documents"].remove(document)
            target["documents"].append(document)
            where[document] = target
    for bucket in plan["buckets"]:
        bucket["documents"].sort()


def pack_nodes(plan: dict, tokens: dict, budget: int, units: dict = None) -> list:
    """Cut the buckets into nodes of at most ``budget`` tokens.

    A unit (documents that must travel together) is never split unless it alone exceeds
    the budget. Returns [{bucket, documents, tokens, over_budget}] in plan order.
    """
    units = units or {}
    members = defaultdict(list)
    for document, unit in units.items():
        members[unit].append(document)
    nodes = []
    for bucket in plan["buckets"]:
        pending, taken = sorted(bucket["documents"]), set()
        built, current, used = [], [], 0

        def close():
            nonlocal current, used
            if not current:
                return
            tail = used <= budget * NODE_TAIL_SHARE
            if built and tail and built[-1]["tokens"] + used <= budget * NODE_TAIL_TOLERANCE:
                built[-1]["documents"].extend(current)
                built[-1]["tokens"] += used
            else:
                built.append({"bucket": bucket["name"], "documents": list(current), "tokens": used})
            current, used = [], 0

        for document in pending:
            if document in taken:
                continue
            group = [document]
            if document in units:
                group = sorted(member for member in members[units[document]] if member in bucket["documents"] and member not in taken)
            size = sum(tokens.get(member, 0) for member in group)
            if current and used + size > budget:
                close()
            current.extend(group)
            taken.update(group)
            used += size
        close()
        nodes.extend(built)

    # A bucket of three documents would become a node of its own, with a cold start for
    # every worker. Such nodes join their small neighbours in plan order; the node then
    # spans several buckets, which is why a node carries `buckets`.
    joined = []
    for node in nodes:
        node = {"bucket": node["bucket"], "buckets": [node["bucket"]], "documents": node["documents"], "tokens": node["tokens"]}
        node["small"] = node["tokens"] <= budget * SMALL_NODE_SHARE
        previous = joined[-1] if joined else None
        if previous and previous["small"] and node["small"] and previous["tokens"] + node["tokens"] <= budget:
            previous["documents"].extend(node["documents"])
            previous["tokens"] += node["tokens"]
            previous["buckets"] = sorted(set(previous["buckets"]) | set(node["buckets"]))
            continue
        joined.append(node)
    for node in joined:
        node.pop("small", None)
        node["over_budget"] = node["tokens"] > budget
    return joined


def merge_groups(plan: dict, sizes: dict, sources_of=None, max_bytes: int = 18 * 1024, max_sources: int = 18, max_pages: int = 10) -> list:
    """The buckets that hold more than one page, cut to a size one worker can merge.

    Returns [{bucket, members}]. An oversized bucket is filled page by page up to its
    limits; the members of the fuller parts are then moved forward into the last part,
    so the cut does not leave one page on its own.
    """
    sources_of = sources_of or {}

    def within(members: list) -> bool:
        return (
            len(members) <= max_pages
            and sum(sizes.get(member, 0) for member in members) <= max_bytes
            and len({source for member in members for source in sources_of.get(member, ())}) <= max_sources
        )

    groups = []
    for bucket in plan["buckets"]:
        members = sorted(bucket["documents"])
        parts, current = [], []
        for member in members:
            if current and not within(current + [member]):
                parts.append(current)
                current = []
            current.append(member)
        if current:
            parts.append(current)
        last = parts[-1] if parts else []
        for index in range(len(parts) - 2, -1, -1):
            while len(parts[index]) - 1 > len(last) and within([parts[index][-1]] + last):
                last.insert(0, parts[index].pop())
        groups.extend({"bucket": bucket["name"], "members": part} for part in parts if len(part) > 1)
    return groups


def pack_merge_batches(groups: list, sizes: dict, max_batch_bytes: int, max_subgroups: int = 4) -> list:
    """Bin-pack small independent merge groups into worker batches of at most ``max_batch_bytes``."""
    ordered = sorted(groups, key=lambda group: -sum(sizes.get(member, 0) for member in group["members"]))
    batches = []
    for group in ordered:
        group_bytes = sum(sizes.get(member, 0) for member in group["members"])
        for batch in batches:
            if len(batch["subgroups"]) < max_subgroups and batch["bytes"] + group_bytes <= max_batch_bytes:
                batch["subgroups"].append(group)
                batch["bytes"] += group_bytes
                break
        else:
            batches.append({"subgroups": [group], "bytes": group_bytes})
    return batches


def index_fact_cards(cards: list, aliases=None) -> dict:
    """Group fact cards by the subject they make a claim about: {subject: [card]}.

    ``aliases`` maps a spelling of a subject (lower-cased) to the one it belongs to, so
    "Refunds" and "refund policy" cards are compared with each other.
    """
    aliases = aliases or {}
    table = defaultdict(list)
    for card in cards:
        if not isinstance(card, dict) or not str(card.get("subject", "")).strip():
            continue
        key = bucket_key(card["subject"])
        table[aliases.get(key, key)].append(card)
    return dict(table)


def check_plan(plan_path, input_path) -> int:
    """Exit 0 when the plan places every document exactly once; print what is wrong otherwise."""
    payload = json.loads(Path(input_path).read_text(encoding="utf-8"))
    raw = json.loads(Path(plan_path).read_text(encoding="utf-8"))
    plan, problems = normalize_plan(payload["entries"], raw)
    if problems:
        print("plan: " + str(len(problems)) + " problem(s):", file=sys.stderr)
        for problem in problems:
            print("  " + problem, file=sys.stderr)
        return 1
    small = [bucket["name"] for bucket in plan["buckets"] if len(bucket["documents"]) < SMALL_BUCKET_DOCUMENTS]
    if len(small) > max(5, len(plan["buckets"]) // 2):
        print(
            f"plan: OK, but {len(small)} of {len(plan['buckets'])} buckets hold fewer than {SMALL_BUCKET_DOCUMENTS} "
            "documents; merge the ones that share a subject, then check again",
            file=sys.stderr,
        )
        return 0
    print("plan: OK")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    check = sub.add_parser("check", help="validate a plan worker's bucket_plan.json")
    check.add_argument("--plan", required=True)
    check.add_argument("--input", required=True)
    args = parser.parse_args()
    return check_plan(args.plan, args.input)


if __name__ == "__main__":
    sys.exit(main())
