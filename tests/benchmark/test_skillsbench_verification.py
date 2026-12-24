import pytest

from benchmark.skillsbench.skill_bench_eval import run_verification


@pytest.mark.parametrize("test_file", [None, "README.md", "test.sh"])
def test_skipped_verification_is_not_a_pass(tmp_path, test_file):
    task = tmp_path / "task"
    if test_file:
        (task / "tests").mkdir(parents=True)
        (task / "tests" / test_file).touch()

    result = run_verification(task, tmp_path / "work", tmp_path)

    assert not result["verified"]
    assert not result["passed"]
    assert result["test_score"] is None
    assert result["error"]
    assert isinstance(result["test_output"], str)


@pytest.mark.parametrize("passed", [True, False])
def test_verification_records_pytest_outcome(tmp_path, passed):
    tests = tmp_path / "task" / "tests"
    tests.mkdir(parents=True)
    (tests / "test_outputs.py").write_text(f"def test_output(): assert {passed}\n")

    result = run_verification(tests.parent, tmp_path / "work", tmp_path)

    assert result["verified"]
    assert result["passed"] is passed
    assert result["test_score"] == float(passed)
