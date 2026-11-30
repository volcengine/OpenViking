# 资源管理

资源是智能体可以引用的外部知识。本页介绍资源导入、定时更新和临时文件上传。目录规划见[数据组织指引](../guides/23-data-organize.md)，数据包导出与导入见 [OVPack](14-ovpack.md)。

## 核心概念

### 资源类型

OpenViking 支持多种资源类型，按照功能分类如下：

**文档类**

| 类型 | 扩展名 | 说明 |
|------|--------|------|
| PDF | `.pdf` | 支持本地解析和 MinerU API 转换 |
| Markdown | `.md`, `.markdown`, `.mdown`, `.mkd` | 原生支持，会提取结构并分段存储 |
| HTML | `.html`, `.htm` | 清理导航/广告后提取内容，转换为 Markdown |
| Word | `.doc`, `.docx`, `.docm`, `.odt`, `.rtf` | 基于 anydoc 提取文本、标题、表格和嵌入图片并转换为 Markdown |
| 纯文本 | `.txt`, `.text` | 直接导入处理 |
| EPUB | `.epub` | 基于 anydoc 将电子书内容和嵌入图片转换为 Markdown |

**表格类**

| 类型 | 扩展名 | 说明 |
|------|--------|------|
| Excel | `.xlsx`, `.xls`, `.xlsm`, `.xlsb`, `.ods`, `.csv` | 基于 anydoc 按工作表转换为 Markdown 表格；MATLAB 工程里的 `.xlsx` 也走这条通用管线，不归工程解析器 |
| PowerPoint | `.pptx`, `.ppt`, `.pptm`, `.pps`, `.ppsx`, `.ppsm`, `.pot`, `.odp` | 基于 anydoc 按幻灯片提取内容和嵌入图片并转换为 Markdown |

**代码类**

| 类型 | 资源名 | 说明 |
|------|--------|------|
| 代码文件 | `*.py`, `*.js`, ... | 支持常见编程语言（Python, JavaScript, Go, Rust, Java 等） |
| Git 协议代码仓库 | `git://...` | Git URL, 本地目录, `.zip` 包，遵循 `.gitignore` 并自动过滤 `.git`, `node_modules` 等目录 |
| Git 代码托管平台 | `https://github.com/{org}/{repo}` | GitHub, GitLab, Bitbucket 等代码托管平台的 URL |
| Git 代码托管平台上的 raw 文件 | `https://github.com/{org}/{repo}/raw/{branch}/{path}` | GitHub, GitLab, Bitbucket 等代码托管平台的 raw 文件下载 URL |

**MATLAB / Simulink 联合工程**

| 类型 | 扩展名 | 说明 |
|------|--------|------|
| Simulink 模型 | `.slx`, `.mdl` | SLX 直接读取 ZIP 内系统 XML，MDL 读取旧版文本结构。每个子系统生成独立的 JSON 页面，按实际 XML 标注普通、使能、触发、函数调用、可变、动作、迭代、复位、消息和事件函数类型；子系统按目录嵌套 |
| Simulink 数据字典 | `.sldd` | 提取条目名称、对象类型、维度、数据类型、值/条件和字典引用 |
| MATLAB 数据 | `.mat` | 通过 SciPy 读取 v5/v7 数组元数据和有界预览，v7.3 通过 HDF5/h5py 读取；不执行对象；读不了（没装 h5py、HDF5 损坏）时保留原件并给出警告，不再整份失败 |
| Live Script / 代码 | `.mlx`, `.m` | MLX 提取正文、标题和代码，M 文件保留完整源码并识别函数声明 |
| 物理建模 | Simscape `.ssc`, `.sscp` | SSC 保留组件、守恒节点、物理信号和方程原文；受保护的 SSCP 只保留原文件与边界说明。SLX 中 `ConnectionPort`、`PMIOPort` / `lconn` / `rconn` 作为无向守恒网络节点，不混入普通输入输出；有向物理信号由 SSC 的 `inputs` / `outputs` 表达 |
| App、图形与部署包 | `.mlapp`, `.fig`, `.mlappinstall`, `.mltbx`, `.jar`, `.ctf` | MLAPP 拆成三个产物，都放在 `<名>.mlapp/` 下：`<名>.mlapp.m`（`matlab/document.xml` 里的 classdef 源码）、`<名>.mlapp.json`（`appdesigner/appModel.mat` 里的组件树、属性与分组，直接读 MCOS 工作区而不是走通用 MAT 导出，父子关系取自对象表里每个组件的 `SerializableChildren` 属性（不再按控件位置推断，菜单、Tab、按钮组这类嵌套与 App 里一致））、`<名>.mlapp.png`（保存时的 `metadata/appScreenshot.png`）；FIG 从 MAT v5、v7.3（HDF5）或 R2014b 之后的 MCOS 载荷读出图形类型、坐标轴、数据与标注，极坐标轴与地理轴另标 `axis_type`，图型按轴判成极坐标图、地理图，不混作线图，解析后只留 `<名>.fig.json`（序列数值直接内联在这一个 JSON 里）；已解包解析的 App、FIG 不再保留源文件，`.mlappinstall` 安装包只保留原件，不展开，用途由 L0/L1 判断；`.mltbx` 工具箱包的 `fsroot` 成员按语义展开（源码、界面、模型与 FMU 接口进 `members/`），二进制与嵌套包容器只在清单里记名；`.jar`、`.ctf` 里没有可读成员，原件直接作为资源保留，另附清单（成员名、类型、大小，JAR 另含 Manifest 与类清单）供 L0/L1 描述 |
| 工程、需求与测试 | `.prj`, `.mlproj`, `.slreqx`, `.slmx`, `.mldatx`, `.sltx` | 提取容器清单与 XML 文本；`.mldatx` 按成员类型分支读：Simulink Test 容器出 `tests.json`（套件、用例、输入、判据与结果），Simulation Data Inspector 会话出 `session.json`（运行设置、模型、版本、求解器、时间跨度、检查过的信号与所在模块、子图范围，采样数据是 Parquet 分块，只计数不解码），两者都不是的只留成员清单，用途交给 L0/L1；需求集与测试文件只留解析出的需求、链接和结果；`.mlproj` 工程归档按清单里的相对路径与工程比对，工程里已有同名同内容的成员不再存一份，只有工程缺的成员才展开；`.sltx` 模板的 `fsroot` 成员逐个按自身格式解析到 `members/` 下（模型出系统 JSON、字典出条目、脚本存源码），成员全部展开后不再保存归档字节，有成员读不出时只把失败成员记进清单、不保留原件；不执行工程任务、需求链接或测试 |
| 独立 Stateflow / FMU / TLC | `.sfx`, `.fmu`, `.tlc` | SFX 与 FMU 提取 XML/清单，FMU 的 `modelDescription.xml` 用于接口检索；TLC 保留文本源码，不运行测试、协同仿真或代码生成 |
| 受保护模型、缓存与备份 | `.slxp`, `.mdlp`, `.slxc`, `.autosave` | 保存原文件、可验证元数据和明确的不可读边界；SLXP 另提取可见容器清单，不伪造模型结构 |
| MEX 与编辑器备份 | `.mexa64`, `.mexw64`, `.mexmaci64`, `.mexmaca64`, `.asv` | MEX 按平台二进制保存为单个文件，不反汇编或执行；ASV 是编辑器自动备份，与工程内源码重复，直接排除不入库 |
| MATLAB P-code | `.p` | 只保留原始文件，不另写说明；用途由 L0/L1 判断，可参与依赖编译，但不伪造内部逻辑 |
| 工程内表格 | `.xlsx` | 不归工程解析器：Excel、Python 脚本、图片这类非 MATLAB 专有格式按 OpenViking 的默认管线处理（`.xlsx` 由 anydoc 转 Markdown），只有工程自己的格式才按本节规则解析 |

