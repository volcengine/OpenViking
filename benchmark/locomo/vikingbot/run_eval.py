import argparse
import contextlib
import csv
import json
import os
import queue
import re
import sys
import threading
import time
import uuid
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path

from chat_worker import ChatWorker, check_chat_runtime, is_valid_answer
from progress_utils import (
    ThreadSafeProgressTracker,
    make_three_state_progress,
    should_show_progress,
)


def get_evidence_text(evidence_list: list, sample: dict) -> list[str]:
    """根据 evidence 列表获取原始对话文本

    evidence 格式: ['D1:3', 'D2:5'] -> session_1 第3条, session_2 第5条
    """
    if not evidence_list:
        return []

    conv = sample.get("conversation", {})
    results = []

    for ev in evidence_list:
        # 解析 D1:3 -> session_1, index 2
        try:
            parts = ev.split(":")
            session_num = int(parts[0][1:])  # D1 -> 1
            msg_index = int(parts[1]) - 1  # 3 -> index 2

            session_key = f"session_{session_num}"
            session_messages = conv.get(session_key, [])

            if msg_index < len(session_messages):
                msg = session_messages[msg_index]
                text = msg.get("text", "")
                speaker = msg.get("speaker", "")
                results.append(f"{speaker}: {text}")
            else:
                results.append(f"[{ev}: out of range]")
        except (ValueError, IndexError):
            results.append(f"[{ev}: invalid format]")

    return results


def parse_locomo_datetime(date_str: str) -> datetime | None:
    """解析 LoCoMo 时间格式，如 '1:56 pm on 8 May, 2023'"""
    try:
        # 移除时间部分，只保留日期 "8 May, 2023"
        if " on " in date_str:
            date_part = date_str.split(" on ")[-1]
            return datetime.strptime(date_part.strip(), "%d %B, %Y")
    except ValueError:
        pass
    return None


def get_sample_question_time(sample: dict) -> str | None:
    """从 sample 的 conversation 中提取最后一个有内容 session 的时间，返回 ISO 格式日期"""
    conversation = sample.get("conversation", {})

    # 找所有 session_N 字段（非 date_time）
    session_keys = [
        k for k in conversation.keys() if k.startswith("session_") and "date_time" not in k
    ]
    if not session_keys:
        return None

    # 按 session 编号排序，找到最后一个有内容的
    def get_session_num(key):
        try:
            return int(key.replace("session_", ""))
        except ValueError:
            return 0

    session_keys.sort(key=get_session_num, reverse=True)

    for session_key in session_keys:
        if conversation.get(session_key):  # 有内容
            # 找到对应的 date_time
            session_num = get_session_num(session_key)
            dt_key = f"session_{session_num}_date_time"
            date_str = conversation.get(dt_key)
            if date_str:
                dt = parse_locomo_datetime(date_str)
                if dt:
                    return dt.strftime("%Y-%m-%d")

    return None


