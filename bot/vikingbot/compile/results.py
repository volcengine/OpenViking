"""Runtime-owned source and Markdown identities, independent of model submission schemas."""

from dataclasses import dataclass, field

from pydantic import BaseModel, ConfigDict, Field


@dataclass
class Source:
    """An immutable prepared input range; source_id also addresses its evidence snapshot."""

    source_id: str
    metadata: dict


@dataclass
class Document:
    """A completed Markdown file in a private workspace with assignment-level provenance.

    path is relative to the publication root; workspace_path identifies its actual bytes.
    source_refs tracks assigned source ranges. worker_summary is the producing worker's
    account of its findings and open issues, carried only with the assigned draft.
    """

    path: str
    workspace_path: str
    source_refs: list[str] = field(default_factory=list)
    worker_summary: str = ""
    # SHA-256 of this target read by the producing worker, or None for create-only writes.
    target_sha256: str | None = None
    # The worker's result.json: carried with its drafts for later stages, never published.
    manifest: dict | None = None
    # Keep unresolved candidates separate. One can still update its original path.
    preserve_separate: bool = False
    # A newer target version requires a fresh compile rather than a whole-file conflict merge.
    strict_revision: bool = False


@dataclass
class Group:
    """Markdown drafts processed together, plus selected existing target files."""

    group_id: str
    documents: list[Document]
    target_uris: list[str] = field(default_factory=list)
    # Semantic routing completed for all members, so other routed groups can keep separate paths.
    routed: bool = False


class MergeDecision(BaseModel):
    """Complete merged Markdown, or null when the competing edits cannot be reconciled."""

    content: str | None


class RouteDecision(BaseModel):
    """Candidate links selected for one draft; history stays inside recalled target files."""

    model_config = ConfigDict(extra="forbid")
    document: str
    related: list[str] = Field(default_factory=list)
    history: list[str] = Field(default_factory=list)


class RouteResponse(BaseModel):
    """Exactly one routing decision per assigned draft, validated against its candidates."""

    model_config = ConfigDict(extra="forbid")
    decisions: list[RouteDecision]