MATLAB 本体的结构也不只按后缀处理：M 文件会区分脚本、函数和 `classdef`，识别 `+package` 命名空间、`@Class` 方法目录、继承声明和 `%%` 代码节；Live Script、App、FIG、MAT、P-code 与 MEX 分别走上述格式路径。Simulink 侧保留 Model Reference、库链接、Mask、Variant Subsystem 与 Variant Source/Sink 实例参数，Stateflow 单独生成状态/转移页，Simscape 使用守恒网络语义。

MATLAB 支持是显式开关，装好 `openviking[matlab]` 后导入时加 `--args matlab:true`，例如 `ov add-resource ./tests/parse/parsers/matlab_mini/project --args matlab:true --to viking://resources/matlab-mini --wait`；不带这个参数时目录按普通目录导入，`.slx`、`.mlx`、`.mat`、`.m` 等后缀不会触发 MATLAB 解析器（单文件导入同样要带这个参数）。代码不会自行判断一个目录是不是 MATLAB 工程。只有内容不能完整解析的文件才按原始字节保存：纯文本源码与配置、加密或受保护容器、原生二进制、只生成清单的安装包，以及解码是尽力而为的测量数据文件。内容能被解析的容器（`.slx`、`.mdl`、`.sldd`、`.sfx`、`.mat`、`.mlx`、`.fig`、`.mlapp`、`.mldatx`、`.slreqx`、`.slmx`）只保留解析产物，源的字节数与 SHA-256 记在解析元数据里；解析时报告有内容展不开（MAT 里的 HDF5 引用数组、MAT v7.3 读不了、FIG 里被摘要的大数组、测试文件里的非 XML 成员、SDI 会话里的 Parquet 采样分块），原件会一并保留，`original_preserved` 标明属于哪种情况。生成的 Markdown 文件名包含源扩展名，避免同名 `.m`、`.mat` 等文件互相覆盖。带 `matlab:true` 的目录导入会像 `.gitignore` 一样跳过派生文件：`slprj/`、`sfprj/`、`<model>_*_rtw/`、`*.slxc`、`*.autosave` 不入库，`codegen/` 和 `*.asv` 同样跳过。默认缓存和代码生成目录跟着 MATLAB 当前工作文件夹（`pwd`）走，可能出现在工程任意层级，所以按目录名在整棵树里匹配，而不是只看模型所在目录；如果工程用 `Simulink.fileGenControl` 改了 `CacheFolder`/`CodeGenFolder`，解析器会静态读取工程 `.m` 脚本里的设置并按该目录名排除，不需要安装 MATLAB，无法求值的表达式（`getenv`、`tempdir`）仍按默认目录处理。加密格式 `.p`/`.slxp`/`.mdlp`/`.sscp` 不跳过，仍按边界页导入。API 也可通过 `args.language` 显式指定；模型中的信号名、变量名、参数标识符和枚举值保持原文。Stateflow 的每个 chart 生成在它所属块所在的目录里，文件名是 `<块名>.stateflow.<源后缀>.json`（独立 `.sfx` 则是 `stateflow.json`），子系统页的 `stateflow` 数组按自己的目录给出相对路径：先标注 chart 类型（状态图、状态转移表、真值表、MATLAB 函数）、动作语言（MATLAB 或 C，缺省记未声明）和并行、采样周期、Moore/Mealy、变体、应用等设置。状态按画布层级递归嵌套，子状态、孙状态在所属状态里逐层展开，同名状态用路径区分；有并行分解、分组框、历史结点、原子子图及其端口、绑定 Simulink 子系统或动作子系统的状态都带对应标记，entry/during/exit/on/bind 动作分开写。转移写在它所属的状态里，拆成注释、事件、条件、条件动作、转移动作和执行顺序，进入历史结点的转移写明恢复哪个状态的子状态，状态之间由 junction 分流的转移写成从源状态经由该 junction 的条件与动作到达目标的整条路径。状态之间的流程图（图形函数、chart 里的流程图、挂在状态上的流程）不逐段输出 junction，而是写成 `flow`：一段代码、一个 `cases` 分支列表（按尝试顺序，最后一个没有条件的即 else），分支里的后续步骤放在 `then` 里，跳回前面分支的标 `loop`，进入某个状态的写 `to`；流程图里没有状态变化的地方因此看不出 junction，只剩 if/elseif/else、switch/case 和循环这些真正要读的结构。函数区分 MATLAB（完整函数体）、Simulink（被调块路径与签名）、图形函数（内部流程图）和真值表（条件、判据、动作三张表，外加由表生成的 MATLAB 代码），并给出签名、输入输出和它 notify 的事件。事件、数据（作用域、类型、维度、初值、取值范围、记录标记）与消息（队列长度、溢出策略）以及注释框放在各自所在的容器里。Stateflow 把标签存成富文本时（一整段 HTML，带字体、字号、颜色），标签只取其中的文字，按段落折行，排版信息不进名字也不进正文。JSON 开头的 `summary` 给出状态、函数、注释、转移、事件、数据、消息的条数，其中转移只数状态到状态的转移：一条在 junction 上分流的转移按它最终到达的状态各计一次，流程图里的步骤不算转移，进出原子子图端口的也不算，所以各 chart 的转移数可以横向比。画布上本来没有名字的组件用英文序号兜底，例如 `unnamed state 1`、`truth table 1`、`Run port 1`，端口在所属组件内按顺序编号，junction 一律不编号。输出里不含 SSID、chart id 这类只供机器索引的标识。覆盖范围以官方示例语料 StateflowExamples（211 个模型、276 个 chart）为准，语料里出现的每种组件都有对应字段。该语料不在本仓库里，`tests/parse/parsers/matlab_mini` 只有一份自制的单模型、单子系统、单转移小样例，仓库内测试默认跳过依赖官方语料的用例。P-code 仍需专门解析器，当前不声称已理解

Simulink 系统页的 JSON 超过 16 MiB 时，原页面路径保存索引，并在 `parts` 里列出拆分后的块和连线页面。读取相对于索引页的这些路径即可获得完整的块和连线。子系统和 Stateflow 的链接仍在索引页。无法按完整记录拆分的系统仍走现有的导入大小检查。

超大的 Stateflow 图也保留原 JSON 路径。图、状态或函数上的 `parts` 列出拆出的数组名称及同目录的 JSON 页面，按顺序读取即可拿到完整记录。独立的 `.sfx` 文件同样适用。

添加 `matlab-simulink` 示例 Skill 后，可运行 `ov compile --from viking://resources/DRLHevIps5_4 --to viking://resources/DRLHevIps5_4-patterns --skill viking://agent/skills/matlab-simulink`，按滤波、故障编码、模式控制和能量管理等有证据的模式编译。动态仿真结果不在确定性解析的范围内。

**媒体类**

| 类型 | 资源名 | 说明 |
|------|--------|------|
| 图片 | `*.jpg`, `*.jpeg`, `*.png`, `*.gif` ... | 多种图片格式，通过 VLM 生成描述（实验特性） |
| 视频 | `*.mp4`, `*.avi`, `*.mov` ... | 保存原文件；可选 VLM 内容理解需要兼容的媒体配置 |
| 音频 | `*.mp3`, `*.wav`, `*.m4a` ... | 保存原文件；可选 VLM 内容理解需要兼容的媒体配置 |

音视频解析器负责校验并保存原文件。内容理解在后续语义处理阶段执行，默认关闭（`vlm.media.enabled=false`），需启用兼容的供应商和模型；理解支持的格式与大小限制和导入格式不同。这不代表内置了 Whisper 转写或本地关键帧提取流程。详见[音视频配置](../guides/01-configuration.md)。

**云文档类**