def load_csv_qa(
    input_path: str, count: int | None = None, default_time: str | None = None
) -> list[dict]:
    """从CSV文件加载QA数据，取sample_id和question字段"""
    qa_list = []
    with open(input_path, "r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        for position, row in enumerate(reader):
            # Keep the source row identity even when two questions have identical text.
            index = (row.get("question_index") or "").strip() or str(position)
            qa_list.append(
                {
                    "sample_id": row.get("sample_id", ""),
                    "question_index": index,
                    "question_id": f"csv_row_{position}",
                    "question": row.get("question", ""),
                    "answer": row.get("answer", ""),
                    "category": "",
                    "evidence": [],
                    "question_time": default_time,
                }
            )

    if count is not None:
        qa_list = qa_list[:count]
    return qa_list


def load_locomo_qa(
    input_path: str,
    sample_index: int | None = None,
    count: int | None = None,
    default_time: str | None = None,
    question_index: int | None = None,
    invalid_questions: set | None = None,
) -> list[dict]:
    """加载LoCoMo数据集的QA部分，支持JSON和CSV格式

    Args:
        invalid_questions: 无效题目问题内容集合，用于标记无效题目
    """
    if input_path.lower().endswith(".csv"):
        return load_csv_qa(input_path, count, default_time)

    # 原有JSON格式处理逻辑
    with open(input_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    qa_list = []
    # 支持数字索引或 sample_id (如 "conv-26")
    if sample_index is not None:
        # 尝试解析为数字索引
        try:
            idx = int(sample_index)
            if idx < 0 or idx >= len(data):
                raise ValueError(f"sample index {idx} out of range (0-{len(data) - 1})")
            samples = [data[idx]]
        except ValueError:
            # 尝试匹配 sample_id
            matched = [s for s in data if s.get("sample_id") == sample_index]
            if not matched:
                raise ValueError(f"sample_id '{sample_index}' not found")
            samples = matched
    else:
        samples = data

    for sample in samples:
        original_sample_id = sample.get("sample_id", "")
        # Find the sample's index in the full dataset
        if sample_index is not None:
            try:
                data_idx = int(sample_index)
            except ValueError:
                data_idx = next(
                    i for i, s in enumerate(data) if s.get("sample_id") == original_sample_id
                )
        else:
            data_idx = next(
                i for i, s in enumerate(data) if s.get("sample_id") == original_sample_id
            )
        benchmark_sample_id = f"sample_{data_idx}"
        question_time = get_sample_question_time(sample)
        qa_items = sample.get("qa", [])

        # 获取对话中的所有说话者
        conv = sample.get("conversation", {})
        speakers = []
        if conv.get("speaker_a"):
            speakers.append(conv["speaker_a"])
        if conv.get("speaker_b"):
            speakers.append(conv["speaker_b"])

        # 如果指定了 question_index，只返回那一个问题
        if question_index is not None:
            if question_index < 0 or question_index >= len(qa_items):
                raise ValueError(
                    f"question index {question_index} out of range (0-{len(qa_items) - 1})"
                )
            qa = qa_items[question_index]
            evidence_list = qa.get("evidence", [])
            question_id = f"{benchmark_sample_id}_qa{question_index}"
            qa_list.append(
                {
                    "sample_id": benchmark_sample_id,
                    "question_id": question_id,
                    "question_index": question_index,
                    "question": qa["question"],
                    "answer": qa.get("answer", qa.get("adversarial_answer", "")),
                    "category": qa.get("category", ""),
                    "evidence": evidence_list,
                    "evidence_text": get_evidence_text(evidence_list, sample),
                    "question_time": question_time,
                    "speakers": speakers,
                    "original_sample_id": original_sample_id,
                    "is_invalid": qa["question"] in invalid_questions
                    if invalid_questions
                    else False,
                }
            )
        else:
            for q_idx, qa in enumerate(qa_items):
                evidence_list = qa.get("evidence", [])
                question_id = f"{benchmark_sample_id}_qa{q_idx}"
                qa_list.append(
                    {
                        "sample_id": benchmark_sample_id,
                        "question_id": question_id,
                        "question_index": q_idx,
                        "question": qa["question"],
                        "answer": qa.get("answer", qa.get("adversarial_answer", "")),
                        "category": qa.get("category", ""),
                        "evidence": evidence_list,
                        "evidence_text": get_evidence_text(evidence_list, sample),
                        "question_time": question_time,
                        "speakers": speakers,
                        "original_sample_id": original_sample_id,
                        "is_invalid": qa["question"] in invalid_questions
                        if invalid_questions
                        else False,
                    }
                )

    if count is not None:
        qa_list = qa_list[:count]
    return qa_list


def run_vikingbot_chat(
    question: str,
    question_time: str | None = None,
    sender_peer_id: str | None = None,
    question_id: str | None = None,
    config: str | None = None,
    memory_peer_ids: list[str] | None = None,
    *,
    worker: ChatWorker | None = None,
) -> tuple[str, dict, float, int, list, str]:
    """执行vikingbot chat命令，返回回答、token使用情况、耗时（秒）、迭代次数、使用的工具列表"""
    # LoCoMo disables general-purpose tools and OpenViking writes and exports.
    cmd = ["chat"]
    for tool_name in (
        "web_search",
        "web_fetch",
        "exec",
        "read_file",
        "write_file",
        "edit_file",
        "list_dir",
        "spawn",
        "message",
        "generate_image",
        "openviking_export",
        "openviking_memory_commit",
        "openviking_add_resource",
    ):
        cmd.extend(["--disable-tool", tool_name])

    # 如果有 question_time，注入到 prompt 中
    if question_time:
        input = f"Current date: {question_time}. Answer the question directly: {question}"
    else:
        input = f"Answer the question directly: {question}"

    if config:
        cmd.extend(["--config", config])
    # 同一题重跑也使用空白会话，题号和记忆检索身份保持不变。
    session_id = f"{question_id or 'locomo'}-{uuid.uuid4().hex}"
    bot_log_file = build_bot_log_file(question_id or session_id)
    cmd.extend(["-m", input, "-e", "--session", session_id])
    if sender_peer_id:
        cmd.extend(["--sender", sender_peer_id])
    # 添加 --memory-peer 参数，指定当前 User 下需要一并检索的额外 peer 记忆
    if memory_peer_ids:
        for peer_id in memory_peer_ids:
            cmd.extend(["--memory-peer", peer_id])
    start_time = time.monotonic()
    runner = contextlib.nullcontext(worker) if worker else contextlib.closing(ChatWorker())
    with runner as bot:
        output = bot.run(cmd, bot_log_file)
    payload = json.loads(output)
    if not isinstance(payload, dict) or not is_valid_answer(payload.get("text")):
        raise ValueError(f"VikingBot returned no valid answer (log: {bot_log_file or 'default'})")
    return (
        payload["text"],
        payload.get("token_usage", {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}),
        payload.get("time_cost", time.monotonic() - start_time),
        payload.get("iteration", 0),
        payload.get("tools_used_names", []),
        bot_log_file,
    )


def sanitize_log_name(value: str | None) -> str:
    text = value or f"qa_{int(time.time() * 1000)}"
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", text).strip("._") or "qa"


def build_bot_log_file(question_id: str | None) -> str:
    log_dir = os.environ.get("LOCOMO_VIKINGBOT_LOG_DIR")
    if not log_dir:
        return ""

    path = Path(log_dir).expanduser()
    path.mkdir(parents=True, exist_ok=True)
    return str(path / f"vikingbot.{sanitize_log_name(question_id)}.log")


def question_key(row: dict) -> tuple[str, str]:
    return row["sample_id"], str(row["question_index"])


def load_results(path: Path, questions: list[dict]) -> list[dict]:
    with path.open(encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))

    # Older CSV runs omitted the index. Match each occurrence at most once.
    if any(not row.get("question_index") for row in rows):
        used = {question_key(row) for row in rows if row.get("question_index")}
        available = defaultdict(deque)
        for qa in questions:
            if question_key(qa) not in used:
                available[qa["sample_id"], qa["question"]].append(str(qa["question_index"]))
        for row in rows:
            if not row.get("question_index"):
                matches = available[row["sample_id"], row["question"]]
                row["question_index"] = matches.popleft() if matches else ""
    return rows


def unanswered_row(qa: dict) -> dict:
    """An empty response keeps a failed or interrupted question visible to judge.py."""
    return {
        "sample_id": qa["sample_id"],
        "question_index": qa["question_index"],
        "question": qa["question"],
        "answer": qa["answer"],
        "category": qa.get("category", ""),
        "question_time": qa.get("question_time") or "",
        "evidence": json.dumps(qa.get("evidence", [])),
        "evidence_text": json.dumps(qa.get("evidence_text", [])),
        "is_invalid": qa.get("is_invalid", False),
        "response": "",
        "result": "",
        "token_usage": "",
        "time_cost": "",
        "iteration": "",
        "tools_used_names": "",
        "bot_log_file": "",
    }


def save_results(path: Path, fieldnames: list[str], rows: list[dict]) -> None:
    """Atomically replace a result file when updating an earlier attempt."""
    temp = path.with_name(path.name + ".tmp")
    with temp.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)
    temp.replace(path)


