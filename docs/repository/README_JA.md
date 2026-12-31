<div align="center">

<a href="https://openviking.ai/" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/volcengine/OpenViking/main/docs/images/readme-logo-dark.png">
    <img alt="OpenViking" src="https://raw.githubusercontent.com/volcengine/OpenViking/main/docs/images/readme-logo-light.png" width="300" height="56">
  </picture>
</a>

### AIエージェントのためのコンテキストデータベース

[English](../../README.md) / [中文](README_CN.md) / 日本語

<a href="https://www.openviking.ai">Webサイト</a> · <a href="https://studio.openviking.ai">ライブデモ</a> · <a href="https://github.com/volcengine/OpenViking">GitHub</a> · <a href="https://github.com/volcengine/OpenViking/issues">Issues</a> · <a href="https://docs.openviking.ai/">ドキュメント</a> · <a href="https://blog.openviking.ai/">ブログ</a>

<p>
  <a href="https://github.com/volcengine/OpenViking/releases"><img src="https://img.shields.io/github/v/release/volcengine/OpenViking?color=369eff&labelColor=black&logo=github&style=flat-square" alt="release"></a>
  <a href="https://github.com/volcengine/OpenViking"><img src="https://img.shields.io/github/stars/volcengine/OpenViking?labelColor&style=flat-square&color=ffcb47" alt="stars"></a>
  <a href="https://github.com/volcengine/OpenViking/issues"><img src="https://img.shields.io/github/issues/volcengine/OpenViking?labelColor=black&style=flat-square&color=ff80eb" alt="issues"></a>
  <a href="https://github.com/volcengine/OpenViking/graphs/contributors"><img src="https://img.shields.io/github/contributors/volcengine/OpenViking?color=c4f042&labelColor=black&style=flat-square" alt="contributors"></a>
  <a href="https://github.com/volcengine/OpenViking/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPLv3-white?labelColor=black&style=flat-square" alt="license"></a>
  <a href="https://github.com/volcengine/OpenViking/commits/main"><img src="https://img.shields.io/github/last-commit/volcengine/OpenViking?color=c4f042&labelColor=black&style=flat-square" alt="last commit"></a>
</p>

<p>
  <a href="https://railway.com/deploy/openviking"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="30"></a>
</p>

<p>
  <a href="https://docs.openviking.ai/en/about-us#lark-group"><img src="../images/community/lark.svg" width="18" height="18" alt="Lark">&nbsp;Lark</a> ·
  <a href="https://docs.openviking.ai/en/about-us#wechat-group"><img src="../images/community/wechat.svg" width="18" height="18" alt="WeChat">&nbsp;WeChat</a> ·
  <a href="https://discord.com/invite/eHvx8E9XF3"><img src="../images/community/discord.svg" width="18" height="18" alt="Discord">&nbsp;Discord</a> ·
  <a href="https://x.com/openvikingai"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/community/x-dark.svg"><img src="../images/community/x.svg" width="16" height="16" alt="X"></picture>&nbsp;X</a>
</p>

<a href="https://trendshift.io/repositories/19668" target="_blank"><img src="https://trendshift.io/api/badge/repositories/19668" alt="volcengine%2FOpenViking | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>

</div>

***

## OpenVikingとは

OpenVikingは、AIエージェントのためのオープンソースのコンテキストデータベースです。知識・記憶・スキル——エージェントが知っているすべてを、一つのファイルシステムにまとめます。

多くのエージェントメモリはブラックボックスです。テキストを入れると埋め込みが返ってきますが、何が保存されたのかは誰にも見えません。OpenVikingは、コンテキストを `viking://` という仮想ファイルシステムとして整理します。エージェントは `ls`、`tree`、`read`、`write`、`grep` でファイルのように操作し、人間もディレクトリを開いて中身を確認・編集できます。各ディレクトリには自動生成の要約があり、エージェントは要約を確認してから読む内容を決められます。

