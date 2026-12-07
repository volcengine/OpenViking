"""Build a read-only RagFS grep snapshot from a quiescent corpus directory."""

import argparse
import os
import sqlite3
import tempfile
import uuid
from pathlib import Path

SCHEMA = """
CREATE TABLE snapshot(version INTEGER NOT NULL, generation TEXT NOT NULL);
CREATE TABLE nodes(id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, parent TEXT,
                   name TEXT NOT NULL, directory INTEGER NOT NULL, mtime INTEGER NOT NULL,
                   body BLOB);
CREATE INDEX children ON nodes(parent);
CREATE VIRTUAL TABLE grams USING fts5(terms, content='', detail=none,
                                     tokenize='trigram case_sensitive 1');
"""


def build(source: Path, output: Path) -> None:
    """Publish a new archive using depth-first row IDs and file-level trigram postings."""
    source = source.resolve(strict=True)
    output = output.resolve()
    if not source.is_dir() or output.is_relative_to(source):
        raise ValueError("Use a corpus directory and an output path outside that directory")
    if output.exists():
        raise FileExistsError(output)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        staged = Path(tmp) / "snapshot.sqlite"
        staged.touch(mode=0o600)
        db = sqlite3.connect(staged)
        try:
            db.executescript(SCHEMA)
            db.execute("INSERT INTO snapshot VALUES(1, ?)", (uuid.uuid4().hex,))

            def visit(path: Path, relative: str, parent: str | None) -> None:
                # Never follow links outside the exported resource subtree.
                if path.is_symlink() or not (path.is_dir() or path.is_file()):
                    return
                directory = path.is_dir()
                body = None if directory else path.read_bytes()
                row = db.execute(
                    "INSERT INTO nodes(path,parent,name,directory,mtime,body) VALUES(?,?,?,?,?,?)",
                    (
                        relative,
                        parent,
                        path.name if parent else "",
                        directory,
                        max(0, int(path.stat().st_mtime)),
                        body,
                    ),
                )
                if body is None:
                    for child in sorted(path.iterdir(), key=lambda p: p.name):
                        visit(child, relative.rstrip("/") + "/" + child.name, relative)
                elif b"\0" not in body:
                    # Match the reader's UTF-8 decoding. The index proposes files;
                    # the Rust regex still decides every returned line.
                    db.execute(
                        "INSERT INTO grams(rowid,terms) VALUES(?,?)",
                        (row.lastrowid, body.decode("utf-8", "replace").casefold()),
                    )

            visit(source, "/", None)
            db.commit()
        finally:
            db.close()
        # A competing builder can never replace an already published generation.
        os.link(staged, output)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    build(args.source, args.output)


if __name__ == "__main__":
    main()
