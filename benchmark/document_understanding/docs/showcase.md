# Showcases · 典型案例

本文档收录了 10 个在公式与表格解析中容易出错的典型页面，涵盖导数点、分数/复合/嵌套上标、平均积分号、大括号分组、箭头上下标注、无框线空单元格、多行映射表等细节，并给出每个页面需要重点核对的位置。

- 复现用原图见 [`examples/cases/`](../examples/cases/)，与下文编号一一对应。下文对比图展示节选区域，下载链接提供对应整页。
- 若希望在自己的 Understanding API 实例上复现，可将对应图片上传至你的服务可访问的对象存储，然后将图片 URL 传给解析脚本，参考 [Parse your own documents](../README.md#parse-your-own-documents)。

### 参考模型

下文整理的易错点来自对多个主流开源文档解析模型（列于下表）在本批页面上输出的人工核对，用于说明解析任务中需要关注的细节类型；不构成对某一特定模型整体能力的评价，各模型的版本与权重出处如下：

| 模型 | 版本 / 权重 | 来源 |
| --- | --- | --- |
| TeleOCR | — | [StarDoc-AI/TeleOCR](https://huggingface.co/StarDoc-AI/TeleOCR) |
| OXR-1.0 | — | [SoMarkAI/OXR-1.0](https://huggingface.co/SoMarkAI/OXR-1.0) |
| OvisOCR2 | — | [ATH-MaaS/OvisOCR2](https://huggingface.co/ATH-MaaS/OvisOCR2) |
| PaddleOCR-VL | 1.6 | [PaddlePaddle/PaddleOCR-VL-1.6](https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.6) |
| MinerU | 2.5 Pro (2605, 1.2B) | [opendatalab/MinerU2.5-Pro-2605-1.2B](https://huggingface.co/opendatalab/MinerU2.5-Pro-2605-1.2B) |

> 说明：这些案例展示了模型在具体页面上的输出。运行完整评测请使用 [OmniDocBench](../README.md#run-omnidocbench) 或 [PureDocBench](../README.md#run-puredocbench) 清单。

---

## 一、细粒度数学符号

### Case 09 · 变量顶部的导数点

![09-derivative-dot 模型输出对比](images/comparisons/09-derivative-dot.png)

[下载复现用原图](../examples/cases/09-derivative-dot.png)

表达式 ξ₁ = ẋ 中，x 正上方有一个很小的点（表示对时间的导数）。在低清扫描下这个点容易被漏识别，把导数符号误成普通变量 x 或 k，整个公式的语义就从"速度/导数"变成了"位置/常数"。

### Case 10 · 分母括号外的分数次幂

![10-fractional-exponent 模型输出对比](images/comparisons/10-fractional-exponent.png)

[下载复现用原图](../examples/cases/10-fractional-exponent.png)

分式分母括号外侧粘连着一个 3/2 次幂。当图像模糊时，分数次幂容易被误识别为整数 2 或 1/2，改变量纲关系。

### Case 05 · 复合上标（撇号）

![05-compound-superscript 模型输出对比](images/comparisons/05-compound-superscript.png)

[下载复现用原图](../examples/cases/05-compound-superscript.png)

μ 的上标同时包含 ♯ 和撇号（μ^♯′）。撇号容易被漏掉，或在输出的 LaTeX 中产生错误的嵌套结构。

### Case 07 · 下标里嵌套的上标

![07-nested-supersubscript 模型输出对比](images/comparisons/07-nested-supersubscript.png)

[下载复现用原图](../examples/cases/07-nested-supersubscript.png)

H′ 的下标是 j⁰，其中 0 属于 j（是 j 的上标），与 H 本身的撇号分属不同层级。容易被截断为 H′_j，丢失 j 的上标 0。

### Case 08 · 热学公式末项指数

![08-terminal-exponent 模型输出对比](images/comparisons/08-terminal-exponent.png)

[下载复现用原图](../examples/cases/08-terminal-exponent.png)

热学计算式末项是 294² − 363³，其中第二个数的指数是 3 而非 2。指数的数字本身很小，但会直接改变数量级和计算结果。

---

## 二、公式的二维结构

### Case 02 · 平均积分号的短横线

![02-averaged-integral 模型输出对比](images/comparisons/02-averaged-integral.png)

[下载复现用原图](../examples/cases/02-averaged-integral.png)

原图中积分号的中间有一条很短的横线，表示在积分域上取平均。容易被误识别为普通积分号 ∫（漏掉"平均"含义）或字母 f。

### Case 01 · 并排大括号方程组的分组

![01-braced-equations 模型输出对比](images/comparisons/01-braced-equations.png)

[下载复现用原图](../examples/cases/01-braced-equations.jpg)

原图左侧有两组并排方程，每组两行各被一个大括号括住；右侧 `u/v = u₀/v₀` 是独立等式，在大括号外。常见错误：漏掉第二组下半行、多写一行原图没有的恒等式、或把右侧等式错误地收进左侧括号内。

### Case 06 · 箭头上下的双侧标注

![06-arrow-above-below 模型输出对比](images/comparisons/06-arrow-above-below.png)

[下载复现用原图](../examples/cases/06-arrow-above-below.png)

延展收敛箭头上有 t→0、下方有 C∞ 两个标注，分别表示取极限的条件与收敛所用的拓扑。容易出现漏掉下标注、把下方标注挤入主行、上下颠倒等错误。

---

## 三、复杂表格的行列对齐

### Case 03 · 无框线稀疏矩阵的空列

![03-borderless-matrix 模型输出对比](images/comparisons/03-borderless-matrix.png)

[下载复现用原图](../examples/cases/03-borderless-matrix.png)

表格没有框线，首列和中间列均有空单元格，表头是 α′ β′ γ′ δ′。解析时如果忽略空位，数值会向左补位，导致表头与数值错位，输出看起来"像一张表"但内容全错。

### Case 04 · 十行"年份—事件"表

![04-ten-row-year-table 模型输出对比](images/comparisons/04-ten-row-year-table.png)

[下载复现用原图](../examples/cases/04-ten-row-year-table.jpg)

先看 **1920** 和 **2014** 两行。原表中，1920 年对应 Karel Čapek，2014 年对应 BINUS University 的视觉抓取机器人。左侧 Understanding API 和右侧 OXR 保留了这两组对应关系；中间 TeleOCR 合并了开头两条事件，把 Alan Turing 提前到 1920 年，导致 2014 年的事件栏留空。

[放大查看三份完整输出](images/comparisons/04-ten-row-year-table.png)

---

## 如何在自己的文档上验证

对于题库、论文、财报、技术手册等场景，建议挑几页**公式密集、表格复杂**的页面做抽查，重点核对：

1. 指数上标（尤其是分数次幂、末项指数）是否正确
2. 变量顶部的点、横线、撇号等小符号是否保留
3. 多层嵌套上下标的层级关系是否正确
4. 无框线表格的空单元格是否保留、行列是否对齐
5. 长表格的首行/末行是否发生错位合并

可使用 single-document 模式逐页解析：

```bash
# 公网 URL
python run.py parse https://your-bucket.example.com/your-doc.png predictions/your-doc
```
