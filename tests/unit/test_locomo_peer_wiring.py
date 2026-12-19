import csv
import importlib.util
import json
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load_module(module_name: str, relative_path: str):
    repo_root = Path(__file__).resolve().parents[2]
    module_path = repo_root / relative_path
    module_dir = str(module_path.parent)
    if module_dir not in sys.path:
        sys.path.insert(0, module_dir)
    spec = importlib.util.spec_from_file_location(module_name, module_path)
    module = importlib.util.module_from_spec(spec)
    assert spec is not None and spec.loader is not None
    spec.loader.exec_module(module)
    return module


IMPORT_TO_OV = _load_module(
    "test_import_to_ov_module", "benchmark/locomo/vikingbot/import_to_ov.py"
)
RUN_EVAL = _load_module("test_run_eval_module", "benchmark/locomo/vikingbot/run_eval.py")


def _sample_payload():
    return {
        "sample_id": "conv-26",
        "conversation": {
            "speaker_a": "Alice",
            "speaker_b": "Bob",
            "session_1": [
                {"speaker": "Alice", "text": "Hi Bob"},
                {"speaker": "Bob", "text": "Hello Alice"},
            ],
            "session_1_date_time": "1:56 pm on 8 May, 2023",
        },
        "qa": [
            {
                "question": "Who said hello?",
                "answer": "Bob",
                "category": "1",
                "evidence": ["D1:2"],
            }
        ],
    }


def test_build_memory_policy_writes_peer_only_user_memories():
    expected = {
        "self": {"enabled": False},
        "peer": {"enabled": True},
        "working_memory": {"enabled": False},
        "memory_types": ["entities", "events", "preferences", "profile"],
    }
    assert IMPORT_TO_OV.build_memory_policy(False) == expected
    assert IMPORT_TO_OV.build_memory_policy(True) == expected


def test_build_session_messages_non_group_uses_sample_peer_and_prefixes_speaker():
    sessions = IMPORT_TO_OV.build_session_messages(_sample_payload(), group_chat=False)

    assert len(sessions) == 1
    messages = sessions[0]["messages"]
    assert [msg["peer_id"] for msg in messages] == ["conv-26", "conv-26"]
    assert messages[0]["text"] == "Alice: Hi Bob"
    assert messages[1]["text"] == "Bob: Hello Alice"


@pytest.mark.asyncio
async def test_viking_ingest_uses_message_peer_id(monkeypatch):
    calls = []

    class FakeClient:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        async def initialize(self):
            return None

        async def create_session(self, session_id=None, options=None):
            calls.append(("create_session", options))
            return {"session_id": "sess-1"}

        async def get_session(self, session_id, *, auto_create=False):
            calls.append(("get_session", session_id))
            return {"commit_count": 0}

        async def add_message(
            self, session_id, role, content=None, parts=None, options=None, peer_id=None
        ):
            if peer_id is not None and options and "peer_id" in options:
                raise ValueError("options cannot override 'peer_id'")
            option_values = options or {}
            calls.append(
                (
                    "add_message",
                    {
                        "session_id": session_id,
                        "role": role,
                        "parts": parts,
                        "created_at": option_values.get("created_at"),
                        "peer_id": peer_id if peer_id is not None else option_values.get("peer_id"),
                    },
                )
            )

        async def commit_session(
            self,
            session_id,
            telemetry=False,
            *,
            keep_recent_count=0,
            retention_mode=None,
            keep_recent_turn_count=None,
            retained_message_token_budget=None,
            min_raw_tail_steps=None,
            event_tags=None,
        ):
            calls.append(("commit_session", telemetry))
            return {"status": "accepted", "task_id": None, "trace_id": "trace-1"}

        async def close(self):
            return None

    monkeypatch.setattr(IMPORT_TO_OV.ov, "AsyncHTTPClient", lambda **kwargs: FakeClient(**kwargs))

    result = await IMPORT_TO_OV.viking_ingest(
        messages=[{"role": "user", "text": "Alice: Hi Bob", "peer_id": "conv-26"}],
        openviking_url="http://localhost:1933",
        session_time=None,
        user_id="",
        account="",
        api_key="user-key",
        group_chat=False,
    )

    assert result["trace_id"] == "trace-1"
    add_calls = [entry for entry in calls if entry[0] == "add_message"]
    assert len(add_calls) == 1
    assert add_calls[0][1]["peer_id"] == "conv-26"