def main():
    # 基于脚本所在目录计算默认数据文件路径
    script_dir = Path(__file__).parent.resolve()
    default_input = str(script_dir / ".." / "data" / "locomo10.json")
    default_errors = str(script_dir / ".." / "data" / "errors.json")

    parser = argparse.ArgumentParser(description="VikingBot QA evaluation script")
    parser.add_argument(
        "input",
        nargs="?",
        default=default_input,
        help="Path to locomo10.json file",
    )
    parser.add_argument(
        "--output",
        default="./result/locomo/locomo_qa_result.csv",
        help="Path to output csv file, default: ./result/locomo/locomo_qa_result.csv",
    )
    parser.add_argument(
        "--errors",
        default=default_errors,
        help="Path to invalid questions JSON file",
    )
    parser.add_argument(
        "--config",
        default=None,
        help="Path to config file to pass through to vikingbot chat",
    )
    parser.add_argument(
        "--sample",
        type=str,
        default=None,
        help="LoCoMo sample index (0-based) or sample_id (e.g., conv-26)",
    )
    parser.add_argument(
        "--question-index",
        type=int,
        default=None,
        help="Question index (0-based) for single question testing",
    )
    parser.add_argument(
        "--count", type=int, default=None, help="Number of QA questions to run, default all"
    )
    parser.add_argument(
        "--threads",
        type=int,
        default=100,
        help="Maximum number of persistent VikingBot workers, default: 100",
    )
    parser.add_argument(
        "--update-mode",
        action="store_true",
        help="Update matching sample and question rows instead of overwriting the entire file",
    )
    parser.add_argument(
        "--group-chat",
        action=argparse.BooleanOptionalAction,
        default=False,
        help="Group-chat mode: use speaker peers for sender/memory-peer (default: false).",
    )
    parser.add_argument(
        "--retry-wrong",
        default=None,
        help="Path to a judged result CSV. Only re-evaluate valid rows where result=WRONG.",
    )
    parser.add_argument(
        "--skip-done",
        action="store_true",
        help="Skip valid answers and retry incomplete or failed questions",
    )
    parser.add_argument(
        "--no-progress",
        action="store_true",
        help="Disable the live progress bar (fall back to line-by-line logs). Auto-disabled when stderr is not a TTY.",
    )
    args = parser.parse_args()
    if args.threads < 1:
        parser.error("--threads must be at least 1")

    # 如果指定了 question-index，自动设置 count=1
    if args.question_index is not None and args.count is None:
        args.count = 1

    # 确保输出目录存在
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)

    # 加载无效题目集合（按问题内容匹配，因为 errors.json 索引可能与数据不匹配）
    invalid_questions = set()
    errors_path = os.path.expanduser(args.errors)
    if os.path.exists(errors_path):
        with open(errors_path, "r", encoding="utf-8") as f:
            errors_data = json.load(f)
        # 按问题内容建立集合
        if errors_data and isinstance(errors_data[0], dict):
            invalid_questions = {item["question"] for item in errors_data}
        else:
            invalid_questions = set(errors_data)
        print(f"Loaded {len(invalid_questions)} invalid questions from {errors_path}")
    else:
        print(f"No errors file found at {errors_path}, is_invalid will be False for all questions")

    # 加载QA数据（所有题目，包括无效题目，只标记 is_invalid）
    qa_list = load_locomo_qa(
        args.input,
        args.sample,
        args.count,
        question_index=args.question_index,
        invalid_questions=invalid_questions,
    )

    qa_list = [qa for qa in qa_list if str(qa.get("category")) != "5"]
    if len({question_key(qa) for qa in qa_list}) != len(qa_list):
        parser.error(
            "Duplicate question_index within a sample. Use unique indices or omit the column."
        )

    output = Path(args.output)
    existing = []
    if (args.skip_done or args.update_mode) and output.exists():
        existing = load_results(output, qa_list)
    previous = {question_key(row): row for row in existing if row["question_index"]}

    if args.retry_wrong:
        wrong = {
            question_key(row): row["question"]
            for row in load_results(Path(args.retry_wrong), qa_list)
            if row.get("result") == "WRONG" and row.get("is_invalid", "").lower() != "true"
        }
        qa_list = [qa for qa in qa_list if wrong.get(question_key(qa)) == qa["question"]]
        print(f"[retry-wrong] Selected {len(qa_list)} wrong questions")

    if not qa_list:
        parser.error("No questions matched the selected filters")
    remaining_qa = []
    for qa in qa_list:
        prior = previous.get(question_key(qa))
        if (
            args.skip_done
            and prior
            and prior["question"] == qa["question"]
            and is_valid_answer(prior.get("response"))
        ):
            continue
        remaining_qa.append(qa)
    remaining_count = len(remaining_qa)
    if not remaining_count:
        print("No questions left to process")
        return

    # Check the interpreter used by spawned workers before replacing any results.
    check_chat_runtime()

    fieldnames = [
        "sample_id",
        "question_index",
        "result",
        "is_invalid",
        "question",
        "answer",
        "category",
        "question_time",
        "evidence",
        "evidence_text",
        "response",
        "token_usage",
        "time_cost",
        "iteration",
        "tools_used_names",
        "bot_log_file",
    ]

    # 创建线程锁，确保多线程写文件安全
    write_lock = threading.Lock()

    if existing:
        # Persist recovered question indices and keep any legacy columns when appending.
        fieldnames.extend(name for name in existing[0] if name not in fieldnames)
        save_results(output, fieldnames, existing)

    def record(row: dict) -> None:
        prior = previous.get(question_key(row))
        if prior is not None:
            if args.update_mode and not row["response"] and is_valid_answer(prior.get("response")):
                return  # A failed refresh must not discard the previous answer.
            prior.update(row)
            if "reasoning" in prior:
                prior["reasoning"] = ""
            save_results(output, fieldnames, existing)
            return
        existing.append(row)
        if len(existing) == 1:
            save_results(output, fieldnames, existing)
        else:
            with output.open("a", encoding="utf-8", newline="") as f:
                csv.DictWriter(f, fieldnames=fieldnames).writerow(row)

    processed_count = 0
    print(
        f"Starting evaluation with {args.threads} concurrent threads, {remaining_count} questions to process",
        file=sys.stderr,
    )

    show_progress = should_show_progress(args.no_progress)

    if show_progress:
        progress, task_id = make_three_state_progress(description="Eval")
        progress_tracker = ThreadSafeProgressTracker(progress, task_id, total=remaining_count)
    else:
        progress = None
        progress_tracker = None

    def process_qa(qa_item, idx, total_count, worker):
        """单个QA处理函数，供多线程调用"""
        if progress_tracker is not None:
            progress_tracker.job_started()

        failed = False
        try:
            question = qa_item["question"]
            question_time = qa_item.get("question_time")
            question_id = qa_item.get("question_id")
            speakers = qa_item.get("speakers", [])
            source_sample_id = qa_item.get("original_sample_id")
            sender_peer_id = source_sample_id
            memory_peer_ids = None
            if args.group_chat:
                sender_peer_id = speakers[0] if speakers else source_sample_id
                memory_peer_ids = speakers[1:] if len(speakers) > 1 else None

            if not show_progress:
                print(f"Processing {idx}/{total_count}: {question[:60]}...")
                if question_time:
                    print(f"  [time context: {question_time}]")
                if source_sample_id:
                    print(f"  [sample peer: {source_sample_id}]")
                if speakers:
                    print(f"  [speakers: {speakers}]")
                if sender_peer_id:
                    print(f"  [sender peer: {sender_peer_id}]")
                if memory_peer_ids:
                    print(f"  [memory peers: {memory_peer_ids}]")

            row = unanswered_row(qa_item)
            try:
                response, token_usage, time_cost, iteration, tools_used_names, bot_log_file = (
                    run_vikingbot_chat(
                        question,
                        question_time,
                        sender_peer_id,
                        question_id,
                        args.config,
                        memory_peer_ids,
                        worker=worker,
                    )
                )
                row.update(
                    response=response,
                    token_usage=json.dumps(token_usage, ensure_ascii=False),
                    time_cost=round(time_cost, 2),
                    iteration=iteration,
                    tools_used_names=json.dumps(tools_used_names, ensure_ascii=False),
                    bot_log_file=bot_log_file,
                )
            except Exception as exc:
                failed = True
                print(f"Failed {question_id}: {type(exc).__name__}: {exc}", file=sys.stderr)

            # 线程安全的结果收集
            with write_lock:
                nonlocal processed_count
                record(row)
                if failed:
                    return
                processed_count += 1
                if not show_progress:
                    print(
                        f"Completed {processed_count}/{total_count}, time cost: {round(time_cost, 2)}s"
                    )

        except Exception:
            failed = True
            raise
        finally:
            if progress_tracker is not None:
                progress_tracker.job_finished(failed=failed)

    # 每个线程独占一个常驻进程，处理完当前题再领取下一题。
    stop = threading.Event()
    pending = queue.SimpleQueue()
    for idx, qa_item in enumerate(remaining_qa, 1):
        pending.put((idx, qa_item))

    def run_worker():
        with contextlib.closing(ChatWorker()) as worker:
            while not stop.is_set():
                try:
                    idx, qa_item = pending.get_nowait()
                except queue.Empty:
                    return
                process_qa(qa_item, idx, remaining_count, worker)

    ctx = progress if show_progress else contextlib.nullcontext()
    try:
        with ctx, ThreadPoolExecutor(max_workers=args.threads) as executor:
            try:
                futures = [
                    executor.submit(run_worker) for _ in range(min(args.threads, remaining_count))
                ]
                for future in as_completed(futures):
                    future.result()
            finally:
                # Stop handing out questions on Ctrl+C before the executor waits for its threads.
                stop.set()
    except KeyboardInterrupt:
        # The executor has drained active workers. Include questions it never started.
        saved = {question_key(row) for row in existing}
        existing.extend(unanswered_row(qa) for qa in remaining_qa if question_key(qa) not in saved)
        save_results(output, fieldnames, existing)
        raise

    if processed_count != remaining_count:
        retry = (
            "Existing answers to failed questions were kept. Retry the selected questions without --skip-done."
            if args.update_mode
            else f"Rerun run_eval.py with --skip-done and the same --output {args.output} before grading."
        )
        raise SystemExit(
            f"{remaining_count - processed_count}/{remaining_count} questions failed. {retry}"
        )
    print(f"Evaluation completed, results saved to {args.output}")


if __name__ == "__main__":
    main()