| 类型 | 说明 |
|------|------|
| 飞书/Lark | URL 方式，支持 doc/docx、wiki、sheets、bitable、mindnote/mindnotes、slides、Drive 文件和目录集。Wiki 默认仅导入入口文档，设置 `args.feishu_recursive=true` 可递归导入子节点。默认使用 FEISHU_APP_ID 和 FEISHU_APP_SECRET 应用凭证；用户 token 导入可传 `args.feishu_access_token`，用户 token watch 还需传 `args.feishu_refresh_token`，并可选传入 `args.feishu_app_id` / `args.feishu_app_secret`。Mindnote 及 Wiki 中的 Mindnote 要求本次使用的 token 具备 `mindnote:node:read` |

**网页类（递归网页爬虫）**

| 类型 | 资源名 | 说明 |
|------|--------|------|
| 单页 / 递归抓取 | `https://host/path` | 默认仅抓入口页；设置 `args.depth > 0` 后，沿同域链接 BFS 递归展开，`args.max_pages` 只限制最多收集的页面数。每页用 trafilatura 抽成 Markdown。可选 `args`：`depth`、`max_pages`、`include_paths`、`exclude_paths`、`allow_external_links`、`skip_download_links`。页面中发现的下载链接默认跳过（`skip_download_links=true`），避免导入 `llms.txt` 等 sidecar 文件造成重复；设为 `false` 时会下载同域文件链接，并计入 `max_pages`。`include_paths`/`exclude_paths` 按**路径前缀**匹配（例如 `/docs/` 仅匹配以 `/docs/` 开头的路径，不会误命中 `/blog/docs-tips`）。|

> 路由说明：`https://host/sitemap.xml`、`https://host/feed.xml`、`*.atom` 等站点索引 URL，以及显式 `args.site=true`，使用下表的站点导入流程；`https://github.com/{org}/{repo}` 等 Git 托管平台 URL 使用上文的代码导入流程。

**网站类（sitemap / RSS / Atom 整站导入）**

| 类型 | 资源名 | 说明 |
|------|--------|------|
| 站点地图 Sitemap | `https://host/sitemap.xml`、`https://host/sitemap-index.xml` | 解析 sitemap，在配置限制内将列出的页面抓取为一棵资源树（每页一个子节点），支持嵌套 `<sitemapindex>` 递归。整站只生成一个资源，落在 `viking://resources/<host>`。 |
| RSS / Atom 订阅源 | `https://host/rss.xml`、`https://host/atom.xml`、`https://host/feed` | 解析 RSS 2.0 / Atom，逐条把文章正文抓成树节点（feed 内含全文则直接使用，省一次抓取）。 |
| 整站自动发现 | `https://host` + `args.site=true` | 对裸域名/普通页面强制整站导入：自动通过 robots.txt、HTML `<link rel="alternate">` autodiscovery、常见路径发现 sitemap/RSS，再整站抓取。 |

抓取**有界、非递归**（不会超出所列页面继续爬），受 `parsers.webfeed` 配置约束（`max_pages`、`max_concurrency`、`politeness_delay`、`same_host_only`、`respect_robots`、`max_depth`），默认遵守 robots.txt（`respect_robots=true`）。对 sitemap/feed URL 设置 `watch_interval` 可定时刷新列表中的页面：每次运行自动纳入新增页面、移除已删除页面。添加单个首页（未带 `args.site`）时，响应可能提示可使用站点导入，但不会因此自动抓取全站。

### 资源处理流程

资源添加经过以下处理阶段：

```
源输入 → 解析 → 资源树构建 → 持久化 → 语义处理
  ↓        ↓         ↓          ↓          ↓
URL/文件  Parser  TreeBuilder  AGFS    Summarizer/Vector
```

#### 路由与等待