@pytest.mark.asyncio
async def test_process_single_session_marks_ingest_record_with_canonical_sample_id(
    monkeypatch, tmp_path
):
    ingest_record = {}
    success_csv = tmp_path / "import_success.csv"
    record_path = tmp_path / ".ingest_record.json"

    async def fake_viking_ingest(*_args, **_kwargs):
        return {
            "token_usage": {
                "embedding": 1,
                "llm_input": 2,
                "cache": 0,
                "reasoning": 0,
                "llm_output": 3,
                "total": 6,
            },
            "task_id": "task-1",
            "trace_id": "trace-1",
        }

    monkeypatch.setattr(IMPORT_TO_OV, "viking_ingest", fake_viking_ingest)
    original_save_ingest_record = IMPORT_TO_OV.save_ingest_record
    monkeypatch.setattr(
        IMPORT_TO_OV,
        "save_ingest_record",
        lambda record: original_save_ingest_record(record, str(record_path)),
    )

    result = await IMPORT_TO_OV.process_single_session(
        messages=[{"role": "user", "text": "Alice: Hi Bob", "peer_id": "conv-26"}],
        sample_id="conv-26",
        display_id="sample_0",
        session_key="session_1",
        meta={"sample_id": "conv-26", "session_key": "session_1"},
        run_time="2026-06-30T00:00:00",
        ingest_record=ingest_record,
        args=SimpleNamespace(
            api_key="user-key",
            auth_mode="api_key",
            user="",
            account="",
            openviking_url="http://localhost:1933",
            group_chat=False,
            success_csv=str(success_csv),
            error_log=str(tmp_path / "import_errors.log"),
            _show_progress=True,
        ),
    )

    assert result["status"] == "success"
    assert result["sample_id"] == "conv-26"
    assert result["display_id"] == "sample_0"
    assert "viking:conv-26:session_1" in ingest_record
    assert "viking:sample_0:session_1" not in ingest_record
    assert IMPORT_TO_OV.is_already_ingested("conv-26", "session_1", ingest_record)
    assert not IMPORT_TO_OV.is_already_ingested("sample_0", "session_1", ingest_record)

    persisted = json.loads(record_path.read_text(encoding="utf-8"))
    assert "viking:conv-26:session_1" in persisted
    assert "viking:sample_0:session_1" not in persisted


def test_load_locomo_qa_keeps_internal_and_original_sample_ids(tmp_path):
    input_path = tmp_path / "locomo.json"
    input_path.write_text(json.dumps([_sample_payload()]), encoding="utf-8")

    qa_list = RUN_EVAL.load_locomo_qa(str(input_path))

    assert len(qa_list) == 1
    assert qa_list[0]["sample_id"] == "sample_0"
    assert qa_list[0]["original_sample_id"] == "conv-26"
    assert qa_list[0]["speakers"] == ["Alice", "Bob"]


def test_run_vikingbot_chat_non_group_builds_sender_without_memory_peers(monkeypatch):
    calls = []

    def fake_run(self, args, log_file):
        calls.append(args)
        return json.dumps(
            {
                "text": "ok",
                "token_usage": {"total_tokens": 3},
                "time_cost": 0.1,
                "iteration": 1,
                "tools_used_names": [],
            }
        )

    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", fake_run)
    params = {
        "question": "Who said hello?",
        "question_time": "2023-05-08",
        "sender_peer_id": "conv-26",
        "question_id": "sample_0_qa0",
        "config": "/tmp/ov.conf",
    }
    response, usage, elapsed, iteration, tools, _ = RUN_EVAL.run_vikingbot_chat(**params)
    assert (response, usage, elapsed, iteration, tools) == ("ok", {"total_tokens": 3}, 0.1, 1, [])
    (cmd,) = calls
    assert cmd[0] == "chat"
    assert "--memory-peer" not in cmd
    assert cmd[cmd.index("--sender") + 1] == "conv-26"
    assert cmd[cmd.index("--config") + 1] == "/tmp/ov.conf"
    assert cmd[cmd.index("-m") + 1] == (
        "Current date: 2023-05-08. Answer the question directly: Who said hello?"
    )
    session = cmd[cmd.index("--session") + 1]
    assert session.startswith("sample_0_qa0-")
    RUN_EVAL.run_vikingbot_chat(**params)
    assert len(calls) == 2
    assert calls[1][calls[1].index("--session") + 1] != session


