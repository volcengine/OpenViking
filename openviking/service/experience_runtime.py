# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Stateless Experience retrieval and current-context DAG evaluation."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from pydantic import Field, StrictBool, StrictInt, StrictStr, field_validator

from openviking.core.namespace import canonical_user_root
from openviking.models.jev import JevClient
from openviking.server.identity import RequestContext
from openviking.session.archive_store import is_storage_not_found
from openviking.session.memory.experience.dag import (
    MAX_NODES,
    AllOfNode,
    AnyOfNode,
    BooleanValueSchema,
    Dag,
    DagAction,
    DagCompletedNode,
    DagInstance,
    DagModel,
    DagTriggerCondition,
    SlotProvider,
    SlotValueSchema,
    TellAgent,
)
from openviking.session.memory.experience.smt import compile_smt_dag
from openviking.session.memory.experience.state import (
    MAX_SESSION_STATE_CHARS,
    bound_session_state,
    serialize_state,
)
from openviking.session.memory.experience.version import committed_exp_oid, validate_exp_oid
from openviking.session.memory.experience_lineage import canonical_experience_uri
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig
from openviking_cli.utils.config.jev_config import JevConfig

from .experience_dag_decider import (
    DAG_VALUE_RULES,
    ExperienceDagDecider,
    LlmDagDecisionEvaluator,
    _evaluate_probes,
)

_EXPERIENCE_CANDIDATE_LIMIT = 10


