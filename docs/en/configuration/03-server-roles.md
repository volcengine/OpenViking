# Server Roles and Lifecycle

`server.roles` accepts any nonempty combination of `api`, `queue_worker`, and
`scheduler`, with all three enabled by default. `--roles` overrides the configuration:

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

| Role | Runs |
| --- | --- |
| `api` | Business HTTP / MCP; Studio, OAuth, and Gateway when configured |
| `queue_worker` | Queue tasks and expiry cleanup |
| `scheduler` | Enabled Watch, Compile, Session idle, and rule-cleanup scans; expiry publishing |

`--workers` sets the process count, with the same roles in every worker.
Every node registers `/health`, `/ready`,
and the authenticated `/api/v1/system/status`, `/api/v1/system/wait`,
`/api/v1/system/consistency`; `/metrics` is enabled through its configuration.
Other routes and MCP require `api`; `--with-bot` also requires `api`.

- OAuth and embedded Gateway (`gateway.enabled: true`) require all roles in the same process to keep Account/User deletion complete.
- Skill Compile with the built-in VikingBot requires `api` and `queue_worker` in the same process. For separate roles, configure `compile_api.base_url` on both to reach a shared Compile Runtime.

Startup prepares storage and account capabilities, recovers tasks, then activates roles.
SIGINT/SIGTERM stops producers, drains consumers and writes, then closes dependencies;
failed draining retains dependencies. Shutdown scripts must wait for cleanup;
see the shutdown budgets below.

Configuration refresh, Task maintenance, and expiry registration run on each node as configured.

With `scheduler` and Redis expiry enabled, the parent manages an Expiry publisher.
`expiry.publisher_separate_process=false` runs it inside the service process.

Embedded Core usage follows `initialize()` → dependency wiring → `recover()` → `start_background()`.
`create_app(service=...)` accepts an inactive service; the caller owns its storage.
One service supports one host lifespan, entered and exited in the same task.

Multiple processes require shared stores; local storage uses an exclusive lock.
Schedulers coordinate per module, without a common leader for all scans.

## Shutdown Budgets

| Setting | Default | Range and behavior |
| --- | --- | --- |
| `queue_workers.drain_timeout_seconds` | 5 seconds | 0–86400 seconds; all queue consumers share one drain deadline; 0 cancels active execution immediately |
| `server.timeout_graceful_shutdown` | Unset | Integer 0–86400 seconds, passed directly to Uvicorn's single-process and multiprocess entrypoints; unset preserves framework behavior |

After the stop signal, consumers stop requesting new deliveries. Claimed work can finish and settle within the worker budget; after the deadline it is cancelled. Unfinished messages remain in `processing` for QueueFS's existing heartbeat and recovery mechanism. Draining provides a maintenance window; it does not replace execution ownership checks or business-level idempotency.

After cancellation, all threads share an additional internal cleanup allowance of 10 seconds. This is not a new configuration option. If a thread still has not exited, `stop_workers` returns an error and retains queues and dependencies. The caller can finish shutdown after the thread exits. Python cannot forcibly terminate a thread still running cleanup; the process supervisor controls the final termination deadline.

The HTTP budget controls active requests. Worker draining happens during application lifecycle shutdown and uses a separate timer. The deployment's Pod termination grace period must cover HTTP requests, workers, Bot child processes, and cleanup. Increasing one internal budget cannot extend the parent process or Kubernetes termination deadline.