OpenViking 先检查来源和请求参数是否满足 Connector 接入条件。Connector 在标准流水线之外完成导入。其余请求中，[`parser_api`](../guides/01-configuration.md#parser-api) 选中的格式交给外部 Understanding 解析，剩余格式使用内置 Parser。外部解析只替换 Parse 阶段，结果仍进入 TreeBuilder 和后续存储、语义处理。已经由 Accessor 归一化为 Markdown 的飞书文档跳过外部解析。

Connector 要求精确的 `to` 目标，不支持 `wait=true`。`tos://` 来源不能回退到内置 Accessor。Git 未命中 Connector 时可以回退，但携带 Connector 专用凭证时禁止回退。对于支持等待的标准流水线请求，`wait=true` 只等待本次导入的工作，不等待全局队列中的无关任务；HTTP 请求超时不代表导入已取消。

#### 阶段 1：源解析 (Parse)
- 使用 `UnifiedResourceProcessor` 根据资源类型解析内容
- 支持多种格式：文档（PDF/Markdown/Word）、表格（Excel/PPT）、代码、媒体文件等
- 解析结果写入临时 VikingFS 目录
- 媒体解析器校验并保存原文件；启用相应配置后，在语义处理阶段调用 VLM 生成描述

#### 阶段 2：资源树构建 (TreeBuilder)
- `TreeBuilder.finalize_from_temp()` 扫描临时目录结构
- 构建资源树节点，处理 URI 冲突（自动重命名）
- 建立目录与资源的关联关系

#### 阶段 3：持久化存储 (Persist)
- 检查目标 URI 是否已存在
- 新资源：移动临时文件到正式 AGFS 位置
- 已存在资源：保留临时树用于后续差异比较
- 获取生命周期锁防止并发修改
- 清理临时目录

#### 阶段 4：语义处理 (Semantic Processing)
- **摘要生成**：`Summarizer` 生成 L0（摘要）和 L1（概述）
- **向量索引**：将内容向量化用于语义搜索
- 通过 `SemanticQueue` 异步处理，使用返回的 `task_id` 查询完成状态

#### 非等待 Git 仓库导入
- 对 Git 仓库来源使用 `wait=false` 时，OpenViking 会先校验仓库、解析目标 URI、预占最终 `root_uri`，然后在 clone/parse/finalize 完成前返回。
- 立即响应包含 `status`、`root_uri` 和 `task_id`；抓取、解析、finalize 以及队列等待会在持久化后台任务中继续执行。
- 可通过 `GET /api/v1/tasks/{task_id}` 查询任务状态。Git 资源导入任务的阶段包括 `queued`、`fetching`、`parsing`、`finalizing`、`processing_queue`。
- 外部 Understanding 导入也可能在解析完成前返回：飞书直达路径提交 URL；HTTP 文件路径先识别类型并上传文件，再将外部响应交给后台处理。通过返回的 `task_id` 查询进度；飞书直达导入可能要等解析标题确定后才有 `root_uri`。
- 使用内置 Parser 的普通导入在 `wait=false` 时仍会先完成抓取、解析和 finalize，再返回响应；其 `task_id` 跟踪剩余的语义和 embedding 工作。

### 资源的增量更新

资源增量更新通过**监控任务 (Watch Task)** 机制实现：

#### 监控任务创建
- 调用 `add_resource` 时，为 URL、sitemap、RSS 等可重新读取的来源设置 `watch_interval > 0`（单位：分钟），即可创建监控任务
- `temp_file_id` 引用的上传内容是一次性快照，不能创建监控任务。Python HTTP SDK 也会将本地文件/目录上传为快照，因此本地路径不能与 `watch_interval > 0` 组合使用；本地来源变化后请重新添加
- 可指定 `to` 参数确定目标 URI；未指定时，系统会使用本次导入返回的 `root_uri` 作为监控目标
- 把监控对象设为 sitemap/RSS/Atom URL，可定时同步列表中的页面：每次刷新重新读取 feed 并重建资源树，新发布的页面自动入库、已删除的页面自动移除
- `WatchManager` 负责任务持久化存储
- 支持多租户权限控制（ROOT/ADMIN/USER 权限分级）

#### 目标占用规则

- 同一账户内，原生 Watch 独占解析后的目标，暂停后仍然占用。新建原生 Watch 要求目标未被占用，Connector Watch 也不能与原生 Watch 共享目标。
- 多个 Connector Watch 可以共享目标。重复导入相同来源和目标会创建新的独立 Watch，不会更新或恢复已有任务；同一来源导入不同目标也会创建独立 Watch。
- Connector Watch 在首次导入前创建，调度器会等待首次导入记录结果后再执行定时任务。

#### 任务调度执行
- `WatchScheduler` 每 60 秒检查到期任务
- 默认并发控制，避免重复执行
- 到期任务自动重新调用 `add_resource` 处理
- 更新任务的最后执行时间和下次执行时间

#### 任务管理操作
- **创建**：`watch_interval > 0` 时按上述目标占用规则创建新任务；不兼容的占用返回 `409 Conflict`。
- **更新或恢复**：通过 `PATCH /api/v1/watches/{task_id}` 修改参数或设置 `is_active: true`；重新导入不会更新或恢复已有任务。
- **暂停或删除**：通过 `PATCH /api/v1/watches/{task_id}` 设置 `is_active: false` 暂停任务，或通过 `DELETE /api/v1/watches/{task_id}` 删除任务以释放目标。原生导入显式指定 `to` 且 `watch_interval <= 0` 时，会暂停该目标上唯一可访问的 Watch；存在多个可访问的 Watch 时返回 `409 Conflict`。一次性 Connector 导入不影响已有 Watch。
- **查询**：通过任务 ID 查询；目标 URI 仅在对应唯一可访问的 Watch 时可用于定位。存在多个可访问的 Watch 时，按 URI 查询返回 `409 Conflict`，需通过 `task_id` 查询、更新或删除指定任务。

## API 参考

### add_resource

向知识库添加资源，支持本地文件/目录、URL 等多种来源。通过 `temp_file_id` 引用的上传内容是一次性快照，因此不能与 `watch_interval > 0` 组合使用。

#### 1. API 实现介绍

此接口是资源管理的核心入口，支持多种来源的资源添加，默认返回 `task_id` 供调用方查询处理状态。SDK 可直接处理本地文件/目录、URL 等来源；直接 HTTP 调用只通过 `path` 接受远程 URL，或通过 `temp_file_id` 引用先上传的本地文件。

**处理流程**：
1. 识别并校验资源来源（URL 或上传的临时文件）
2. 解析目标 URI
3. 调用对应格式 Parser；`args.parse_mode` 控制转换后的 Markdown 正文是否允许拆分
4. 构建目录树并写入 AGFS
5. 按 `processing_mode` 执行入库后的处理：`semantic_and_vectors` 生成语义产物和向量；`vectors_only` 跳过语义理解，只提交文件向量化
6. 默认返回 `task_id`；调用方通过任务 API 确认处理完成
7. 如果 `reason` 非空，将其追加到固定的资源 reason session 并 commit，复用常规记忆抽取链路，让合适的用户记忆引用该资源 URI
8. 如指定 `--watch-interval`，设置定时更新任务

**代码入口**：
- `sdk/python/openviking_sdk/client.py:AsyncHTTPClient.add_resource` - Python SDK 入口
- `openviking/server/routers/resources.py:add_resource` - HTTP 路由
- `openviking/service/resource_service.py` - 核心服务实现
- `crates/ov_cli/src/handlers.rs:handle_add_resource` - CLI 处理

#### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| path | string | 否 | - | 远程资源 URL（HTTP/HTTPS/Git）。与 `temp_file_id` 二选一 |
| temp_file_id | string | 否 | - | 临时上传文件 ID。与 `path` 二选一 |
| to | string | 否 | - | 本次导入的最终保存位置。目标已存在时会覆盖该目标；与 `parent` 互斥 |
| parent | string | 否 | - | 父级 Viking URI（资源放入此目录下）。与 `to` 互斥 |
| create_parent | bool | 否 | False | 如果父目录不存在，自动创建父目录（服务端标志） |
| add_type | string | 否 | None | 显式指定 Connector 类型；要求同时传 `path` 和精确的 `to`，不能与 `parent` 或 `temp_file_id` 组合 |
| source_name | string | 否 | None | 来源显示名；上传文件省略时使用原始文件名 |
| reason | string | 否 | "" | 添加资源的原因；非空时会随资源 URI 进入常规 session 记忆抽取链路，并在生成的记忆中记录资源引用 |
| instruction | string | 否 | "" | 语义提取的处理指令（实验特性） |
| wait | bool | 否 | False | 是否等待语义处理和向量化完成才返回 |
| timeout | float | 否 | None | 已废弃：仅为兼容旧请求保留，传入值会被忽略；HTTP 超时使用客户端配置 |
| strict | bool | 否 | False | 严格扫描/解析；false 仅首次原生导入可部分成功，更新不完整始终失败 |
| ignore_dirs | string | 否 | None | 要忽略的目录名（逗号分隔） |
| include | string | 否 | None | 包含的文件模式（glob） |
| exclude | string | 否 | None | 排除的文件模式（glob） |
| directly_upload_media | bool | 否 | True | 是否直接上传媒体文件 |
| preserve_structure | bool | 否 | None | 是否保留目录结构 |
| args | object | 否 | `{}` | 传给 Parser/Accessor 的参数，详见下文。核心请求字段不能放入 `args`，下文列出的 Connector 专用选项除外。 |
| watch_interval | float | 否 | 0 | 定时更新间隔（分钟）。>0 按目标占用规则为可重新读取的来源创建新 Watch；通过 `temp_file_id` 上传的一次性快照不能创建 Watch。≤0 不创建 Watch：原生导入显式指定 `to` 时暂停唯一可访问的任务（存在歧义时返回 409），Connector 导入不影响已有 Watch。显式 `to` 优先，否则绑定本次导入的 `root_uri`。 |
| is_active | bool | 否 | True | Watch 初始调度状态。设为 `false` 时要求 `watch_interval > 0`，并在 `to`、`parent` 中二选一。`parent` 支持原生飞书 URL 和 Git 导入；Connector 仍要求精确的 `to`。首次导入仍执行一次，随后保持暂停 |
| processing_mode | string | 否 | `semantic_and_vectors` | 入库后的处理模式。`semantic_and_vectors` 是默认流程：生成语义产物（`.abstract.md`、`.overview.md`）并生成向量。`vectors_only` 跳过语义理解/VLM 总结，只对当前资源文件生成向量 |
| tags | string[] | 否 | None | 导入时写入向量检索记录的显式检索标签，格式必须是 `k=v`，例如 `["team=search", "env=test"]`。搜索接口可用同名 `tags` 参数过滤召回 |
| tag_mode | string | 否 | `"replace"` | 标签写入模式：`replace` 覆盖、`append` 按 key 合并、`clear` 清空。`clear` 不要求传 `tags`；`replace` 配合空数组不会修改已有标签。导入时标签会随本次生成的每条向量记录写入；不会在完成后额外调用 `set_tags`，响应也不返回 `tags_result` |
| acl | object | 否 | None | 设置最终导入根节点的直接 ACL，要求 manage；省略时保留已有权限。见 [ACL API](12-acl.md)。 |
| telemetry | TelemetryRequest | 否 | False | 是否返回遥测数据 |

**来源专用参数 `args`**

- 原生 HTTPS Git 导入和 Watch 可通过 `args.auth_config={"username":"oauth2","token":"..."}` 在 TLS 上传递 HTTP Basic 凭据；`username` 默认为 `oauth2`。Git 的 `branch` 或 `commit` 仍放在 `args` 顶层。
- 通过 HTTP(S) URL 导入私有 TOS 对象时，二选一传入非空字符串：`args.tos_signature`（映射为 `X-Tos-Signature`）或 `args.tos_access`（映射为 `X-Tos-Access`）。TOS 凭证只用于当前 HEAD/GET 抓取；资源会先保存为快照，凭证不会写入资源元数据或队列任务。
- `args.parse_mode` 支持 `default`（保持现有拆分行为）和 `no_split`（正常解析并将每个源文档正文保存为一个 Markdown 文件）。
- `args.site=true/false` 强制/禁用整站（sitemap/RSS）导入，`args.max_pages` 等可覆盖 `webfeed` 配置；递归网页爬虫支持 `args.depth`、`args.max_pages`、`args.include_paths`、`args.exclude_paths`、`args.allow_external_links`、`args.skip_download_links`。
- 飞书用户 token 导入传 `args.feishu_access_token`。
- `path`、`to`、`watch_interval`、`include` 等 `add_resource` 核心字段不能放入 `args`。原生导入也拒绝 `args.exclude`；TOS Connector 导入允许它与 `args.tos_prefix` 一起使用。

**补充说明**：
- `to` 和 `parent` 不能同时使用。`to` 是最终保存位置：目标不存在就创建，目标已存在就覆盖该目标；如果目标是目录，目录里本次导入没有生成的旧文件或子目录会被删除。`parent` 是保存目录，适合向已有目录追加新资源；父目录不存在时使用 `create_parent=true` 或 CLI 的 `--parent-auto-create`。当导入后的 `root_uri` 与 `to` 相同时，语义与向量处理会复用未变化内容，只处理变化部分。
- 创建新资源要求目标父目录可写；显式更新已有 `to` 要求该目标可写。权限校验在任务入队前完成。自动命名按实际 URI 占用判断，即使同名资源不可读也会选择 `_1`、`_2` 等后缀，而不会尝试覆盖。
- `wait=false` 时，原生导入入队后返回 `status=success`，Connector 导入返回 `status=accepted`。两者都不表示后台处理已经完成；最终状态以对应 `task_id` 为准。
- 如果同时省略 `to` 和 `parent`，服务端会先尝试使用当前用户的 `add_targets.resource_uri` 覆盖配置，再使用 `server.user_config_defaults.add_targets.resource_uri`。两者都没有配置时，保持旧的目标解析行为。
- 资源目标可以使用公共 `viking://resources/...`、家目录别名 `viking://~/resources/...`、显式用户 `viking://user/{user_id}/resources/...`，或 peer 级 `viking://user/{user_id}/peers/{peer_id}/resources/...`。家目录别名会按请求身份展开为 canonical 路径；无 uid 的写法 `viking://user/resources/...` 会被拒绝，并提示改用 `viking://~/resources/...`。
- `user_id` 和 `peer_id` 路径片段必须是安全的单段标识，例如 `alice` 或 `web-visitor-alice`。包含路径分隔符、`.`、`..`、`:` 或 `+` 的值会被拒绝。
- `path` 和 `temp_file_id` 不能同时指定，上传本地文件需要先通过 [temp_upload](#temp-upload) 上传获取 `temp_file_id`，在 SDK 和 CLI 中已经封装好。
- `tags` 会在资源解析后、向量记录写入时同步写入底层向量库。`add_resource(tags=...)` 不返回 `tags_result`；需要验证时，可在 `/api/v1/search/find` 或 `/api/v1/search/search` 中传相同 `tags` 过滤召回。
- 只有 Git 仓库来源在 `wait=false` 时使用完整后台导入；OpenViking 会先完成仓库 preflight 和目标规划，再返回 `task_id`。
- 原生 HTTPS Git 的 `args.auth_config` 在 `watch_interval <= 0` 时只用于本次请求；当 `watch_interval > 0` 时，OpenViking 会把与仓库 URL 绑定的 username/token 保存到 Watch 私有鉴权状态，并只在后续 Git 拉取时恢复使用。凭据不会进入普通持久队列，也不会出现在 Watch API/MCP/CLI 返回中。Git PAT 没有通用刷新流程，过期或撤销后需要重建 Watch 来更换 token。为兼容已有用法，系统仍接受 `https://user:token@host/repo.git` 形式的 URL 内嵌凭据并原样传递；由于该 URL 同时也是资源来源标识，它可能被记录到进程参数、日志、队列、资源元数据和 Watch 状态中。新接入建议使用 `args.auth_config`。`args.auth_config` 的明文 HTTP 鉴权和带鉴权重定向仍会被拒绝。
- token 会放在 HTTPS 请求体中传输。生产环境应保持诊断请求体 dump 关闭；显式启用该功能可能记录秘密。
- `reason` 触发的记忆生成复用 `session.commit` 的抽取链路，只使用 `reason`、资源 URI、可用的资源名称和目录摘要，不会读取或展开完整资源正文；系统会写入 `entities`、`events`、`preferences` 等已有记忆类型，不创建独立的资源记忆目录。
- 删除资源后，已生成的记忆内容及其资源引用会保留。
- 其他来源在 `wait=false` 时会在响应前完成来源解析、目标解析和 AGFS 写入，仅 semantic 与 embedding 队列继续异步处理。
- `processing_mode=vectors_only` 不调用 VLM 语义理解阶段，也不会生成或刷新 `.abstract.md` / `.overview.md`。对已存在目标，它会保留旧的语义产物和旧的语义向量；仍会更新资源树，在 `build_index=true` 时向量化当前非隐藏文件，并清理由本次刷新删除的文件 detail 向量。
- `processing_mode` 只属于 `add_resource`。管理员维护已有数据时，`reindex` API/CLI 仍使用 `mode`（`vectors_only`、`semantic_and_vectors`）。
- `watch_interval > 0` 时，如果指定了 `to`，监控任务绑定该目标；如果未指定 `to`，监控任务绑定本次导入返回的 `root_uri`。如果无法得到稳定 `root_uri`，请求会报错并要求显式传 `to`。
- Connector 导入设置 `is_active=false` 时会在提交前创建暂停状态的 Watch；原生飞书和 Git 导入会通过资源队列透传 `is_active`，解析出最终资源 URI 后再创建 Watch。两种情况下首次导入均执行一次，周期调度保持关闭。
- 飞书/Lark 应用 token 导入不传 `args.feishu_access_token`。OpenViking 保持原有应用凭证流程，由 SDK 使用 `app_id` 和 `app_secret` 自动获取 app/tenant token。该模式支持一次性导入和 `watch_interval > 0`。
- Wiki 导入先解析底层对象类型，再决定处理方式。Wiki 指向的普通文件先下载，再按文件格式解析。原生 Slides（`/slides/{token}` 或指向 Slides 的 Wiki）先导出为 PPTX，再使用配置的原生或 Understanding 后端解析；递归 Wiki 和云盘目录中的 Slides 同样适用。调用身份需具备导出/下载权限，仅能读取 Wiki 元数据并不足够。Slides 导出超时为 120 秒。 普通文件和 Slides 导出文件均分块下载，超过 `args.feishu_max_download_bytes` 即停止（默认每次导入 1 GiB，目录导入由所有成员共享额度）。
- 飞书/Lark Mindnote URL 支持 `/mindnote/{token}` 和 `/mindnotes/{token}`；Wiki URL 若解析为 `obj_type=mindnote` 也走同一读取流程。Mindnote 使用与其他飞书导入一致的认证选择：传入 `args.feishu_access_token` 时使用用户 token，否则回退到配置的 app/tenant token。本次使用的 token 需具备 `mindnote:node:read`。
- Mindnote 节点图片通过飞书 Drive 素材接口下载，并沿用本次 Mindnote 导入的 token 类型。用户 token 导入会向媒体下载透传用户 token；app-token 导入使用配置的应用凭证。本次使用的 token 需具备 `docs:document.media:download`。媒体下载不可用时，正文仍会成功导入并保留原始图片引用。
- 飞书/Lark 一次性用户 token 导入通过 `args={"feishu_access_token": "u-..."}` 传入，且 `watch_interval <= 0`。OpenViking 只在本次导入使用该用户 token，不保存。
- 飞书/Lark 用户 token watch 通过 `args={"feishu_access_token": "u-...", "feishu_refresh_token": "r-..."}` 传入，且 `watch_interval > 0`。还可同时传入 `feishu_app_id` 和 `feishu_app_secret`；OpenViking 会将其保存在 watch task 私有状态中，并用于刷新该 watch 的用户 token。
- 请求未传应用凭证时，用户 token watch 回退使用 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`，或 `ov.conf` 中的 `feishu.app_id` 和 `feishu.app_secret`。飞书 refresh token 绑定签发它的应用，因此实际使用的应用凭证必须与传入的用户 token 匹配。
- Watch task 的 token 状态和请求传入的应用凭证保存在内部控制文件 `viking://resources/.watch_tasks.json` 中，不会出现在 watch API/MCP/CLI 返回里。若启用了 VikingFS 文件加密，该控制文件会静态加密；否则服务端控制文件中会包含这些明文私有状态。
- 本地目录输入会遵循 `.gitignore`（根目录和子目录，标准 Git 语义）；`ignore_dirs`、`include`、`exclude` 会在此基础上进一步过滤。
- 首次非严格原生目录导入仅在至少一个入选文件成功时允许部分成功：失败文件写入 `meta.failed_files`，成功文件正常提交。嵌套 ZIP 的叶子失败使用 `bundle.zip/path/to/file` 形式的归档限定路径，并保留远端任务 ID。如果没有任何文件成功，或筛选后没有可处理文件，任务会失败且不会保留空资源目录。
- `args.parse_mode=no_split` 仍调用正常的格式 Parser。PDF、Word、PowerPoint、HTML 等受支持文档会转换为 Markdown，但跳过按标题、段落和长度拆分。目录导入会对每个受支持文档分别应用该规则，并继续遵循 `.gitignore`、筛选参数和 `preserve_structure`。该模式下，配置为走 Understanding 的目录文件会回退到对应的原生 Parser；没有原生解析能力的文件会写入 `meta.failed_files`，但不会阻止其他入选文件成功导入。
- 对单文件输入使用 `no_split` 时，如果解析结果恰好只有一个可见文件且未指定 `to`，该文件会直接放到解析出的父目录下（例如 `guide.md` 写入 `viking://resources/guide.md`），不会创建同名上层目录，也不会生成目录级 `.abstract.md` / `.overview.md`。如果解析结果还包含图片等其他可见文件，则保留上层目录。显式指定的 `to` 始终作为最终 URI 原样保留。
- `no_split` 只改变 Markdown 正文的存储布局，不改变语义处理、文件向量化和内部 embedding 分块。Markdown 相对链接会按同一个 no-split 输出布局解析，不会再指向仅拆分模式存在的路径。该模式下不会为目录文件调用 Understanding。
- 如果要直接创建或更新纯文本内容，请使用 [content/write](12-content.md#write)，不要使用 `add_resource`。资源导入和内容写入后都会自动刷新语义与 embedding。

#### 3. 使用示例

##### 非严格首次导入

仅对新目标的首次原生导入，`strict=false`（默认）允许部分文档失败时提交成功部分，
返回 `status="partial"`、`import_complete=false`、`failed_files`。
`strict=true` 拒绝残缺首次导入；主动过滤和不支持格式沿用既有扫描语义，不新增策略参数。

**已有资源更新保持原规则：**存在实际读取/解析失败项时，即使 strict=false 也不提交
本轮成功部分，不删除、隔离或重建旧目录及索引；旧正文、标签、目标/子项 ACL 和祖先
摘要保持不变。完整更新走原流程。本次不提供源撤权后的自动旧数据清理。

首次判定针对最终目标 URI，在目标锁内核对：本次任务拥有新预约、目标无业务/摘要内容、
当前账户目标范围无残留索引/ACL。不查询已完成 Task 或 Watch 既往执行记录；
旧正文、元数据及索引/ACL 全部删除后，同 URI 可重新预约并部分导入。
旧空目录、文件已删但索引还在、上次部分成功后的补齐都属于更新；索引查询失败不放行，
build_index=false 同样检查。

认证失败、根节点不可访问、零成功文档仍失败。异步受理不等于导入完成，需要读取 Task。
Watch 首次部分成功不推进源 checkpoint；后续刷新属于更新，不完整就失败。
不承诺跨存储原子事务或回滚；委托 Connector 继续沿用既有外部处理行为。

```python
await client.add_resource(
    "https://example.feishu.cn/wiki/your_node",
    to="viking://resources/new-docs",
    options={"strict": False, "args": {"feishu_recursive": True},
             "watch_interval": 60},
)
```

CLI 默认非严格首次导入，--strict 要求完整；REST 用既有 strict 字段，MCP 默认非严格。

以下示例使用默认异步模式，不设置等待参数。提交后保存 `task_id`，通过 [任务 API](17-tasks.md) 查询状态；只有任务为 `completed` 时，才读取摘要或检索本次导入的内容。

**HTTP API**

```
POST /api/v1/resources
Content-Type: application/json
```

```bash
# 从 URL 添加资源
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.com/guide.md",
    "reason": "User guide documentation"
  }'

# 导入并定时同步 HTTPS 私有 Git 仓库
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://git.example.com/team/private-repo.git",
    "to": "viking://resources/private-repo",
    "watch_interval": 60,
    "args": {
      "branch": "main",
      "auth_config": {
        "username": "oauth2",
        "token": "replace-with-your-token"
      }
    }
  }'

# 添加资源但只生成向量，不走 VLM 语义理解
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.com/guide.md",
    "to": "viking://resources/guide",
    "processing_mode": "vectors_only"
  }'

# 递归抓取网页：从入口页沿同域链接展开，depth 控制层数，max_pages 限制页数
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://docs.openviking.ai/zh/getting-started/01-introduction",
    "args": { "depth": 1, "max_pages": 10 }
  }'

# 从本地文件添加（需先使用 temp_upload 上传）
TEMP_FILE_ID=$(
  curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-key" \
    -F "file=@./documents/guide.md" \
  | jq -r '.result.temp_file_id'
)

curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"to\": \"viking://resources/guide.md\",
    \"reason\": \"User guide\"
  }"

# 添加到当前用户私有资源根
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"parent\": \"viking://~/resources/docs\",
    \"create_parent\": true
  }"

# 导入时设置检索标签；标签随本次生成的向量记录写入，可用于 search/find 过滤
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"to\": \"viking://resources/tagged-guide.md\",
    \"tags\": [\"team=search\", \"env=test\"],
    \"tag_mode\": \"replace\"
  }"

# 使用一次性用户 access token 添加飞书文档
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.feishu.cn/docx/doc_token",
    "args": {
      "feishu_access_token": "u-..."
    }
  }'

# 添加飞书 Mindnote（也可传底层类型为 Mindnote 的 Wiki URL）
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.feishu.cn/mindnote/mindnote_token",
    "args": {
      "feishu_access_token": "u-..."
    }
  }'

# 使用用户 token 自动刷新添加飞书文档
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.feishu.cn/docx/doc_token",
    "to": "viking://resources/feishu/doc",
    "watch_interval": 1440,
    "args": {
      "feishu_access_token": "u-...",
      "feishu_refresh_token": "r-...",
      "feishu_app_id": "cli_...",
      "feishu_app_secret": "..."
    }
  }'
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

## 添加本地文件
result = client.add_resource(
    path="./documents/guide.md",
    options={"reason": "User guide documentation"},
)
print(f"Task ID: {result['task_id']}")

## 正常解析并转换为 Markdown，但每个文档正文不拆分
result = client.add_resource(
    path="./documents",
    options={"args": {"parse_mode": "no_split"}},
)

## 从 URL 添加到指定位置
result = client.add_resource(
    path="https://example.com/api-docs.md",
    to="viking://resources/external/api-docs.md",
    options={"reason": "External API docs"},
)

## 递归抓取网页（同域 BFS，depth 层数、max_pages 页数上限）
result = client.add_resource(
    path="https://docs.openviking.ai/zh/getting-started/01-introduction",
    options={
        "args": {"depth": 1, "max_pages": 10},
    },
)

## 递归抓取并按路径前缀过滤，同时下载页面中的文件链接
result = client.add_resource(
    path="https://docs.openviking.ai/",
    options={
        "args": {
            "depth": 2,
            "max_pages": 50,
            "include_paths": ["/zh/"],
            "exclude_paths": ["/changelog"],
            "skip_download_links": False,
        },
    },
)

## 添加到当前用户私有资源根
result = client.add_resource(
    path="./documents/guide.md",
    parent="viking://~/resources/docs",
    options={
        "create_parent": True,
    },
)

## 查询最近一次导入任务；状态为 completed 后再使用处理结果
print(client.get_task(result["task_id"]))

## 为可重复读取的 URL 开启定时更新
client.add_resource(
    path="https://example.com/guide.md",
    to="viking://resources/guide.md",
    options={
        "watch_interval": 60,  # 每60分钟更新一次
    },
)

# 使用一次性用户 access token 添加飞书文档
client.add_resource(
    path="https://example.feishu.cn/docx/doc_token",
    options={"args": {"feishu_access_token": "u-..."}},
)

# 使用显式用户 token 添加飞书 Mindnote
client.add_resource(
    path="https://example.feishu.cn/mindnote/mindnote_token",
    options={"args": {"feishu_access_token": "u-..."}},
)

# 使用用户 token 自动刷新添加飞书文档
client.add_resource(
    path="https://example.feishu.cn/docx/doc_token",
    to="viking://resources/feishu/doc",
    options={
        "watch_interval": 1440,
        "args": {
            "feishu_access_token": "u-...",
            "feishu_refresh_token": "r-...",
            "feishu_app_id": "cli_...",
            "feishu_app_secret": "...",
        },
    },
)
```

**TypeScript SDK**

```typescript
const task = await client.addResource("https://example.com/docs", {
  to: "viking://resources/docs/",
  args: { parse_mode: "no_split" },
});
console.log(task.task_id);
```

**Go SDK**

```go
result, err := client.AddResource(ctx, "./documents/guide.md", &openviking.AddResourceOptions{
    Reason: "User guide documentation",
    Args:   map[string]any{"parse_mode": "no_split"},
})
if err != nil {
    return err
}
fmt.Println(result["task_id"])
```

**CLI**

`ov add-resource --wait` 只提交一次，再轮询任务，不设置整体等待期限。
状态查询超时、网络错误及 HTTP 429/502/503/504 会重试；连续 10 次失败后
退出并提供任务查询命令。Ctrl+C 仅停止等待，不取消任务，退出码为 130。
完成后 CLI 结果保留 `task_id`。

```bash
# 添加本地文件
ov add-resource ./documents/guide.md --reason "User guide"

# 正常解析，每个源文档只生成一个 Markdown 正文
ov add-resource ./documents --args parse_mode:no_split

# 从 URL 添加
ov add-resource https://example.com/guide.md --to viking://resources/guide.md

# 递归抓取网页：默认只抓入口页，depth>0 才沿同域链接展开
ov add-resource "https://docs.openviking.ai/zh/getting-started/01-introduction" \
  --args="depth:1,max_pages:10"

# 递归抓取并按路径前缀过滤（只抓 /zh/，排除 changelog）
ov add-resource "https://docs.openviking.ai/" \
  --args='{"depth":2,"max_pages":50,"include_paths":["/zh/"],"exclude_paths":["/changelog"]}'

# 默认跳过页面里的下载链接；如需一并下载 PDF/TXT/MD 等，显式关闭跳过
ov add-resource "https://example.com/docs" \
  --args="depth:1,max_pages:20,skip_download_links:false"

# 使用提交时返回的 task_id 查询进度
ov task status TASK_ID

# 开启定时更新（每60分钟检测一次）
ov add-resource https://github.com/example/repo.git --to viking://resources/my_repo --watch-interval 60

# 开启定时更新并自动绑定本次导入生成的 URI
ov add-resource https://github.com/example/repo.git --watch-interval 60

# 通过 PATCH /api/v1/watches/{task_id} 提交 {"is_active": false} 暂停 Watch。
# 原生导入也可通过 --watch-interval 0 暂停目标上唯一可访问的 Watch。
# 一次性 Connector 导入不会影响已有 Watch。

# 使用一次性用户 access token 添加飞书文档
ov add-resource https://example.feishu.cn/docx/doc_token --args feishu_access_token:u-...

# 使用用户 token 自动刷新添加飞书文档
ov add-resource https://example.feishu.cn/docx/doc_token \
  --to viking://resources/feishu/doc \
  --watch-interval 1440 \
  --args feishu_access_token:u-... \
  --args feishu_refresh_token:r-... \
  --args feishu_app_id:cli_... \
  --args feishu_app_secret:...

# 添加到指定父目录（父目录必须存在）
ov add-resource ./documents/guide.md --parent viking://resources/docs

# 添加到当前用户私有资源根
ov add-resource ./documents/guide.md --parent viking://~/resources/docs

# 添加到指定 peer 的私有资源根
ov add-resource ./documents/guide.md \
  --parent viking://user/alice/peers/web-visitor-alice/resources/docs

# 添加到指定父目录（父目录不存在时自动创建）
ov add-resource ./documents/guide.md -p viking://resources/docs/2026/05/07
# 或使用完整参数名
ov add-resource ./documents/guide.md --parent-auto-create viking://resources/docs/2026/05/07

# 使用路径变量配合自动创建父目录
ov add-resource ./documents/guide.md -p viking://resources/docs/{calendar:today}
```

#### 4. 响应示例

**HTTP API 响应（默认异步模式）**

```json
{
  "status": "ok",
  "result": {
    "status": "success",
    "root_uri": "viking://resources/guide",
    "task_id": "uuid-xxx"
  }
}
```

使用返回的 `task_id` 轮询 `/api/v1/tasks/{task_id}` 可查看队列完成情况。对于 `wait=false` 的 Git 仓库来源，同一个端点会跟踪完整后台导入，任务完成后的 `result` 会包含完整导入结果，包括 `queue_status`。

**CLI 响应 (默认表格格式)**

```
Note: Resource is being processed in the background.
Use 'ov task status <task_id>' to check progress, or 'ov task list' to see all tasks.
status       success
root_uri     viking://resources/01-overview
task_id      uuid-xxx
```

**CLI 响应 (JSON 格式，使用 -o json)**

```json
{
  "ok": true,
  "result": {
    "status": "success",
    "root_uri": "viking://resources/01-overview",
    "task_id": "uuid-xxx"
  }
}
```

**字段说明**

| 字段 | 类型 | 说明 |
|------|------|------|
| `status` | string | 原生导入的入队结果和同步结果都返回 `success`；Connector 提交返回 `accepted`。`wait=false` 时需轮询 `task_id` 确认完成。请求失败通过顶层错误响应返回，后台失败通过任务 API 查询 |
| `root_uri` | string | 资源在 OpenViking 中的最终 URI |
| `task_id` | string | （可选，仅当 `wait=false` 时）可轮询 `/api/v1/tasks/{task_id}` 的任务 ID。非 Git 导入用于队列跟踪；Git 仓库导入用于完整后台导入跟踪。 |
| `temp_uri` | string | 导入过程中生成的临时 URI |
| `source_path` | string | 原始源文件路径或 URL |
| `meta` | object | 资源解析过程中的元数据（如文件类型、大小等） |
| `errors` | array | 处理过程中的错误列表 |
| `warnings` | array | 可选警告，包括部分处理失败或资源记忆关联失败 |
| `queue_status` | object | 同步等待或已完成任务结果中的队列汇总，按队列返回 `processed`、`requeue_count`、`error_count` 和 `errors` |
| `memory_linking` | object | （可选，仅当 `reason` 触发记忆生成时）本次资源 URI 与用户记忆的关联结果。`status="accepted"` 表示记忆提交已入队、尚未完成，需轮询 `/api/v1/tasks/{task_id}`（`commit_task_id`）获取结果 |

**完成后的资源添加任务结果**

对于 `wait=false` 的 Git 仓库来源，后台任务的 `task_type="add_resource"`，`resource_id` 等于返回的 `root_uri`。运行中的任务记录可能包含 `stage`。轮询 `/api/v1/tasks/{task_id}` 直到任务完成。完成后，任务内层的 `result` 会包含最终队列汇总和 `context_count`：

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "add_resource",
    "status": "completed",
    "resource_id": "viking://resources/guide",
    "result": {
      "status": "success",
      "root_uri": "viking://resources/guide",
      "queue_status": {
        "Embedding": {
          "processed": 11,
          "requeue_count": 0,
          "error_count": 0,
          "errors": []
        }
      },
      "context_count": 11
    }
  }
}
```

`context_count` 是本次上传任务成功生成并完成索引的上下文数量。每条上下文对应的嵌入记录成功写入后，计数增加一次。该值不是 `root_uri` 下已有上下文的总数。如果服务器在任务持久化最终指标前重启，该字段会被省略，以避免返回不完整的计数。

---

<a id="watch-management监控任务管理"></a>

<a id="add_skill"></a>

### temp_upload

上传临时文件，用于后续通过 [add_resource](#add-resource) 或 [add_skill](04-skills.md#add-skill) 导入本地文件。

#### 1. API 实现介绍

此接口用于把本地文件上传到服务端托管的临时存储中，返回 `temp_file_id` 供后续 API 使用。这是一个辅助接口，通常不直接调用，而是通过 SDK 或 CLI 自动使用。

**处理流程**：
1. 接收上传的文件
2. 根据 `upload_mode` 选择临时上传后端
3. 保存文件并记录原始文件名
4. 返回临时文件 ID

**代码入口**：
- `openviking/server/routers/resources.py:temp_upload` - HTTP 路由
- `openviking/service/resource_service.py` - 服务实现

#### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| file | UploadFile | 是 | - | 上传的文件（multipart/form-data） |
| telemetry | bool | 否 | False | 是否返回遥测数据 |
| upload_mode | string | 否 | `"local"` | 临时上传模式。`local` 保持现有单机行为；`shared` 将文件上传到共享临时存储，适用于分布式部署。 |

说明：

- 默认值是 `local`，所以现有客户端在不改动的情况下仍保持原有行为。
- 只有在你明确需要分布式共享临时上传时，才应显式使用 `upload_mode=shared`。
- `shared` 模式下返回的 `temp_file_id` 形如 `shared_<upload_id>`；同一 account 在文件保留期间可以重复消费。
- 新的 shared 上传会创建内部目录 `viking://upload/<created_at_ms>-<uuid>/`，目录内包含 `content` 和 `meta`。目录名中的 13 位 Unix 毫秒时间戳即上传创建时间；`meta` 最后写入，代表上传已完整完成。这些对象不属于普通文件系统浏览空间。
- shared 上传会保留 `server.temp_upload.ttl_seconds` 指定的时长（默认 12 小时）。每次新的 shared 上传会对内部上传根目录执行一次列举，从每个一级上传目录名解析创建时间戳，并递归删除过期目录，不依赖文件系统修改时间。

#### 3. 使用示例

**HTTP API**

```
POST /api/v1/resources/temp_upload
Content-Type: multipart/form-data
```

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" \
  -F "file=@./documents/guide.md"
```

分布式 / shared 上传：

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" \
  -F "file=@./documents/guide.md" \
  -F "upload_mode=shared"
```

**Python SDK**

Python SDK 中的 `add_resource`、`add_skill` 等接口会自动处理本地文件上传，无需手动调用此接口。在 Python HTTP client 模式下，如果要启用分布式 shared 临时上传，可以在 `ovcli.conf` 中设置 `upload.mode = "shared"`。

**Go SDK**

`client.AddResource`、`client.AddSkill`、`client.ImportOVPack` 和
`client.RestoreOVPack` 会为本地文件自动调用 `temp_upload`。如需 shared 临时上传，设置
`openviking.Config{UploadMode: "shared"}`。

**CLI**

CLI 命令也会自动处理本地文件上传，无需手动调用此接口。

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "temp_file_id": "upload_abc123def456.md"
  },
  "telemetry": {
    "operation_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

shared 模式的响应示例：

```json
{
  "status": "ok",
  "result": {
    "temp_file_id": "shared_7f3c1b8d4f2e4b1bb0f6e8b2d9a4c123"
  }
}
```

---

### 共享资源操作

这些 HTTP 接口将对应的[文件系统操作](03-filesystem.md)限制在 `viking://resources/` 的子路径中。共享根目录本身、其他命名空间以及包含 `.` 或 `..` 路径段的 URI 均被拒绝。复制和移动会同时校验源路径与目标路径，并执行身份认证和文件系统 ACL 检查。

### 复制共享资源

复制文件或目录及其向量记录。覆盖、合并和回滚行为与文件系统的复制操作一致。

**HTTP**

```http
POST /api/v1/resources/cp
```

| 请求体参数 | 类型 | 必填 | 默认值 | 说明 |
|------------|------|------|--------|------|
| `from_uri` | string | 是 | - | 源共享资源 URI |
| `to_uri` | string | 是 | - | 目标共享资源 URI |
| `recursive` | boolean | 否 | `false` | 复制目录时必须为 true |

```bash
curl -X POST http://localhost:1933/api/v1/resources/cp \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  --data '{"from_uri":"viking://resources/guide.md","to_uri":"viking://resources/guide-copy.md","recursive":false}'
```

成功响应的 `status` 为 `"ok"`，`result` 包含 `from`、`to` 和
`recursive`。

### 移动或重命名共享资源

在共享资源子树内移动资源。源 URI 和目标 URI 都必须位于
`viking://resources/` 子树下，命名空间限制与复制接口一致。

**HTTP**

```http
POST /api/v1/resources/mv
```

| 请求体参数 | 类型 | 必填 | 说明 |
|------------|------|------|------|
| `from_uri` | string | 是 | 源共享资源 URI |
| `to_uri` | string | 是 | 目标共享资源 URI |

```bash
curl -X POST http://localhost:1933/api/v1/resources/mv \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  --data '{"from_uri":"viking://resources/guide-copy.md","to_uri":"viking://resources/guide-renamed.md"}'
```

成功响应的 `status` 为 `"ok"`，`result` 包含 `from` 和 `to`。

### 删除共享资源

删除 `viking://resources/` 下的资源。此操作要求 MANAGE 权限，
会删除关联向量记录、刷新父目录语义元数据，并同步受影响的 Watch。

已有记忆会保留原有内容和 `resource_refs`，包括导入时由 `reason` 生成的记忆。

**HTTP**

```http
DELETE /api/v1/resources?uri={uri}
```

| 查询参数 | 类型 | 必填 | 默认值 | 说明 |
|----------|------|------|--------|------|
| `uri` | string | 是 | - | 要删除的共享资源 URI；不允许删除共享资源根 |
| `recursive` | boolean | 否 | `false` | 递归删除目录 |
| `wait` | boolean | 否 | `true` | 确认本次删除任务完成 |

```bash
curl -X DELETE "http://localhost:1933/api/v1/resources" \
  -H "X-API-Key: your-key" \
  --get \
  --data-urlencode "uri=viking://resources/guide-renamed.md" \
  --data-urlencode "recursive=false" \
  --data-urlencode "wait=true"
```

成功响应的 `result` 包含被删除的 `uri`。设置 `wait=false` 时，响应中若包含 `task_id`，可通过
[Task API](17-tasks.md) 跟踪完成状态。

---

## 相关文档

- [文件系统](03-filesystem.md) - 文件和目录操作
- [技能](04-skills.md) - 技能管理 API
- [检索](06-retrieval.md) - 搜索和上下文获取
- [ovpack 指南](../guides/09-ovpack.md) - ovpack 导入导出详细说明
- [OpenViking Assets](../guides/18-openviking-assets.md) - 声明式资源集合协议和运行指南
