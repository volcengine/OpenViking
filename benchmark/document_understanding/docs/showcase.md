# Showcases · 典型案例

本目录挑选了 10 个典型页面，覆盖公式识别与表格对齐中最容易出错的细节：导数点、分数/复合/嵌套上标、平均积分号、大括号分组、箭头上下标注、无框线空单元格、十行年份表等。每个页面都收录了原始图像，任何人都可以一键跑解析、自己对照结果。

## 快速复现

```bash
# 在 benchmark/document_understanding/ 目录下
UNDERSTANDING_API_KEY=<your-key> python run.py parse examples/cases.jsonl predictions/cases --concurrency 2
```

解析完成后，`predictions/cases/` 下会生成 10 个 Markdown 文件，与下表中的 case 一一对应。重点核对"关注细节"一列所描述的位置。

## Case 一览

| # | 文件 | 类型 | 关注细节 |
|---|------|------|----------|
| 1 | [01-braced-equations.jpg](cases/01-braced-equations.jpg) | 公式 | 两组并排的大括号方程组（每组两行），右侧 `u/v = u₀/v₀` 是独立等式，不应被合并进左侧括号 |
| 2 | [02-averaged-integral.png](cases/02-averaged-integral.png) | 公式 | 平均积分号 ⨍：积分号正中间有一条很短的横线，表示在 Q′ 上取平均，容易被误识为普通积分号 ∫ 或字母 f |
| 3 | [03-borderless-matrix.png](cases/03-borderless-matrix.png) | 表格 | 无框线稀疏矩阵：首列和中间列均有空单元格，表头 α′ β′ γ′ δ′ 必须严格与下方数值纵向对齐 |
| 4 | [04-ten-row-year-table.jpg](cases/04-ten-row-year-table.jpg) | 表格 | 10 行"年份—事件"双列表：若首行被错误合并，后续会发生级联错位（如 1920 错对 Alan Turing），末行事件栏会空 |
| 5 | [05-compound-superscript.png](cases/05-compound-superscript.png) | 公式 | 复合上标 μ^♯′：♯ 与撇号在同一层上标里，撇号易漏，LaTeX 嵌套易错 |
| 6 | [06-arrow-above-below.png](cases/06-arrow-above-below.png) | 公式 | 带双侧标注的收敛箭头 →(t→0, C∞)：上方 t→0 与下方 C∞ 都要保留，位置不能上下颠倒 |
| 7 | [07-nested-supersubscript.png](cases/07-nested-supersubscript.png) | 公式 | 二阶嵌套角标 H′_{j⁰}：撇号属于 H，0 是下标 j 的上标，容易截断为 H′_j |
| 8 | [08-terminal-exponent.png](cases/08-terminal-exponent.png) | 公式 | 热学计算式末项 294² − 363³：第二个数的指数是 3 不是 2 |
| 9 | [09-derivative-dot.png](cases/09-derivative-dot.png) | 公式 | 变量顶部的导数点 ẋ：x 正上方的小点在低清下容易漏识为 x 或 k，把导数误成普通变量 |
| 10 | [10-fractional-exponent.png](cases/10-fractional-exponent.png) | 公式 | 分母括号外的 3/2 次幂：分数次幂与括号粘连，容易被误识为整数 2 或 1/2 |

## 查看效果展示

完整的案例对比图（与其他主流 OCR / 文档解析模型的并排对照）请参考官方发布：

- 微信公众号发布稿（待发布后补充链接）
- 技术博客（待发布后补充链接）

本仓库专注于提供可复现的解析链路与原始素材，不内嵌竞品对比截图，避免因模型版本迭代导致展示内容过时。

## 用自己的文档测试

如果你想在自己的样本上测试，可以按如下方式构造输入：

```bash
# 方式一：将每个图片的公网 URL 每行一个写入 urls.txt
python run.py parse urls.txt predictions/custom --concurrency 2

# 方式二：直接传单个本地或公网地址（single-document 模式）
python run.py parse https://example.com/your-doc.png predictions/your-doc
```

解析后重点检查：指数上标、上下标层级、空单元格占位、年份与数值的行列对应。这些地方即使整体排版看起来整齐，也可能藏着影响语义的错误。