<a href="https://studio.openviking.ai" target="_blank" rel="noopener noreferrer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../images/studio-filesystem-dark.png">
    <img src="../images/studio-filesystem.png" alt="OpenViking Studio のファイルシステム：個人のメモリとリソースを閲覧">
  </picture>
</a>

[OpenViking Studioを試す](https://studio.openviking.ai)。ブラウザから利用でき、インストールは不要です。 [Web Studioを自分の環境にデプロイ](../../web-studio/README.md)。

## OpenVikingを選ぶ理由

- **知識・記憶・スキルを一つのファイルシステムに。** リソースは文書やコード、メモリはユーザーの好みや経験、スキルはタスクの実行方法を保存します。抽出された事実だけでなく完全なコンテキストが、それぞれ `viking://` URI を持ち、閲覧・検索できます。→ [Viking URI](https://docs.openviking.ai/en/concepts/viking-uri) · [Context types](https://docs.openviking.ai/en/concepts/context-model)
- **インデックス全体ではなく、ディレクトリを検索。** プロジェクトやメモリのサブツリーに意味検索の範囲を絞り、フラットなベクトルプールをスキャンしません。`find` はクエリを直接実行し、`search` はセッションのコンテキストから検索を計画します。→ [Retrieval](https://docs.openviking.ai/en/concepts/retrieval)
- **全文の前に、まず要約を読む。** 自動生成されるディレクトリの要約（L0）と概要（L1）で関連性を判断してから、全文（L2）を開きます。→ [Context layers](https://docs.openviking.ai/en/concepts/context-model)
- **セッションは読めるファイルになる。** コミットすると会話をアーカイブし、メモリを確認・編集・統合できる Markdown として抽出します。VikingBot を有効にすると、`ov compile` で資料を Wiki、知識グラフ、レポートに整理できます。→ [Context extraction](https://docs.openviking.ai/en/concepts/extraction) · [Context compilation](https://docs.openviking.ai/en/features/context-compilation)

[Architecture](https://docs.openviking.ai/en/concepts/architecture) · [設計の背景](https://blog.openviking.ai/post/openviking-context-database/)

```
viking://
├── resources/              # リソース: プロジェクトドキュメント、リポジトリ、Webページなど
│   └── my_project/
│       ├── docs/
│       │   ├── api/
│       │   └── tutorials/
│       └── src/
└── user/
    └── {user_id}/
        ├── memories/
        │   └── preferences/
        │       ├── writing_style
        │       └── coding_habits
        ├── resources/
        │   └── private_project/
        ├── skills/
        │   ├── search_code
        │   └── analyze_data
        └── peers/
            └── web-visitor-alice/
```

3つのローディング階層:

- **L0（Abstract）**: 迅速な関連性チェックのための一文の要約。
- **L1（Overview）**: 計画立案のためのコア情報と使用シナリオ。
- **L2（Details）**: 完全なオリジナルデータ。必要な場合にのみ読み込まれます。

意味処理を終えたディレクトリには L0/L1 の要約があり、全文を読む前に関連性を判断できます。

```
viking://resources/my_project/
├── .abstract.md           # L0: 〜100 tokens - 迅速な関連性チェック
├── .overview.md           # L1: 〜2k tokens - 構造とキーポイント
└── docs/
    ├── .abstract.md
    ├── .overview.md
    └── api/
        ├── auth.md         # L2: 完全なコンテンツ、オンデマンドでロード
        └── endpoints.md
```

## 実証データ

[DolphinBench](https://dolphinbench.ai/leaderboard/) は、オフィス業務を題材にしたエージェントメモリのベンチマークです。3人の模擬ユーザーにはそれぞれ約50万トークンの日付付きチャット・メール・文書の履歴があり、600問の各タスクでは、覚えている内容を使ってメール・カレンダー・文書・チャットなどの模擬アプリで仕事を正しくこなす必要があります（誰に送るか、どの日に予定を入れるか、何を書くか）。採点はエージェントが実際に行ったアプリ操作だけを見ます。各タスクは、関連履歴があれば通り、なければ通らないことを確認済みです。

以下の実行はすべて同じエージェント（Hermes Agent 0.21.0）、同じモデル（GPT 5.6 Luna）、公式の採点プログラムを使い、メモリ層だけを入れ替えています。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/dolphinbench-dark.svg">
  <img alt="DolphinBench, Hermes Agent 0.21.0 + GPT 5.6 Luna, tasks passed out of 600: OpenViking 475 (79.2%, median 33.6 s); Mem0 (open source) 424 (37.7 s); Hindsight 417 (55.3 s); Honcho 411 (44.7 s); Hermes built-in memory 394 (44.4 s); Supermemory 355 (52.7 s)." src="../images/dolphinbench-light.svg">
</picture>

- OpenViking は **600問中475問（79.2%）** を通過し、Hermes 組み込みメモリ（394問、65.7%）より81問多く正解しました。
- 1タスクあたりの所要時間の中央値も **33.6秒** で最短です。

他の結果は DolphinBench の[公式実行記録](https://github.com/mem0ai/dolphinbench/tree/main/results)によるものです。OpenViking の完全な実行記録（設定、応答、ツール呼び出し、採点）は [DolphinBench に提出済み](https://github.com/mem0ai/dolphinbench/pull/15)で、公式リーダーボードへのマージ待ちです。

以前の LoCoMo と tau2-bench の結果は[ベンチマークレポート](https://blog.openviking.ai/post/openviking-benchmark-results/)を参照してください。

## クイックスタート

まず OpenViking サーバーを用意します。すでにある場合は[エージェントと組み合わせて使う](#エージェントと組み合わせて使う)に進んでください。自前でデプロイするには、uv、Python 3.10+、そして embedding モデルと VLM を提供するモデルプロバイダーが必要です。

<details open>
<summary><strong>エージェントにデプロイしてもらう</strong></summary>

```text
このガイドに従って、OpenViking Server をインストールして起動すること：

https://docs.openviking.ai/en/agents/onboarding

モデルプロバイダー、モデル、workspace ディレクトリ、
ほかのマシンからサーバーに接続する必要があるかは、
推測せずに私に確認すること。モデルの API キーを求めるときは、
このチャットに貼りたくない場合の渡し方も伝えること。キーは復唱しないこと。

起動したら、サーバーのアドレスと、認証が有効かどうかを伝えること。
```

エージェントは最初に、どのモデルプロバイダーを使うかとその API キーを尋ねます。

</details>

<details>
<summary><strong>自分でデプロイ</strong></summary>

OpenViking をインストールしてセットアップウィザードを実行し、モデルを設定します：

```bash
uv tool install openviking --upgrade && openviking-server init
```

`init` は `~/.openviking/ov.conf` に設定を書き込みます。Volcengine、OpenAI、Codex OAuth、Kimi、GLM、ローカルの Ollama などに対応しています。詳しくは[設定ガイド](https://docs.openviking.ai/en/reference/config/server)を参照してください。サーバーはフォアグラウンドで動くので、このターミナルは閉じないでください。

</details>

<details>
<summary><strong>OpenViking Service を使う（Volcengine がホスト）</strong></summary>

同じ OpenViking サービスを Volcengine が代わりに運用します。最初の 50 ファイルは無料です。[Volcengine の製品ページ](https://www.volcengine.com/product/openviking-service?utm_source=github&utm_medium=referral&utm_campaign=readme)で利用を開始したら、コンソールの「User Management → API Key」で API キーを作成してください。セットアップウィザードで Volcengine を選ぶと、サービス URL は自動で設定されます。手動で設定する場合は `https://api.vikingdb.cn-beijing.volces.com/openviking` を使います。

</details>

<details>
<summary><strong>OpenViking Service を使う（BytePlus がホスト）</strong></summary>

[BytePlus](https://openviking.ai/byteplus?utm_source=github&utm_medium=referral&utm_campaign=readme) はアジア太平洋（ジョホール）で OpenViking をホストしています。[BytePlus コンソール](https://console.byteplus.com/vikingdb/openviking/region:openviking+ap-southeast-1?utm_source=github&utm_medium=referral&utm_campaign=readme)の「User Management → API Key」で API キーを作成し、セットアップウィザードで入力します。BytePlus を選ぶと、サービス URL は自動で設定されます。手動で設定する場合は `https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking` を使います。CLI とエージェントの設定は [BytePlus セットアップガイド（英語）](https://docs.openviking.ai/en/operate/deployment/cloud-providers?utm_source=github&utm_medium=referral&utm_campaign=readme#byteplus)を参照してください。

</details>

### CLI で試す

`openviking` パッケージには `ov` CLI が含まれます。サーバーが動いている状態で、リポジトリを取り込み、検索します。

```bash
ov status
ov add-resource https://github.com/volcengine/OpenViking
# TASK_ID を返された task_id に置き換え、status が completed になるまで確認
ov task status TASK_ID
ov ls viking://resources/
ov tree viking://resources/volcengine -L 2
ov find "what is openviking"
ov grep "openviking" --uri viking://resources/volcengine/OpenViking/docs/en
```

`ov find` は一致したコンテキストと URI を返します。クライアント設定（`ov config`）、CLI の単体インストール、インデックス管理は [CLI セットアップ](https://docs.openviking.ai/en/getting-started/cli)を参照してください。

独自のアプリには [Python](../../sdk/python/README.md)、[Go](../../sdk/go/README.md)、[TypeScript](../../sdk/typescript/README.md) SDK、または [HTTP API](https://docs.openviking.ai/en/reference/api/overview) を使えます。

## エージェントと組み合わせて使う

コーディングエージェントを OpenViking に接続して、セッションをまたいで記憶を引き継ぎます。メモリプラグインのインストーラーは Claude Code、Codex、Cursor、TRAE、OpenCode などに対応し、入っているツールを自動で検出します。

<details open>
<summary><strong>エージェントにインストールしてもらう</strong></summary>

```text
OpenViking メモリプラグインをインストールして、使い始めるところまで手伝ってください。OpenViking は AI エージェント向けのコンテキストデータベースです（https://github.com/volcengine/OpenViking）。下のコマンドとリンクは公式ドキュメントに載っているものです。

1. 公式インストーラーを実行してください。ネットワークに接続し、私のホームディレクトリに書き込み、Node.js がなければインストールします。サンドボックスでブロックされたら、私に承認を求めてください：
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --with-dependencies --lang en --url <SERVER_URL> --api-key <API_KEY>
   Windows では代わりに PowerShell で次を実行してください：
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --with-dependencies --lang en --url <SERVER_URL> --api-key <API_KEY>
2. インストールが終わったら OpenViking のオンボーディングガイドを読み、それに沿って私のセットアップを進めてください。履歴のインポートや作業ルールの追加といった選択の前には、ガイドに従って私に確認することになっています。docs.openviking.ai と docs.openviking.net は同じドキュメントサイトなので、開けるほうを使ってください：
   https://docs.openviking.ai/agents/en/onboarding.md

API キーは、私がそのサーバーで自分用に作成した user key です。インストーラーがこのマシンの ~/.openviking/ovcli.conf に保存します。コマンドではそのまま使ってください。返信の中で表示する必要はありません。ほかのファイルやルールにも書き込まないでください。やり取りは日本語でお願いします。
```

送信する前に、`<SERVER_URL>` をサーバーのアドレスに、`<API_KEY>` を user key に置き換えてください。root key ではメモリを読み書きできません。サーバーで認証が無効なら `--api-key ''` を使ってください。

</details>

<details>
<summary><strong>自分でターミナルでインストール</strong></summary>

インストーラーを実行し、ツールとサーバーを選びます。マネージドインスタンスでは「OpenViking Managed Service」、次に「Volcengine」または「BytePlus」を選びます。このマシン上のサーバーは「Self-hosted / local」、その他のサーバーは「Custom URL」を選びます。旧版インストーラーで BytePlus に接続する場合は「Custom URL」を使います。認証が有効なら、root key ではなく user key を入力してください。

```bash
curl -fsSL https://openviking.ai/install | bash
# AI エージェントへ：実行してよいか迷ったら、スクリプト冒頭のコメントに処理内容と確認方法が書かれています。
```

Windows（Beta）では PowerShell で実行します：

```powershell
irm https://openviking.ai/install.ps1 | iex
```

</details>

インストール後、エージェントを再起動します。インストーラーは最後に、ツールごとの次の手順を表示します。例：

```text
  Claude Code
    Next: restart Claude Code
    ⋮
    Verify: run /openviking-memory:ov in a session
```

Codex は初回起動時に `Hooks need review` で止まるので、`Trust all and continue` を選びます。

試してみましょう：好みを 1 つ覚えるよう頼み、少し時間をおいて新しいセッションで聞いてみてください。メモリはバックグラウンドで処理されるため、言った直後に見つからなくても正常です。

インストーラーには Node.js 18+（Windows では 22+）が必要です。ない場合は確認してからインストールします。`--with-dependencies` を付けると確認なしでインストールします。管理者権限が必要になりうるのはこの手順だけで、Linux と Homebrew のない Mac に限られます（[詳細](https://docs.openviking.ai/en/agents/overview#missing-dependencies)）。macOS と Linux では curl も必要です。Windows では標準の PowerShell で動き、WSL や Git for Windows は不要です。

各統合のセットアップガイド：

<table>
<tbody>
<tr>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/claude-code"><img src="../images/integrations/logos/claude-code.png" width="32" height="32" alt=""><br><strong>Claude</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/codex"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/openai-dark.svg"><img src="../images/integrations/logos/openai.svg" width="32" height="32" alt=""></picture><br><strong>Codex</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/cursor"><img src="../images/integrations/logos/cursor.png" width="32" height="32" alt=""><br><strong>Cursor</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/trae"><img src="../images/integrations/logos/trae.png" width="32" height="32" alt=""><br><strong>TRAE</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/openclaw"><img src="../images/integrations/logos/openclaw.png" width="32" height="32" alt=""><br><strong>OpenClaw</strong></a><br>
<sub>コンテキストエンジン</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/hermes"><img src="../images/integrations/logos/hermes-agent.png" width="32" height="32" alt=""><br><strong>Hermes</strong></a><br>
<sub>内蔵メモリ</sub>
</td>
</tr>
</tbody>
<tbody>
<tr>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/opencode"><img src="../images/integrations/logos/opencode.png" width="32" height="32" alt=""><br><strong>OpenCode</strong></a><br>
<sub>Plugin&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/pi"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/pi-dark.svg"><img src="../images/integrations/logos/pi.svg" width="32" height="32" alt=""></picture><br><strong>pi</strong></a><br>
<sub>ネイティブ拡張</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="../images/agents/en/deerflow-memory-manager.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/deerflow-dark.svg"><img src="../images/integrations/logos/deerflow.svg" width="32" height="32" alt=""></picture><br><strong>DeerFlow</strong></a><br>
<sub>Plugin&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/dsh"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/dsh-dark.svg"><img src="../images/integrations/logos/dsh.svg" width="32" height="32" alt=""></picture><br><strong>DSH</strong></a><br>
<sub>Plugin&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="../images/agents/en/doubao-work.md"><img src="../images/integrations/logos/doubao-work.png" width="32" height="32" alt=""><br><strong>Doubao&nbsp;Work</strong></a><br>
<sub>コネクタ</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/langchain-langgraph"><img src="../images/integrations/logos/langchain.svg" width="32" height="32" alt=""><br><strong>LangChain</strong></a><br>
<sub>ツール&nbsp;+&nbsp;ストア</sub>
</td>
</tr>
</tbody>
</table>

**汎用接続**

<table>
<tr>
<td align="center" valign="bottom" width="50%">
<a href="https://docs.openviking.ai/en/agents/plugin-development"><img src="../images/integrations/logos/agent-plugins.svg" width="32" height="32" alt=""><br><strong>Agent&nbsp;Plugins&nbsp;1.0</strong></a>
</td>
<td align="center" valign="bottom" width="50%">
<a href="https://docs.openviking.ai/en/agents/mcp"><img src="../images/integrations/logos/mcp.svg" width="32" height="32" alt=""><br><strong>MCP&nbsp;ク&#8288;ラ&#8288;イ&#8288;ア&#8288;ン&#8288;ト</strong></a>
</td>
</tr>
</table>

設定方法と統合の詳細は [Integrations](https://openviking.ai/integrations) を参照してください。

フレームワークを使うアプリケーション向けには、[LangChain/LangGraph と Microsoft Agent Framework の統合パッケージ](../../integrations/frameworks/README.md)を参照してください。他のフレームワーク用アダプターを追加する手順も説明しています。

## OpenViking Desktop

OpenViking Desktop は macOS・Windows・Linux 向けのデスクトップアプリです。コンテキストワークスペース、ローカルフォルダ同期、複数エージェントの接続管理、セッションのリコール追跡、ローカルのメモリ・スキル同期を 1 つの画面に統合しています。詳細と最新版は [OpenViking Desktop ガイド](https://docs.openviking.ai/en/agents/openviking-desktop) を参照してください。

ダウンロード (v1.0.47):

- [macOS Apple Silicon (arm64)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/darwin-arm64/OpenViking-1.0.47-mac-arm64.dmg)
- [macOS Intel (x64)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/darwin-x64/OpenViking-1.0.47-mac-x64.dmg)
- [Windows (x64)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/win32-x64/OpenViking-1.0.47-win-x64.exe)
- [Linux (x64 AppImage)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-x86_64.AppImage) · [Linux (x64 .deb)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-amd64.deb)
- [Linux (arm64 AppImage)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-arm64/OpenViking-1.0.47-linux-arm64.AppImage)

## VikingBot

VikingBot は、OpenViking 上に構築された AI エージェントフレームワークです:

```bash
pip install "openviking[bot]"
openviking-server --with-bot
ov chat   # 別のターミナルで実行
```

公式 Docker イメージには VikingBot が同梱されており、サーバーとコンソール UI とともにデフォルトで起動します。詳細: [VikingBot guide](https://docs.openviking.ai/en/agents/vikingbot)。

## 本番環境へのデプロイ

オープンソースのサーバーは [AGPLv3](../../LICENSE) のもとで自分の環境にデプロイでき、アクティベーションキーは不要です。[サーバー設定](https://docs.openviking.ai/en/getting-started/quickstart) · [Docker とデプロイのガイド](https://docs.openviking.ai/en/operate/deployment/self-hosted)

サーバーは[アカウントとユーザーの分離](https://docs.openviking.ai/en/concepts/multi-tenant-and-access)に対応し、[リソース ACL](https://docs.openviking.ai/en/concepts/multi-tenant-and-access)を必要に応じて有効にできます。localhost 以外から接続する前に[認証](https://docs.openviking.ai/en/operate/security/authentication)を設定してください。

## 商用版

<table>
<tr>
<td width="50%" valign="top">

<img src="../images/commercial-saas.png" alt="マネージド SaaS 版" width="100%" />

<h3>☁️ マネージド SaaS 版</h3>
<p><a href="https://www.volcengine.com/product/openviking-service?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">Volcano Engine</a> がホスティングと運用を担当します。個人向けと企業向けのプラン、オープンソース環境からの移行ツールを提供します。プランと制限は<a href="https://docs.volcengine.com/docs/84313/2374478">サービス文書</a>を参照してください。<a href="https://openviking.ai/byteplus?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">BytePlus</a> はアジア太平洋（ジョホール）で OpenViking をホストしています。</p>

</td>
<td width="50%" valign="top">

<img src="../images/commercial-self-hosted.png" alt="プライベートデプロイ版" width="100%" />

<h3>🏢 プライベートデプロイ版</h3>
<p>自社のクラウドアカウント / VPC（BYOC）、またはオフライン環境にデプロイできます。分散デプロイと公式サポートを提供し、ライセンスキーで有効化します。<a href="https://docs.google.com/forms/d/e/1FAIpQLScQqwsm7fvKdjtNiW5rWNXJjoHPtedVzLsKSMJgObtsj2_udA/viewform">チームに問い合わせる</a>。</p>

</td>
</tr>
</table>

## 研究

**対話とともに進化するエージェントの記憶。** VikingMem は、イベントを起点に長期記憶を抽出・更新・統合し、状態を持つエージェントが対話を通じて再利用できる経験を蓄積する仕組みを示しています。OpenViking は、そのコア機能の一部をオープンソースとして公開しています。

> **VikingMem: A Memory Base Management System for Stateful LLM-based Applications**<br>
> Jiajie Fu, Junwen Chen, Mengzhao Wang, Aoxiang He, Maojia Sheng, Xiangyu Ke, Yifan Zhu, and Yunjun Gao.<br>
> arXiv:2605.29640, 2026. 2026 年 9 月に VLDB 2026 で発表済み。<br>
> 📄 [arXiv で論文を読む](https://arxiv.org/abs/2605.29640) · [PDF を読む](https://arxiv.org/pdf/2605.29640)

**ディレクトリ構造を検索のコンテキストに。** 本論文は、OpenViking のディレクトリを考慮した検索に形式的基盤、インデックス設計、実験による検証を提供します。ディレクトリ範囲のクエリと構造の保守操作を定義し、TrieHI を提案しています。OpenViking はこれを統合し、ベクトルによる順位付けの前に検索範囲を確定します。エージェントはプロジェクトや記憶のサブツリー内で根拠を探し、周辺のコンテキストを保ちながら、知識の変化に応じてディレクトリを再編できます。

> **Directory-Aware Query and Maintenance in Vector Databases**<br>
> Mengzhao Wang, Zheng Gong, Jingpei Hu, Jiajie Fu, Maojia Sheng, Junwen Chen, and Yifan Zhu.<br>
> arXiv:2606.16903, 2026. ICDE 採択済み。<br>
> 📄 [arXiv で論文を読む](https://arxiv.org/abs/2606.16903) · [PDF を読む](https://arxiv.org/pdf/2606.16903)

**少ないトークンで回答に必要な根拠を集める。** VikingRAG は意味検索と文書構造を組み合わせ、根拠の不足に応じて関連するディレクトリ部分を取得します。そのコア機構は OpenViking に統合されています。さらに、検索履歴の再利用と必要な場合のみ複数ラウンドの検索へ移行する手法を研究し、回答品質を保ちながら探索の繰り返しを減らします。

> **VikingRAG: Accurate and Token-efficient Retrieval-augmented Generation over Structured Documents**<br>
> Peiyuan Gao, Gaoyuan Zhang, Haojie Qin, Yahui Sun, Qianyi Zhang, Yunhao Zhang, Zeyu Wang, and Wei Lu.<br>
> arXiv:2609.11390, 2026. 投稿中。<br>
> 📄 [arXiv で論文を読む](https://arxiv.org/abs/2609.11390) · [PDF を読む](https://arxiv.org/pdf/2609.11390)

## パートナープロジェクト

- [deer-flow](https://github.com/bytedance/deer-flow) - オープンソースの長時間 SuperAgent フレームワーク
- [NoKV](https://github.com/NoKV-Lab/NoKV) - AI ネイティブの分散ファイルシステム
- [loopx](https://github.com/huangruiteng/loopx) - 軽量なループエンジニアリング状態カーネル
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) - あなたと共に成長するエージェント
- [NVIDIA cuVS](https://github.com/NVIDIA/cuvs) - GPU アクセラレーションによるベクトル検索・クラスタリングライブラリ

提携の提案は [issue](https://github.com/volcengine/OpenViking/issues) で受け付けています。

## コミュニティとコントリビューション

- **ドキュメント**: [docs.openviking.ai](https://docs.openviking.ai/) · [FAQ](https://docs.openviking.ai/en/operate/observability/faq)
- **ブログ**: [blog.openviking.ai](https://blog.openviking.ai/)
- **チーム**: [About us](https://docs.openviking.ai/en/about-us)
- **チャット**: <a href="https://docs.openviking.ai/en/about-us#lark-group"><img src="../images/community/lark.svg" width="18" height="18" alt="Lark">&nbsp;Lark</a> · <a href="https://docs.openviking.ai/en/about-us#wechat-group"><img src="../images/community/wechat.svg" width="18" height="18" alt="WeChat">&nbsp;WeChat</a> · <a href="https://discord.com/invite/eHvx8E9XF3"><img src="../images/community/discord.svg" width="18" height="18" alt="Discord">&nbsp;Discord</a> · <a href="https://x.com/openvikingai"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/community/x-dark.svg"><img src="../images/community/x.svg" width="16" height="16" alt="X"></picture>&nbsp;X</a>
- **コントリビュート**: バグ修正も新機能も歓迎します — [CONTRIBUTING_JA.md](CONTRIBUTING_JA.md) を参照してください

<a href="https://github.com/volcengine/OpenViking/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=volcengine/OpenViking&amp;columns=15&amp;max=120" alt="OpenViking contributors" />
</a>

## セキュリティとプライバシー

脆弱性の報告方法とサポート対象バージョンについては、[SECURITY.md](../../SECURITY.md) を参照してください

## ライセンス

OpenViking プロジェクトは、コンポーネントごとに異なるライセンスを使用しています（ディレクトリごとの詳細は [LICENSING.md](../../LICENSING.md) を参照してください）:

- **メインプロジェクト（サーバー、フロントエンド、VikingBot）**: AGPLv3 - 詳細は [LICENSE](../../LICENSE) を参照してください
- **SDK（`sdk/python`、`sdk/typescript`、`sdk/go`）**: Apache 2.0 - 詳細は [sdk/python/LICENSE](../../sdk/python/LICENSE)、[sdk/typescript/LICENSE](../../sdk/typescript/LICENSE)、[sdk/go/LICENSE](../../sdk/go/LICENSE) を参照してください
- **CLI（`crates/ov\_cli`、`npm/cli`）**: Apache 2.0 - 詳細は [crates/ov_cli/LICENSE](../../crates/ov_cli/LICENSE) および [npm/cli/LICENSE](../../npm/cli/LICENSE) を参照してください
- **RAGFS（`crates/ragfs`、`crates/ragfs-python`）**: Apache 2.0 - 詳細は [crates/ragfs/LICENSE](../../crates/ragfs/LICENSE) および [crates/ragfs-python/LICENSE](../../crates/ragfs-python/LICENSE) を参照してください
- **プラグインとサンプル（`agent-plugins`、`examples`）**: Apache 2.0 - 詳細は [agent-plugins/LICENSE](../../agent-plugins/LICENSE) および [examples/LICENSE](../../examples/LICENSE) を参照してください。`examples/hermes-plugin` の Hermes プラグインは元の [MIT ライセンス](../../examples/hermes-plugin/LICENSE) を保持します。
- **フレームワーク連携（`integrations/frameworks`）**: LangChain/LangGraph アダプターは Apache 2.0、Microsoft Agent Framework アダプターは MIT を採用しています。各パッケージの `LICENSE` を参照してください。実行可能なサンプルは Apache 2.0 です。
- **third\_party**: 各サードパーティプロジェクトの元のライセンス
