"""Compile independent source shards into Skill-shaped Markdown drafts."""

from vikingbot.compile.pipeline_io import bounded_jobs


async def run(runtime, node, shards):
    """Generate Markdown per source shard, retaining only completed jobs."""
    transform = getattr(runtime.contract, node.task)

    async def generate(item):
        """Read the shard's snapshots through evidence tools; provenance is attached by runtime."""
        index, assigned = item
        refs = [source.source_id for source in assigned]
        topics = runtime.shard_topics[index] if runtime.shard_topics else []
        has_deleted = any(source.metadata.get("change_type") == "deleted" for source in assigned)
        draft_only = bool(
            runtime.contract
            and runtime.contract.reduce is not None
            and not runtime.skill_target
            and not has_deleted
        )
        try:
            outputs = await runtime.generate(
                f"{node.name}-{index}",
                transform.instructions,
                {
                    "inputs": [
                        {
                            "id": source.source_id,
                            "payload": {**source.metadata, "source_ranges": [source.source_id]},
                        }
                        for source in assigned
                    ],
                    **({"topics": topics} if topics else {}),
                    **({"draft_only": True} if draft_only else {}),
                },
                refs,
                stage="map",
            )
        except BaseException:
            for ref in refs:
                runtime.status[ref] = "failed"
            raise
        for ref in refs:
            runtime.status[ref] = "prepared" if outputs else "unreferenced"
        return outputs

    outputs = await bounded_jobs(
        enumerate(shards),
        generate,
        concurrency=runtime.limits.source_concurrency,
        failures=runtime.failures,
    )
    return [document for job in outputs for document in job]