@pytest.fixture
def fake_vikingbot(monkeypatch, tmp_path):
    # Only the spawned worker needs to import the fake CLI.
    monkeypatch.setattr(RUN_EVAL, "check_chat_runtime", lambda: None)
    package = tmp_path / "vikingbot"
    cli = package / "cli"
    cli.mkdir(parents=True)
    (package / "__init__.py").touch()
    (cli / "__init__.py").touch()
    (cli / "commands.py").write_text(
        """
import json
import os
import time
from pathlib import Path

def app(args, prog_name, standalone_mode):
    session_dir = Path(os.environ["VIKINGBOT_EVAL_SESSION_DIR"])
    assert not list(session_dir.iterdir())
    (session_dir / "history.jsonl").write_text("temporary")
    if args == ["crash"]:
        os._exit(1)
    if args == ["block"]:
        time.sleep(30)
    if args == ["fail"]:
        raise ValueError("bad input")
    if args[0] == "chat":
        Path(os.environ["VIKINGBOT_LOG_FILE"]).write_text(json.dumps(args))
    print(json.dumps({"text": str(os.getpid()), "args": args, "dir": str(session_dir)}))
""",
        encoding="utf-8",
    )
    monkeypatch.syspath_prepend(str(tmp_path))


@pytest.mark.parametrize(
    "options, sender, peers", [([], "conv-26", []), (["--group-chat"], "Alice", ["Bob"])]
)
def test_eval_reuses_process_but_isolates_sessions_and_logs(
    fake_vikingbot, monkeypatch, tmp_path, options, sender, peers
):
    sample = _sample_payload()
    sample["qa"].append({"question": "Who replied?", "category": "1"})
    input_path = tmp_path / "locomo.json"
    input_path.write_text(json.dumps([sample]), encoding="utf-8")
    output_path = tmp_path / "result.csv"
    monkeypatch.setenv("LOCOMO_VIKINGBOT_LOG_DIR", str(tmp_path))
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "run_eval.py",
            str(input_path),
            "--output",
            str(output_path),
            "--threads",
            "1",
            "--no-progress",
            *options,
        ],
    )

    RUN_EVAL.main()

    with output_path.open() as f:
        first, second = csv.DictReader(f)
    assert first["response"].isdigit() and first["response"] == second["response"]
    for idx, row in enumerate((first, second)):
        log = tmp_path / f"vikingbot.sample_0_qa{idx}.log"
        assert row["bot_log_file"] == str(log)
        args = json.loads(log.read_text())
        assert args[args.index("--session") + 1].startswith(f"sample_0_qa{idx}-")
        assert args[args.index("--sender") + 1] == sender
        assert [args[i + 1] for i, arg in enumerate(args) if arg == "--memory-peer"] == peers
        assert args[args.index("-m") + 1].endswith(sample["qa"][idx]["question"])


@pytest.mark.parametrize(
    "failure, error", [("block", TimeoutError), ("crash", RuntimeError), ("fail", RuntimeError)]
)
def test_chat_worker_recovers_after_failure(fake_vikingbot, failure, error, tmp_path, monkeypatch):
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    worker = RUN_EVAL.ChatWorker()
    try:
        first = json.loads(worker.run(["start"], ""))
        assert not Path(first["dir"]).exists()
        with pytest.raises(error):
            worker.run([failure], "", timeout=0.1 if failure == "block" else 10)
        assert not list(tmp_path.glob("locomo-*"))
        recovered = json.loads(worker.run(["next"], ""))
        assert first["text"] != recovered["text"]
        assert recovered["args"] == ["next"]
    finally:
        worker.close()


@pytest.fixture
def eval_args(tmp_path, monkeypatch):
    source = tmp_path / "questions.json"
    source.write_text(json.dumps([_sample_payload(), dict(_sample_payload(), sample_id="conv-27")]))
    output = tmp_path / "out.csv"
    monkeypatch.setattr(
        sys,
        "argv",
        ["run_eval.py", str(source), "--output", str(output), "--threads", "1", "--no-progress"],
    )
    return output


def test_eval_checks_dependencies_before_replacing_results(eval_args, monkeypatch):
    eval_args.write_text("old results")
    monkeypatch.setitem(sys.modules, "vikingbot.cli.commands", None)
    with pytest.raises(SystemExit, match="Cannot import VikingBot"):
        RUN_EVAL.main()
    assert eval_args.read_text() == "old results"


def test_eval_rejects_incompatible_bot_before_replacing_results(eval_args, monkeypatch):
    eval_args.write_text("old results")
    legacy = SimpleNamespace(app=lambda: None, __file__="/old/vikingbot/cli/commands.py")
    monkeypatch.setitem(sys.modules, "vikingbot.cli.commands", legacy)
    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", lambda *args: pytest.fail("unexpected call"))
    with pytest.raises(SystemExit, match="old/vikingbot"):
        RUN_EVAL.main()
    assert eval_args.read_text() == "old results"


