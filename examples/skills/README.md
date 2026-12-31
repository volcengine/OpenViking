# OpenViking example skills / OpenViking 示例技能

Choose [English (`en/`)](en/) or [简体中文 (`zh/`)](zh/), then select the skill directory you want. Each locale contains a complete package, including its references and scripts. The two translations use the same skill name; install **one locale** for each name, not the parent directory containing both.

从英文或简体中文目录选择具体技能。两个语言版本的技能名相同，安装时请选择一份，不要同时导入整个双语目录。

For example, from the repository root / 例如，在仓库根目录执行：

```bash
ov skills validate --strict examples/skills/en/literature-library
ov skills add examples/skills/en/literature-library --wait
# To use Chinese instead / 如需中文，改为：
# ov skills add examples/skills/zh/literature-library --wait
```
