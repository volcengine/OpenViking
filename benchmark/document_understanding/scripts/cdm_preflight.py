"""Fail before evaluation if the renderer cannot score identical formulas."""

import json
import tempfile

from src.metrics.cdm.modules.texlive_env import describe_tex_runtime
from src.metrics.cdm_metric import CDM


def main():
    print(json.dumps(describe_tex_runtime(), ensure_ascii=False), flush=True)
    with tempfile.TemporaryDirectory(prefix="cdm-preflight-") as root:
        metric = CDM(output_root=root)
        scores = []
        for i, formula in enumerate([r"x^2+\frac{1}{2}", r"\text{中文}+x"]):
            result = metric.evaluate(formula, formula, str(i))
            print(json.dumps(result, ensure_ascii=False), flush=True)
            scores.append(result["F1_score"])
        if not all(s >= 0.99 for s in scores):
            raise SystemExit(
                "CDM renderer self-check failed: identical formulas must score >= 0.99"
            )
    print("CDM_PREFLIGHT_OK", flush=True)


if __name__ == "__main__":
    main()
