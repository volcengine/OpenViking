"""Shell execution tool."""

import shlex
from typing import TYPE_CHECKING, Any

from vikingbot.agent.tools.base import Tool

if TYPE_CHECKING:
    from vikingbot.agent.tools.base import ToolContext


class ExecTool(Tool):
    """Tool to execute shell commands."""

    def __init__(self, timeout: int = 60):
        self.timeout = timeout

    @property
    def name(self) -> str:
        return "exec"

    @property
    def description(self) -> str:
        return "Execute a shell command and return its output. Use with caution."

    @property
    def parameters(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "The shell command to execute"},
                "working_dir": {
                    "type": "string",
                    "description": (
                        "Optional working directory for the command, relative to the sandbox "
                        "root or an absolute path inside the sandbox"
                    ),
                },
            },
            "required": ["command"],
        }

    async def execute(
        self,
        tool_context: "ToolContext",
        command: str,
        working_dir: str | None = None,
        **kwargs: Any,
    ) -> str:
        # Always use sandbox manager (includes direct mode)
        try:
            sandbox = await tool_context.sandbox_manager.get_sandbox(tool_context.session_key)

            execute_kwargs: dict[str, Any] = {}
            if working_dir:
                if getattr(sandbox, "supports_working_dir", False):
                    execute_kwargs["working_dir"] = working_dir
                else:
                    command = f"cd {shlex.quote(working_dir)} && {command}"
            elif command.strip() == "pwd":
                return sandbox.sandbox_cwd

            return await sandbox.execute(command, timeout=self.timeout, **execute_kwargs)
        except Exception as e:
            return f"Error executing: {str(e)}"
