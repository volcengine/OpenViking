# Showcases · Selected Cases

[简体中文版](showcase.md)

This page walks through 7 challenging pages that exercise common failure points in document parsing: averaged integral signs, empty cells in borderless matrices, multi-row table misalignment, grouped braced equations, compound superscripts, stacked arrow annotations, and nested supersubscripts. For each case we show the Understanding API output side-by-side with five popular open-source parsers, and link to the original full page so you can reproduce the result yourself.

- The comparison panels below are rendered from fixed-version outputs; model versions and Hugging Face provenance are listed in the Reference Models section.
- Full-page originals are stored under [`examples/cases/`](../examples/cases/). Download them and parse against your own Understanding API endpoint to compare. See [Parse your own documents](../README.md#parse-your-own-documents) for the single-document workflow.

## Reference Models

| Model | Source |
| --- | --- |
| TeleOCR | [StarDoc-AI/TeleOCR](https://huggingface.co/StarDoc-AI/TeleOCR) |
| OXR-1.0 | [SoMarkAI/OXR-1.0](https://huggingface.co/SoMarkAI/OXR-1.0) |
| OvisOCR2 | [ATH-MaaS/OvisOCR2](https://huggingface.co/ATH-MaaS/OvisOCR2) |
| PaddleOCR-VL 1.6 | [PaddlePaddle/PaddleOCR-VL-1.6](https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.6) |
| MinerU 2.5 Pro (2605, 1.2B) | [opendatalab/MinerU2.5-Pro-2605-1.2B](https://huggingface.co/opendatalab/MinerU2.5-Pro-2605-1.2B) |

> These examples illustrate specific details parsers need to get right; they are not an overall ranking of any model. For a fully reproducible benchmark run on the whole datasets, use the [OmniDocBench](../README.md#run-omnidocbench) or [PureDocBench](../README.md#run-puredocbench) manifests instead.

---

## Case 1 · The short stroke on the averaged integral sign

The formula opens with an averaged integral symbol ⨍ whose body contains a short horizontal stroke, indicating an average over the integration domain Q′. TeleOCR renders it as the letter *f*, and the other four comparison models all drop the stroke, producing a plain ∫ and losing the "averaged" semantics. Understanding API preserves the stroke.

![Averaged integral comparison](images/comparisons/02-averaged-integral.png)

- 📄 Full original page: [02-averaged-integral.png](../examples/cases/02-averaged-integral.png)

---

## Case 2 · Empty columns in a borderless sparse matrix

The table has no visible borders; both the first and middle columns contain empty cells, and the header row reads α′ β′ γ′ δ′. If empty cells are collapsed during parsing, subsequent values shift left and misalign under the wrong header. Understanding API preserves empty placeholders so every value stays under its correct column.

![Borderless matrix comparison](images/comparisons/03-borderless-matrix.png)

- 📄 Full original page: [03-borderless-matrix.png](../examples/cases/03-borderless-matrix.png)

---

## Case 3 · A ten-row year–event table

The table lists ten year–event pairs. If the first two rows are incorrectly merged, every following pair shifts one row up (for example mapping 1920 onto Alan Turing) and the last event cell is rendered empty. Understanding API recovers all ten pairs correctly.

![Ten-row year-event table comparison](images/comparisons/04-ten-row-year-table.png)

- 📄 Full original page: [04-ten-row-year-table.jpg](../examples/cases/04-ten-row-year-table.jpg)

---

## Case 4 · Grouping in side-by-side braced equations

On the left sit two groups of equations, each two rows tall and wrapped in its own brace; on the right, `u/v = u₀/v₀` is an independent equation sitting outside any brace. Common errors include dropping the second row of the right-hand brace, hallucinating an extra identity, or pulling the independent equation inside the brace. Understanding API keeps all four rows inside the two braces and places the right-hand equation outside.

![Braced equation groups comparison](images/comparisons/01-braced-equations.png)

- 📄 Full original page: [01-braced-equations.jpg](../examples/cases/01-braced-equations.jpg)

---

## Case 5 · A compound superscript (μ^♯′)

The superscript on μ contains both a sharp ♯ and a prime (μ^♯′). Several parsers drop the prime or emit invalid LaTeX nesting. Understanding API reproduces both superscripts at the correct level.

![Compound superscript comparison](images/comparisons/05-compound-superscript.png)

- 📄 Full original page: [05-compound-superscript.png](../examples/cases/05-compound-superscript.png)

---

## Case 6 · Stacked annotations above and below an arrow

A long convergence arrow carries *t→0* above and *C∞* below, encoding the limit and smoothness conditions. Common mistakes include dropping the annotation below, inlining it onto the main line, or swapping the two sides. Understanding API preserves the two-dimensional placement.

![Stacked arrow annotations comparison](images/comparisons/06-arrow-above-below.png)

- 📄 Full original page: [06-arrow-above-below.png](../examples/cases/06-arrow-above-below.png)

---

## Case 7 · A superscript nested inside a subscript (H′_{j⁰})

The subscript on H′ is j⁰: the 0 is a superscript on j, at a different level from the prime on H itself. If the nesting is collapsed it is easy to drop the 0 and emit H′_j. Understanding API preserves the nested structure.

![Nested supersubscript comparison](images/comparisons/07-nested-supersubscript.png)

- 📄 Full original page: [07-nested-supersubscript.png](../examples/cases/07-nested-supersubscript.png)

---

## Checking your own documents

When testing on your own exam papers, research articles, financial reports or technical manuals, pick a few formula- and table-dense pages and pay attention to:

1. Special symbols (strokes on integral signs, dots over variables, primes, etc.) are preserved
2. Levels of nested super/sub-scripts line up
3. Empty cells in borderless tables are kept as placeholders
4. Header and last rows of long tables have not been merged away
5. Two-dimensional structures (braced groups, stacked arrow labels) match the original

Use the single-document mode to parse one page at a time (upload the file to an HTTP/object-store service your endpoint can reach first, then pass the direct URL):

```bash
python run.py parse https://your-bucket.example.com/your-doc.png predictions/your-doc
```

The URL must be directly downloadable by the server (no login, cookies, or VPN); pre-signed URLs must remain valid when the server fetches them.