def _validate_session_state(value: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if any(
        message.get("role") not in ("system", "developer", "user", "assistant", "tool")
        for message in value
    ):
        raise ValueError("Session state messages must have a valid role")
    if len(serialize_state(value)) > MAX_SESSION_STATE_CHARS:
        raise ValueError(f"Session state exceeds {MAX_SESSION_STATE_CHARS} serialized characters")
    return value


class AdvanceExperienceRequest(DagModel):
    experience_uri: str
    exp_oid: str | None = None
    state: list[dict[str, Any]] = Field(min_length=1)

    @field_validator("exp_oid")
    @classmethod
    def validate_oid(cls, value: str | None) -> str | None:
        return validate_exp_oid(value) if value is not None else None

    @field_validator("state")
    @classmethod
    def validate_state(cls, value: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return _validate_session_state(value)


class AdvanceExperienceResult(DagModel):
    experience_uri: str
    exp_oid: str
    state: Literal["pending", "running", "completed"]
    actions: list[DagAction]
    waiting_for_context: list[int]
    slot_values: dict[str, StrictBool | StrictInt | StrictStr]
    executed_nodes: list[int]
    current_nodes: list[int]
    node_slots: dict[int, str]
    completed_nodes: list[DagCompletedNode]


class SearchExperienceRequest(DagModel):
    query: str = Field(min_length=1, max_length=16_384)
    state: list[dict[str, Any]] = Field(min_length=1)
    experience_names: list[str] = Field(default_factory=list, max_length=10)
    limit: int = Field(
        default=3,
        ge=1,
        le=10,
        description="Maximum number of context-selected Experiences after evaluating vector candidates",
    )
    score_threshold: float | None = 0.15
    experience_oids: dict[str, str] = Field(default_factory=dict, max_length=100)

    @field_validator("experience_oids")
    @classmethod
    def validate_oids(cls, value: dict[str, str]) -> dict[str, str]:
        return {uri: validate_exp_oid(oid) for uri, oid in value.items()}

    @field_validator("state")
    @classmethod
    def validate_state(cls, value: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return _validate_session_state(value)

    @field_validator("query")
    @classmethod
    def validate_query(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("query must not be blank")
        return value.strip()

    @field_validator("experience_names")
    @classmethod
    def validate_experience_names(cls, names: list[str]) -> list[str]:
        normalized: list[str] = []
        for name in names:
            value = str(name or "").strip()
            if not value or value in {".", ".."} or "/" in value or "\\" in value:
                raise ValueError("experience_names must contain simple non-empty names")
            if value not in normalized:
                normalized.append(value)
        return normalized


class ExperienceInstruction(DagModel):
    experience_uri: str
    exp_oid: str
    node_id: int
    slot_name: str
    provider: SlotProvider
    description: str
    value_schema: SlotValueSchema = Field(default_factory=BooleanValueSchema)
    conditions: list[DagTriggerCondition]


class SearchExperienceError(DagModel):
    experience_uri: str
    error: str
    retryable: bool = False


class SearchExperienceResult(DagModel):
    query: str
    matched_experience_uris: list[str]
    instructions: list[ExperienceInstruction]
    experiences: list[AdvanceExperienceResult]
    errors: list[SearchExperienceError]


@dataclass(slots=True)
class _LoadedExperience:
    uri: str
    exp_oid: str
    instance: DagInstance


@dataclass(slots=True)
class _LazyVlmDecisionEvaluator:
    vlm_resolver: Any
    account_id: str

    async def evaluate(
        self,
        *,
        state: Any,
        questions: dict[str, dict[str, Any]],
    ) -> dict[str, dict[str, Any]]:
        if not questions:
            return {}
        if self.vlm_resolver is None:
            raise RuntimeError(
                "Int DAG questions require a VLM resolver when Jev is the primary decider"
            )
        vlm = await self.vlm_resolver.get_vlm(self.account_id)
        return await LlmDagDecisionEvaluator(vlm).evaluate(state=state, questions=questions)


class _SlotFillingResult(DagModel):
    slot_values: dict[str, StrictBool | StrictInt | StrictStr]


_SLOT_PROMPT = (
    """Return only JSON: {"slot_values": {"slot_name": value}}. Never call tools.
Use each node's value_schema, not its branch shape: boolean emits a JSON boolean;
int emits a JSON integer;
enum emits one exact key from value_schema.choices. Omit unknown slots.
Output only defined information-source slots, not raw IDs, objects or undeclared values.
Never emit values for AllOfNode, AnyOfNode or TellAgent: joins are computed locally and advice is emitted separately.
"""
    + DAG_VALUE_RULES
)


@dataclass(slots=True)
class ExperienceRuntime:
    viking_fs: Any
    vlm_resolver: Any
    dag_decider_config: DagDeciderConfig | None = None
    dag_decider: Any = None
    jev_config: JevConfig | None = None

    async def search(
        self,
        request: SearchExperienceRequest,
        ctx: RequestContext,
    ) -> SearchExperienceResult:
        """Recall applicable Experience DAGs and return only their current instructions."""
        request = SearchExperienceRequest.model_validate(request.model_dump())
        query = request.query
        target_uri = f"{canonical_user_root(ctx)}/memories/experiences"
        if request.experience_names:
            uris = []
            for name in request.experience_names:
                uri = f"{target_uri}/{name.removesuffix('.md')}.md"
                if uri not in uris:
                    uris.append(uri)
        else:
            try:
                found = await self.viking_fs.find(
                    query=query,
                    target_uri=target_uri,
                    limit=_EXPERIENCE_CANDIDATE_LIMIT,
                    score_threshold=request.score_threshold,
                    level=[2],
                    ctx=ctx,
                )
            except Exception as exc:
                if is_storage_not_found(exc):
                    return SearchExperienceResult(
                        query=query,
                        matched_experience_uris=[],
                        instructions=[],
                        experiences=[],
                        errors=[],
                    )
                raise

            memories = found.get("memories", []) if isinstance(found, dict) else found.memories
            uris = []
            for item in memories:
                uri = item.get("uri", "") if isinstance(item, dict) else getattr(item, "uri", "")
                uri = canonical_experience_uri(str(uri), ctx)
                if uri and uri not in uris:
                    uris.append(uri)

        loaded: list[_LoadedExperience] = []
        errors: list[SearchExperienceError] = []
        missing_uris: set[str] = set()
        # Each call evaluates only this call's candidates, never historical active instances.
        candidate_uris = uris[:_EXPERIENCE_CANDIDATE_LIMIT]
        for uri in candidate_uris:
            try:
                item = await self._load_experience(
                    uri,
                    ctx,
                    exp_oid=request.experience_oids.get(uri),
                    missing_ok=bool(request.experience_names)
                    and uri not in request.experience_oids,
                )
                if item is None:
                    missing_uris.add(uri)
                else:
                    loaded.append(item)
            except Exception as exc:
                errors.append(_search_error(uri, exc))

        results, batch_errors = await self._advance_many_with_decider(loaded, request, ctx)
        experiences = list(results.values())
        errors.extend(batch_errors)
        instances = {item.uri: item.instance for item in loaded}
        return SearchExperienceResult(
            query=query,
            matched_experience_uris=(
                [uri for uri in uris if uri not in missing_uris]
                if request.experience_names
                else list(results)
            ),
            instructions=[
                ExperienceInstruction(
                    experience_uri=result.experience_uri,
                    exp_oid=result.exp_oid,
                    node_id=action.node_id,
                    slot_name=action.slot_name,
                    provider=action.provider,
                    value_schema=action.value_schema,
                    description=action.description,
                    conditions=instances[result.experience_uri].trigger_conditions(action.node_id),
                )
                for result in experiences
                for action in result.actions
            ],
            experiences=experiences,
            errors=errors,
        )

    async def _advance_many_with_decider(
        self,
        loaded: list[_LoadedExperience],
        request: SearchExperienceRequest,
        ctx: RequestContext,
    ) -> tuple[dict[str, AdvanceExperienceResult], list[SearchExperienceError]]:
        errors: list[SearchExperienceError] = []
        if not loaded:
            return {}, errors

        try:
            config = self.dag_decider_config or DagDeciderConfig()
            if self.dag_decider is not None:
                decider = self.dag_decider
            elif config.provider == "jev" and self.jev_config is not None:
                decider = ExperienceDagDecider(
                    config=config,
                    evaluator=JevClient(self.jev_config),
                    int_evaluator=_LazyVlmDecisionEvaluator(self.vlm_resolver, ctx.account_id),
                )
            elif config.provider == "vlm":
                if self.vlm_resolver is None:
                    raise RuntimeError(
                        "VLM DAG decider is enabled but the account VLM resolver is missing"
                    )
                vlm = await self.vlm_resolver.get_vlm(ctx.account_id)
                decider = ExperienceDagDecider(
                    config=config,
                    evaluator=LlmDagDecisionEvaluator(vlm),
                )
            else:
                raise RuntimeError("DAG decision provider configuration is missing")

            decision_state = self._decision_state(request.state)
            values_by_uri = await decider.decide(
                [item.instance for item in loaded],
                state=decision_state,
                select_limit=None if request.experience_names else request.limit,
            )
        except Exception as exc:
            errors.extend(
                SearchExperienceError(
                    experience_uri=item.uri,
                    error=str(exc),
                    retryable=True,
                )
                for item in loaded
            )
            return {}, errors

        results: dict[str, AdvanceExperienceResult] = {}
        by_uri = {item.uri: item for item in loaded}
        selected = (
            loaded
            if request.experience_names
            else [by_uri[uri] for uri in values_by_uri if uri in by_uri]
        )
        for item in selected:
            try:
                merged = dict(values_by_uri.get(item.uri, {}))
                merged.update(_evaluate_probes(item.instance, decision_state))
                _merge_decisions(item.instance, merged)
                results[item.uri] = _advance_result(item)
            except Exception as exc:
                errors.append(_search_error(item.uri, exc))
        return results, errors

    async def _load_experience(
        self,
        experience_uri: str,
        ctx: RequestContext,
        *,
        missing_ok: bool = False,
        exp_oid: str | None = None,
    ) -> _LoadedExperience | None:
        uri = canonical_experience_uri(experience_uri, ctx)
        if uri is None:
            raise PermissionDeniedError("Experience must belong to the current user")
        try:
            if exp_oid is None:
                snapshot = await self.viking_fs.commit(
                    message="Snapshot experience for execution", paths=[uri], ctx=ctx
                )
                exp_oid = committed_exp_oid(snapshot)
            raw = await self.viking_fs.show(exp_oid, path=uri, ctx=ctx)
        except Exception as exc:
            if missing_ok and is_storage_not_found(exc):
                return None
            raise
        memory = MemoryFileUtils.read(raw.decode("utf-8"), uri=uri)
        dag = compile_smt_dag(memory.plain_content())
        dag.validate_graph()
        return _LoadedExperience(
            uri=uri, exp_oid=exp_oid, instance=DagInstance(experience_uri=uri, dag=dag)
        )

    async def advance(
        self,
        session_uri: str,
        request: AdvanceExperienceRequest,
        ctx: RequestContext,
    ) -> AdvanceExperienceResult:
        """Evaluate the supplied snapshot, or capture the current template on first use."""
        request = AdvanceExperienceRequest.model_validate(request.model_dump())
        await self.viking_fs.stat(session_uri, ctx=ctx, skip_count=True)
        try:
            loaded = await self._load_experience(
                request.experience_uri, ctx, exp_oid=request.exp_oid
            )
        except (ValueError, TypeError) as exc:
            raise InvalidArgumentError(f"Invalid experience DAG: {exc}") from exc
        assert loaded is not None
        return await self._advance_loaded(loaded, request, ctx)

    def _decision_state(self, state: list[dict[str, Any]]) -> list[dict[str, Any]]:
        config = self.dag_decider_config or DagDeciderConfig()
        return bound_session_state(state, config.max_state_chars)

    async def _advance_loaded(
        self,
        loaded: _LoadedExperience,
        request: AdvanceExperienceRequest,
        ctx: RequestContext,
    ) -> AdvanceExperienceResult:
        try:
            decision_state = self._decision_state(request.state)
            vlm = await self.vlm_resolver.get_vlm(ctx.account_id)
            response = await vlm.get_completion_async(
                messages=[
                    {"role": "system", "content": _SLOT_PROMPT},
                    {
                        "role": "user",
                        "content": serialize_state(
                            {
                                "dag": loaded.instance.dag.model_dump(mode="json"),
                                "state": decision_state,
                            }
                        ),
                    },
                ],
                max_tokens=8192,
            )
            if getattr(response, "tool_calls", None) or getattr(
                response, "finish_reason", "stop"
            ) not in ("stop", "end_turn"):
                raise ValueError("Slot filling did not return a complete text response")
            content = response if isinstance(response, str) else response.content
            filled = _SlotFillingResult.model_validate_json(content)
            merged: dict[str, bool | int | str] = dict(filled.slot_values)
            merged.update(_evaluate_probes(loaded.instance, decision_state))
            _merge_decisions(loaded.instance, merged)
            return _advance_result(loaded)
        except (ValueError, TypeError) as exc:
            raise InvalidArgumentError(f"Invalid experience DAG or slot values: {exc}") from exc


def _search_error(uri: str, exc: Exception) -> SearchExperienceError:
    return SearchExperienceError(
        experience_uri=uri,
        error=str(exc),
        retryable=not isinstance(
            exc, (InvalidArgumentError, ValueError, TypeError, PermissionDeniedError)
        ),
    )


def _internal_slots(dag: Dag) -> set[str]:
    mode_a_slots = {a.slot_name for a in dag.assertions if a.resolves_var is None}
    define_slots = {d.name for d in dag.defines}
    return mode_a_slots | define_slots | {
        node.slot_name
        for node in dag.nodes.values()
        if isinstance(node, (AllOfNode, AnyOfNode)) or isinstance(node.slot_provider, TellAgent)
    }


def _merge_decisions(
    instance: DagInstance,
    values: dict[str, bool | int | str],
) -> None:
    internal_slots = _internal_slots(instance.dag)
    instance.merge_slot_values(
        {name: value for name, value in values.items() if name not in internal_slots},
    )


def _advance_result(loaded: _LoadedExperience) -> AdvanceExperienceResult:
    instance = loaded.instance
    actions_by_id: dict[int, DagAction] = {}
    for _ in range(MAX_NODES + 1):
        actions, waiting = instance.advance()
        actions_by_id.update((action.node_id, action) for action in actions)
        tells = [action for action in actions if isinstance(action.provider, TellAgent)]
        if not tells:
            break
        # A Tell emits advice; it is not a delivery gate. Traverse its successors in
        # this evaluation without asking whether any client has received that advice.
        instance.merge_slot_values(dict.fromkeys((action.slot_name for action in tells), True))
    internal_slots = _internal_slots(instance.dag)
    values = {
        name: value for name, value in instance.slot_values.items() if name not in internal_slots
    }
    executed = [
        node_id
        for node_id in instance.executed_nodes
        if instance.dag.nodes[node_id].slot_name not in internal_slots
    ]
    actions = list(actions_by_id.values())
    current = sorted({*waiting, *actions_by_id})
    return AdvanceExperienceResult(
        experience_uri=loaded.uri,
        exp_oid=loaded.exp_oid,
        state="running" if current else "completed",
        actions=actions,
        waiting_for_context=waiting,
        slot_values=values,
        executed_nodes=executed,
        current_nodes=current,
        node_slots={key: node.slot_name for key, node in instance.dag.nodes.items()},
        completed_nodes=[
            DagCompletedNode(
                node_id=key,
                slot_name=instance.dag.nodes[key].slot_name,
                slot_value=values[instance.dag.nodes[key].slot_name],
                evidence_refs=instance.slot_evidence.get(instance.dag.nodes[key].slot_name, []),
            )
            for key in executed
        ],
    )
