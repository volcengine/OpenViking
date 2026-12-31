"""Reuse VikingBot imports, but run a fresh single-turn CLI for each question."""

import contextlib
import io
import multiprocessing
import os
import sys
import tempfile
from importlib import import_module
from multiprocessing.connection import Connection

_SESSION_DIR_ENV = "VIKINGBOT_EVAL_SESSION_DIR"


def check_chat_runtime() -> None:
    # The CLI on PATH may belong to a different Python environment.
    try:
        commands = import_module("vikingbot.cli.commands")
        if (
            not callable(getattr(commands, "app", None))
            or getattr(commands, "EVAL_SESSION_DIR_ENV", None) != _SESSION_DIR_ENV
        ):
            raise ImportError(f"{commands.__file__} does not support isolated evaluation sessions")
    except ImportError as exc:
        raise SystemExit(
            f"Cannot import VikingBot in {sys.executable}: {exc}. "
            'Run python -m pip install -e ".[bot]" from the repository root in this environment.'
        ) from exc


def is_valid_answer(text: str | None) -> bool:
    # Earlier runs stored CLI failures in the same column as real answers.
    if not isinstance(text, str):
        return False
    text = text.strip()
    if not text or text == "I've completed processing but have no response to give.":
        return False
    return not text.startswith(
        (
            "[CMD ERROR]",
            "[PARSE ERROR]",
            "[TIMEOUT]",
            "[API ERROR]",
            "Sorry, I encountered an error:",
            "Error calling LLM in VLM Adapter",
        )
    )


def _serve(pipe: Connection) -> None:
    # chat configures process-wide logging. Keep one stderr stream for its handlers.
    errors = io.StringIO()
    default_log = os.environ.get("VIKINGBOT_LOG_FILE")
    with pipe, contextlib.redirect_stderr(errors):
        while True:
            try:
                args, log_file, session_dir = pipe.recv()
            except EOFError:
                return
            os.environ[_SESSION_DIR_ENV] = session_dir
            if log_file or default_log:
                os.environ["VIKINGBOT_LOG_FILE"] = log_file or default_log
            else:
                os.environ.pop("VIKINGBOT_LOG_FILE", None)

            errors.seek(0)
            errors.truncate()
            output = io.StringIO()
            try:
                from vikingbot.cli.commands import app

                # Each invocation constructs its own AgentLoop, message bus and session.
                with contextlib.redirect_stdout(output):
                    app(args=args, prog_name="vikingbot", standalone_mode=False)
            except (Exception, SystemExit) as exc:
                pipe.send(("", f"{type(exc).__name__}: {exc}\n{errors.getvalue()}".strip()))
                return
            pipe.send((output.getvalue(), None))


class ChatWorker:
    """One child per evaluation thread, with a hard deadline for each CLI invocation."""

    def __init__(self):
        self._process = None
        self._pipe = None

    def _start(self) -> None:
        # Forking the threaded evaluator can inherit locked loggers and open pipes.
        ctx = multiprocessing.get_context("spawn")
        parent, child = ctx.Pipe()
        process = ctx.Process(target=_serve, args=(child,))
        with child:
            process.start()
        self._process = process
        self._pipe = parent

    def run(self, args: list[str], log_file: str, timeout: float = 600) -> str:
        # The parent also cleans up when a question times out or the child crashes.
        with tempfile.TemporaryDirectory(prefix="locomo-") as session_dir:
            try:
                if self._process is None or not self._process.is_alive():
                    self.close()
                    self._start()
                self._pipe.send((args, log_file, session_dir))
                if not self._pipe.poll(timeout):
                    raise TimeoutError(f"VikingBot timed out after {timeout}s")
                output, error = self._pipe.recv()
            except TimeoutError:
                self.close(kill=True)
                raise
            except (EOFError, OSError) as exc:
                self.close(kill=True)
                raise RuntimeError("VikingBot worker disconnected") from exc
            if error:
                self.close()
                raise RuntimeError(error)
            return output

    def close(self, *, kill: bool = False) -> None:
        if self._process is None:
            return
        self._pipe.close()
        if not kill:
            self._process.join(timeout=5)
        if self._process.is_alive():
            self._process.kill()
            self._process.join()
        self._process.close()
        self._process = self._pipe = None