async def _assert_grading_blocked(eval_args, monkeypatch):
    judge = _load_module("test_locomo_partial_judge", "benchmark/locomo/vikingbot/judge.py")
    with monkeypatch.context() as patch:
        patch.setattr(sys, "argv", ["judge.py", "--input", str(eval_args), "--token", "dummy"])
        patch.setattr(judge, "AsyncOpenAI", lambda **kwargs: pytest.fail("unexpected grading"))
        with pytest.raises(SystemExit) as exc:
            await judge.main()
        assert exc.value.code == 2
        stats = _load_module(
            "test_locomo_partial_stats", "benchmark/locomo/vikingbot/stat_judge_result.py"
        )
        patch.setattr(sys, "argv", ["stat_judge_result.py", "--input", str(eval_args)])
        with pytest.raises(SystemExit) as exc:
            stats.main()
        assert exc.value.code == 2


@pytest.mark.asyncio
async def test_eval_skips_only_successes_and_retries_same_text_in_other_sample(
    eval_args, monkeypatch
):
    calls = []

    def fake_run(self, args, log_file):
        sender = args[args.index("--sender") + 1]
        calls.append(sender)
        if len(calls) == 1:
            raise RuntimeError("worker disconnected")
        return json.dumps({"text": sender})

    monkeypatch.setattr(RUN_EVAL, "check_chat_runtime", lambda: None)
    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", fake_run)
    with pytest.raises(SystemExit, match="1/2 questions failed"):
        RUN_EVAL.main()
    with eval_args.open() as f:
        failed, valid = csv.DictReader(f)
    assert failed["sample_id"] == "sample_0" and failed["response"] == failed["result"] == ""
    assert valid["response"] == "conv-27"
    await _assert_grading_blocked(eval_args, monkeypatch)
    sys.argv.append("--skip-done")
    RUN_EVAL.main()
    RUN_EVAL.main()
    assert calls == ["conv-26", "conv-27", "conv-26"]
    with eval_args.open() as f:
        assert [row["response"] for row in csv.DictReader(f)] == ["conv-26", "conv-27"]


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "invalid",
        "null",
        "{}",
        '{"text":"  "}',
        json.dumps({"text": "I've completed processing but have no response to give."}),
        '{"text":"Error calling LLM in VLM Adapter: timeout"}',
    ],
)
def test_invalid_cli_output_is_not_an_answer(raw, monkeypatch):
    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", lambda *args: raw)
    with pytest.raises(ValueError):
        RUN_EVAL.run_vikingbot_chat("Who said hello?")


@pytest.mark.asyncio
async def test_judge_rejects_legacy_errors_until_retried(eval_args, monkeypatch):
    eval_args.write_text(
        "sample_id,question_index,question,response,result,reasoning\n"
        "sample_0,0,Who said hello?,[CMD ERROR] disconnected,WRONG,old\n"
        "sample_1,0,Who said hello?,Bob,CORRECT,keep\n"
    )
    await _assert_grading_blocked(eval_args, monkeypatch)

    monkeypatch.setattr(RUN_EVAL, "check_chat_runtime", lambda: None)
    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", lambda *args: '{"text":"Bob"}')
    sys.argv.append("--skip-done")
    RUN_EVAL.main()
    with eval_args.open() as f:
        retried, valid = csv.DictReader(f)
    assert retried["response"] == "Bob" and retried["result"] == retried["reasoning"] == ""
    assert valid["result"] == "CORRECT" and valid["reasoning"] == "keep"

    stats = _load_module("test_locomo_stats", "benchmark/locomo/vikingbot/stat_judge_result.py")
    monkeypatch.setattr(sys, "argv", ["stat_judge_result.py", "--input", str(eval_args)])
    stats.main()


@pytest.mark.parametrize("option", ["--threads", "--count"])
def test_eval_rejects_empty_run_before_replacing_results(eval_args, option):
    eval_args.write_text("old results")
    sys.argv.extend([option, "0"])
    with pytest.raises(SystemExit) as exc:
        RUN_EVAL.main()
    assert exc.value.code == 2
    assert eval_args.read_text() == "old results"


