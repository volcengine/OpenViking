# Worker file tools

For authorized file work the Worker gets a short hint with the absolute paths of the running Node executable and the bundled CLI. Explicitly supplied files, layout instructions and applicable skills take priority. The helper has no template catalogue, personal directory discovery, connector access or upload step. It does not select a Worker or change its permissions.

Run the CLI from the authorized working directory. Substitute the installed paths (the Windows bundle includes `runtime/node.exe`). Use a UTF-8 JSON filename or `--help`. The result is JSON on stdout. An error returns a nonzero exit code. The same module exports `run(job)`.

```sh
node /path/to/superagent/packages/daemon/src/file-kit/artifacts.mjs job.json
```

## Example

A single job or up to 24 sequential jobs can share one process. A later job can read earlier output by its exact filename.

```json
{
  "batch": [
    {
      "out": "reading.xlsx", "name": "Attendance",
      "columns": ["Week", "Readers"], "items": [["Mon", 8], ["Fri", 14]],
      "widths": [18, 18], "filter": true,
      "styles": [{"ref":"B2:B3","format":"0","align":"right","bold":true}],
      "validation": [{"ref":"B2:B3","type":"whole","operator":"between","values":[0,30]}],
      "conditional": [{"ref":"B2:B3","operator":"greaterThan","values":[10],"fill":"B8E7D0"}],
      "chart": {"ref":"A1:B3","type":"bar","title":"Visitors"}
    },
    {"input":"reading.xlsx","sampleRows":3},
    {
      "out":"notes.docx","sections":[{"header":"Reading club","blocks":[
        {"heading":"Attendance"}, "Average readers per session",
        {"math":["μ=",{"fraction":["8+14",2]},"=11"]},
        {"columns":["Day","Readers"],"items":[["Mon",8],["Fri",14]],"widths":[60,40]}
      ]}]
    }
  ]
}
```

## Formats and limits

- **XLSX** accepts `rows` (including headers) or `columns` with `items` and optional `blanks`. Use `sheets` for multiple named sheets. An explicit `{"formula":"B2*2"}` is recalculated and read back on creation. Calculation uses xlsx-calc with exact COUNTIF over bounded ranges. Complex Excel functions may fail. Plain strings remain text. Use `formats` for column number formats, `styles` for ranges (format, fill, color, bold, align), `choices:[{"column":2,"values":["A","B"]}]` for lists and `validation` for whole/decimal comparisons. Numeric rules accept greaterThan, greaterThanOrEqual, lessThan, lessThanOrEqual, equal, notEqual or between. Colors are six hex digits.
- New sheets support one native line or bar chart below the data. Use a rectangular `ref` with a header, category column and 1–10 numeric series. The chart includes cached values and live references. The PNG preview shows a sample of cell text only. Inspect a supplied workbook with `input` and optional `sampleRows`. To edit a simple workbook supply a new `out` and `patches:[{"sheet":"Attendance","cells":{"B2":9}}]`, new `sheets` or `recalc:true`. Workbooks with charts, drawings, pivot tables, media or slicers are read-only. ExcelJS may change unsupported advanced formatting in other workbooks. Use an appropriate specialist workflow when fidelity is required.
- **DOCX** accepts `blocks` or `sections` with header, footer and landscape options. Blocks include strings, headings (levels 1–6), formatted runs, bullets, tables, page breaks, TOC fields, local PNG/JPEG images with pixel dimensions and native Office math. Combine strings and nested `fraction`, `power`, `sub` pairs and `sqrt`. Refresh fields in an editor when necessary.
- **PPTX** uses wide slides. Give each element positive width and height and an x/y position in inches within 13⅓ × 7½. Use text, PNG/JPEG, a table, an editable chart or `shape` (rect, roundRect, ellipse, triangle, diamond, rightArrow, chevron) with fill and stroke. Review layout in a presentation editor.
- **Supplied layouts** in DOCX/PPTX accept explicit single-line `replace` values for literal `{{name}}` markers in body, header, footer or slide paragraphs, including split runs. Example `{"input":"base.docx","out":"copy.docx","replace":{"name":"Book club"}}`. Missing keys fail. Active content, external relationships and unsupported embedded objects are rejected. Preserve originals and signatures separately.
- **HTML** and slide charts use `{"type":"line","labels":["A","B"],"series":[{"name":"Visits","values":[8,14]}]}`. Bar charts also work. Local HTML can be previewed, printed to PDF and tested via fill, click and text checks. Only run checks on trusted inline scripts. Use self-contained content.
- **PDF** supports text extraction, page PNGs and merging static pages. Merge removes annotations and cannot preserve interactive features or signatures. Empty extracted pages may need OCR. DOCX-to-PDF and DOCX preview approximate browser layout. Check pagination, fonts, formulas and diagrams separately.
- **Images** support basic standalone SVG rasterization and PNG/JPEG crop, resize by width and conversion. Use paths for SVG lettering when fonts are unavailable. **LSP** provides a static balance and command-name check only.

The command accepts simple filenames in the current directory. It rejects linked and oversized inputs (64 MiB), existing outputs and nested batches. It stages up to 128 MiB before exclusive creation. Filesystem errors during final writes can leave partial output. Inspect the JSON results and actual output before delivery. Use trusted task copies and the existing runtime isolation. Format checks cannot guarantee arbitrary files are safe.

## Installation and verification

The standalone `file-kit/artifacts.mjs` CLI runs with its local modules and npm dependencies. To also use the Worker hint (`file-kit/artifact-command.mjs`), keep the sibling `platform/` directory from the same release. The hint uses the platform adapter's coding shell to quote both paths.

The release includes production dependencies from the daemon manifest and workspace lock. No local Office, Python or system browser is required. Browser-based previews, HTML checks, PDF reading and printing require a compatible managed Chromium headless shell. With permission, run the CLI once with `--prepare-browser` under the runtime account after installation or a browser revision change. This explicit step needs network access and system browser libraries. Rendering reuses the browser in a batch with separate offline contexts and blocked requests. It never triggers an automatic download. Other functions work without Chromium.

From the SuperAgent source directory run `node --test packages/daemon/test/file-kit.test.mjs`. Set `OVSA_TEST_RENDERER=1` after preparing the browser to include offline rendering tests.
