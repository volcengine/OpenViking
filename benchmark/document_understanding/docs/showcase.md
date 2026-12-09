# Showcases · 典型案例

本文档选取 7 个在文档解析中容易出错的典型页面，覆盖平均积分号、无框线空单元格、多行表格错位、大括号分组、复合上标、箭头标注与嵌套上下标等细节。每个案例先给出 Understanding API 与主流开源方案的输出对比，再附上整页原图供复现使用。

- 模型对比图来自固定版本输出，版本与 Hugging Face 出处见下"参考模型"一节。
- 整页原图存放于 [`examples/cases/`](../examples/cases/)，可下载后在你自己的 Understanding API 实例上单页解析对照。单页解析方法见 [Single-document parsing](../README.md#single-document-parsing)。

## 参考模型

| 模型 | 来源 |
| --- | --- |
| TeleOCR | [StarDoc-AI/TeleOCR](https://huggingface.co/StarDoc-AI/TeleOCR) |
| OXR-1.0 | [SoMarkAI/OXR-1.0](https://huggingface.co/SoMarkAI/OXR-1.0) |
| OvisOCR2 | [ATH-MaaS/OvisOCR2](https://huggingface.co/ATH-MaaS/OvisOCR2) |
| PaddleOCR-VL 1.6 | [PaddlePaddle/PaddleOCR-VL-1.6](https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.6) |
| MinerU 2.5 Pro (2605, 1.2B) | [opendatalab/MinerU2.5-Pro-2605-1.2B](https://huggingface.co/opendatalab/MinerU2.5-Pro-2605-1.2B) |

> 这些示例仅用于说明解析任务中需要关注的细节类型，不构成对某一模型整体能力的评价。完整可复现的评测榜单请运行 [OmniDocBench](../README.md#run-omnidocbench) 或 [PureDocBench](../README.md#run-puredocbench) 清单。

---

## 案例 1 · 平均积分号的短横线

公式开头是平均积分符号 ⨍，积分号正中间有一条很短的横线，表示在积分域 Q′ 上取平均。对比模型中 TeleOCR 将其识别为字母 f，其余四个模型均将其识别为普通积分号 ∫，"取平均"的含义丢失。Understanding API 保留了这条短横线。

![平均积分号对比](images/comparisons/02-averaged-integral.png)

- 📄 整页原图：[02-averaged-integral.png](../examples/cases/02-averaged-integral.png)

---

## 案例 2 · 无框线稀疏矩阵的空列

表格没有框线，首列和中间列均有空单元格，表头为 α′ β′ γ′ δ′。解析时若忽略空单元格，数值会向左补位，导致表头与下方数值整体错位；Understanding API 按空列占位对齐，表头与数值一一对应。

![无框线稀疏矩阵对比](images/comparisons/03-borderless-matrix.png)

- 📄 整页原图：[03-borderless-matrix.png](../examples/cases/03-borderless-matrix.png)

---

## 案例 3 · 十行"年份—事件"表

表中共有 10 组年份—事件对应关系。若首行被错误合并，后续行会发生级联错位（例如将 1920 错对应至 Alan Turing），末行事件栏直接留空；Understanding API 完整还原了全部 10 组映射。

![十行年份事件表对比](images/comparisons/04-ten-row-year-table.png)

- 📄 整页原图：[04-ten-row-year-table.jpg](../examples/cases/04-ten-row-year-table.jpg)

---

## 案例 4 · 并排大括号方程组的分组

原图左侧有两组并排方程，每组两行被一个大括号括住；右侧 `u/v = u₀/v₀` 是独立等式，位于大括号之外。常见错误包括漏掉第二组下半行、多写一行原图不存在的恒等式、或将右侧等式错误地收入大括号。Understanding API 保留了两组方程的全部四行，并将右侧等式置于括号外。

![并排大括号方程组对比](images/comparisons/01-braced-equations.png)

- 📄 整页原图：[01-braced-equations.jpg](../examples/cases/01-braced-equations.jpg)

---

## 案例 5 · 复合上标（μ 的 ♯′）

μ 的上标同时包含 ♯ 与撇号（μ^♯′）。对比模型中部分会漏掉撇号，或在 LaTeX 中产生错误的嵌套结构；Understanding API 完整还原了两层上标。

![复合上标对比](images/comparisons/05-compound-superscript.png)

- 📄 整页原图：[05-compound-superscript.png](../examples/cases/05-compound-superscript.png)

---

## 案例 6 · 箭头上下双侧标注

延展收敛箭头上方有 t→0、下方有 C∞ 两个标注，分别表示极限条件与光滑性。常见错误包括漏掉下方标注、将下方标注挤入主行、或上下位置颠倒；Understanding API 还原了两侧标注的位置关系。

![箭头双侧标注对比](images/comparisons/06-arrow-above-below.png)

- 📄 整页原图：[06-arrow-above-below.png](../examples/cases/06-arrow-above-below.png)

---

## 案例 7 · 下标中嵌套的上标（H′_{j⁰}）

H′ 的下标是 j⁰，其中 0 是 j 的上标，与 H 本身的撇号分属不同层级。若层级截断，容易被误识别为 H′_j，丢失内层上标；Understanding API 保留了完整的嵌套关系。

![嵌套上下标对比](images/comparisons/07-nested-supersubscript.png)

- 📄 整页原图：[07-nested-supersubscript.png](../examples/cases/07-nested-supersubscript.png)

---

## 在自己的文档上验证

对于题库、论文、财报、技术手册等场景，建议挑几页**公式密集、表格复杂**的页面做抽查，重点核对：

1. 特殊符号（积分号上的横线、变量顶部的点、撇号等）是否完整保留
2. 多层嵌套上下标的层级关系是否正确
3. 无框线表格的空单元格是否占位对齐
4. 多行表格的首行/末行是否发生错位合并
5. 大括号分组、箭头上下标注等二维结构是否与原图一致

可使用 single-document 模式逐页解析：

```bash
# 本地文件（仅在你的 API 服务可访问本机/同网络地址时使用）
python run.py parse /path/to/your-doc.png predictions/your-doc

# 公网 URL
python run.py parse https://your-bucket.example.com/your-doc.png predictions/your-doc
```
