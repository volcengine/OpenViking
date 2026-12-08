# Console appearance, runtime configuration and worker sessions

The console sidebar offers system, black and white themes, defaulting to system. The choice is
stored in this browser and shared across tabs; it does not change an instance's
configuration. System mode follows the operating system's color preference.

In **Instance settings → Runtime configuration**, choose the primary runtime,
fallback runtime and automatic return interval. These controls show the saved
configuration; the existing runtime status card shows the running values.
Saving uses a revision check and the deployment manifest's validated atomic
writer. If setup or another tab changed the manifest, refresh before saving.
No runtime is installed, launched or restarted by this form. Restart the
instance separately to apply the saved runtime. Existing per-runtime model
choices remain in effect. Runtime installation and model setup are separate
from this form.

`GET /api/instances/:id/runtime-settings` returns the configured values and a
revision. `POST` accepts only `revision`, `runtime`, `fallbackRuntime` and
`fallbackReturnAfterMs` (integer, 0–86400000; zero disables automatic return).
It returns `saved`, `restartRequired` and the exact new `revision`. The console's
existing access rules apply: without an API key the loopback console is read-only.
Configuration writes require the console's Bearer API key, just like setup and
instance lifecycle actions.

**Worker sessions** lists live tasks and the most recent 60 ended tasks. Open a
task or use `#/workers/t123` directly, and click Refresh for new messages. Task
details also link to this page. Native records show inputs, worker replies and
summarized tool calls, limited to 200 entries / 200000 characters from the final
2 MiB of the current session file. Individual messages are clipped; tool output
and reasoning are omitted. This is a recent transcript, not a complete archive
or a stream of every token. The task input/report record is available separately
and survives native session cleanup. DSH native persistence is not yet supported
by the console reader; the page labels this explicitly and offers the task
record instead. Switching runtimes may leave older native sessions outside this
view.
