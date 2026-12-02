# Agent Evolution

The Agent Evolution API reports trajectories linked to a successful read of a specific Experience and their outcome distribution. These operations are currently available through HTTP only. A read establishes the link; it does not prove that the Agent followed the Experience or that the Experience caused an outcome.

The plugin must use `add message` to record a successful OpenViking `read` in the Session, and the `session commit` containing that record must produce a trajectory. `viking://~/memories/experiences/...` resolves to the Session owner's space. Automatic recall and hook injection do not count as explicit reads. A commit that produces no trajectories does not increase the application trajectory count. Accordingly, `total` counts linked trajectories, not `read` calls.

## API Reference

### List Experience application trajectories

Return a paginated list of trajectories that successfully read the specified Experience. The query is restricted to Experiences and trajectories owned by the current user.

**Code Entry Points**:

- `openviking/server/routers/agent_evolution.py:list_experience_trajectories` - HTTP route
- `openviking/service/agent_evolution_service.py:AgentEvolutionService.list_trajectories_by_experience` - Core implementation

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| experience_uri | string | Yes | - | Experience file URI in the current user space |
| limit | integer | No | 50 | Page size from 1 through 1000 |
| offset | integer | No | 0 | Zero-based result offset |
| start_date | string | No | - | Earliest trajectory creation date, inclusive, as a UTC `YYYY-MM-DD` date |
| end_date | string | No | - | Latest trajectory creation date, inclusive, as a UTC `YYYY-MM-DD` date |

**HTTP API**

```
GET /api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}&limit=50&offset=0&start_date=2026-08-01&end_date=2026-08-10
```

```bash
curl -X GET "http://localhost:1933/api/v1/agent-evolution/experiences/trajectories?experience_uri=viking://user/default/memories/experiences/exchange.md&limit=50&offset=0&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "items": [
      {
        "uri": "viking://user/default/memories/trajectories/exchange_20260805020000.md",
        "name": "exchange_20260805020000.md",
        "description": "Handle an exchange request",
        "created_at": "2026-08-05T02:00:00Z",
        "updated_at": "2026-08-05T02:00:00Z"
      }
    ],
    "total": 1,
    "limit": 50,
    "offset": 0,
    "has_more": false
  }
}
```

Each item contains only the indexed fields that are present among `uri`, `name`, `description`, `created_at`, and `updated_at`.

---

### Get Experience outcome distribution

Count trajectories linked to reads of the specified Experience across the five supported outcomes. The query uses exact scalar-tag aggregation and does not load every trajectory file.

**Code Entry Points**:

- `openviking/server/routers/agent_evolution.py:get_experience_outcome_distribution` - HTTP route
- `openviking/service/agent_evolution_service.py:AgentEvolutionService.get_experience_outcome_distribution` - Core implementation

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| experience_uri | string | Yes | - | Experience file URI in the current user space |
| start_date | string | No | - | Earliest trajectory creation date, inclusive, as a UTC `YYYY-MM-DD` date |
| end_date | string | No | - | Latest trajectory creation date, inclusive, as a UTC `YYYY-MM-DD` date |

**HTTP API**

```
GET /api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}&start_date=2026-08-01&end_date=2026-08-10
```

```bash
curl -X GET "http://localhost:1933/api/v1/agent-evolution/experiences/outcomes?experience_uri=viking://user/default/memories/experiences/exchange.md&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "outcome_distribution": [
      {"outcome": "success", "count": 4},
      {"outcome": "failure", "count": 1},
      {"outcome": "partial", "count": 0},
      {"outcome": "unknown", "count": 0},
      {"outcome": "unfinished", "count": 0}
    ]
  }
}
```

The response always includes `success`, `failure`, `partial`, `unknown`, and `unfinished`. Trajectories created by older versions and not yet re-indexed do not carry outcome tags and are therefore excluded.

---

### Get Experience usage counts

Count automatic recall and hook injection events for the specified Experience. These usage counts include Experiences served without an explicit `read`; they are separate from the application trajectory counts above.

**Code Entry Points**:

- `openviking/server/routers/agent_evolution.py:get_experience_usage` - HTTP route
- `openviking/service/agent_evolution_service.py:AgentEvolutionService.get_experience_usage` - Core implementation

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| experience_uri | string | Yes | - | Experience file URI in the current user space |
| start_date | string | No | - | Earliest usage event date, inclusive, as a UTC `YYYY-MM-DD` date |
| end_date | string | No | - | Latest usage event date, inclusive, as a UTC `YYYY-MM-DD` date |

**HTTP API**

```
GET /api/v1/agent-evolution/experiences/usage?experience_uri={experience_uri}&start_date=2026-08-01&end_date=2026-08-10
```

```bash
curl -X GET "http://localhost:1933/api/v1/agent-evolution/experiences/usage?experience_uri=viking://user/default/memories/experiences/exchange.md&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "available": true,
    "recall_count": 7,
    "inject_count": 2
  }
}
```

When no Usage/Audit store is configured, `available` is `false` and both counts are zero. This means usage is not persisted on the server; it does not mean the Experience had zero uses.

## Related Documentation

- [Sessions](05-sessions.md) - Commit sessions and generate Agent Evolution memories
- [Memory](16-memory.md) - Read and recall memories