def test_update_mode_replaces_only_matching_sample(eval_args, monkeypatch):
    eval_args.write_text(
        "sample_id,question_index,question,response\n"
        "sample_0,0,Who said hello?,original\n"
        "sample_1,0,Old wording?,previous\n"
    )
    monkeypatch.setattr(RUN_EVAL, "check_chat_runtime", lambda: None)
    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", lambda *args: '{"text":"Bob"}')
    sys.argv.extend(["--sample", "1", "--update-mode"])
    RUN_EVAL.main()
    with eval_args.open() as f:
        original, updated = csv.DictReader(f)
    assert original["response"] == "original"
    assert updated["question"] == "Who said hello?" and updated["response"] == "Bob"


@pytest.mark.parametrize("indices", [("16", "89"), ("", "")])
def test_csv_resume_distinguishes_duplicate_questions(eval_args, monkeypatch, indices):
    source = eval_args.with_name("input.csv")
    source.write_text(
        "sample_id,question_index,question,answer\n"
        f"sample_7,{indices[0]},What are the names?,A and B\n"
        f"sample_7,{indices[1]},What are the names?,A and B\n"
    )
    sys.argv[1] = str(source)
    calls = []

    def run(*args):
        calls.append(args)
        if len(calls) == 1:
            raise TimeoutError
        return json.dumps({"text": str(len(calls))})

    monkeypatch.setattr(RUN_EVAL, "check_chat_runtime", lambda: None)
    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", run)
    with pytest.raises(SystemExit, match="1/2 questions failed"):
        RUN_EVAL.main()
    sys.argv.append("--skip-done")
    RUN_EVAL.main()
    RUN_EVAL.main()
    assert len(calls) == 3
    with eval_args.open() as f:
        first, second = csv.DictReader(f)
    assert (first["question_index"], second["question_index"]) == (
        indices if indices[0] else ("0", "1")
    )
    assert [first["response"], second["response"]] == ["3", "2"]


def test_retry_wrong_matches_sample_and_index_not_just_text(eval_args, monkeypatch):
    sample = _sample_payload()
    sample["qa"] *= 2
    Path(sys.argv[1]).write_text(json.dumps([sample]))
    prior = eval_args.with_name("graded.csv")
    prior.write_text(
        "sample_id,question_index,question,result\n"
        "sample_0,0,Who said hello?,CORRECT\n"
        "sample_0,1,Who said hello?,WRONG\n"
    )
    sys.argv.extend(["--retry-wrong", str(prior)])
    monkeypatch.setattr(RUN_EVAL, "check_chat_runtime", lambda: None)
    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", lambda *args: '{"text":"Bob"}')
    RUN_EVAL.main()
    with eval_args.open() as f:
        assert [row["question_index"] for row in csv.DictReader(f)] == ["1"]


@pytest.mark.asyncio
async def test_interrupted_run_includes_unstarted_questions(eval_args, monkeypatch):
    monkeypatch.setattr(RUN_EVAL, "check_chat_runtime", lambda: None)
    sample = _sample_payload()
    sample["qa"] *= 3
    Path(sys.argv[1]).write_text(json.dumps([sample]))
    calls = []

    def run(*args):
        calls.append(args)
        if len(calls) == 2:
            raise KeyboardInterrupt
        return '{"text":"Bob"}'

    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", run)
    with pytest.raises(KeyboardInterrupt):
        RUN_EVAL.main()
    with eval_args.open() as f:
        assert [row["response"] for row in csv.DictReader(f)] == ["Bob", "", ""]
    await _assert_grading_blocked(eval_args, monkeypatch)
    sys.argv.append("--skip-done")
    RUN_EVAL.main()
    assert len(calls) == 4
    with eval_args.open() as f:
        assert [row["response"] for row in csv.DictReader(f)] == ["Bob"] * 3


def test_legacy_result_matches_only_one_occurrence_of_duplicate_question(eval_args, monkeypatch):
    sample = _sample_payload()
    sample["qa"] *= 2
    Path(sys.argv[1]).write_text(json.dumps([sample]))
    eval_args.write_text(
        "sample_id,question,response,result\nsample_0,Who said hello?,original,CORRECT\n"
    )
    monkeypatch.setattr(RUN_EVAL, "check_chat_runtime", lambda: None)
    monkeypatch.setattr(RUN_EVAL.ChatWorker, "run", lambda *args: '{"text":"Bob"}')
    sys.argv.append("--skip-done")
    RUN_EVAL.main()
    with eval_args.open() as f:
        assert [(r["question_index"], r["response"]) for r in csv.DictReader(f)] == [
            ("0", "original"),
            ("1", "Bob"),
        ]
