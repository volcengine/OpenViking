<div align="center">

<a href="https://openviking.ai/" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/volcengine/OpenViking/main/docs/images/readme-logo-dark.png">
    <img alt="OpenViking" src="https://raw.githubusercontent.com/volcengine/OpenViking/main/docs/images/readme-logo-light.png" width="300" height="56">
  </picture>
</a>

### База данных контекста для ИИ-агентов

[English](../../README.md) / [中文](README_CN.md) / [日本語](README_JA.md) / Русский

<a href="https://www.openviking.ai">Сайт</a> · <a href="https://studio.openviking.ai">Демоверсия</a> · <a href="https://openviking.ai/superagent?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">SuperAgent</a> · <a href="https://github.com/volcengine/OpenViking">GitHub</a> · <a href="https://github.com/volcengine/OpenViking/issues">Задачи</a> · <a href="https://docs.openviking.ai/">Документация</a> · <a href="https://blog.openviking.ai/">Блог</a>

<p>
  <a href="https://github.com/volcengine/OpenViking/releases"><img src="https://img.shields.io/github/v/release/volcengine/OpenViking?color=369eff&labelColor=black&logo=github&style=flat-square" alt="Последний выпуск"></a>
  <a href="https://github.com/volcengine/OpenViking"><img src="https://img.shields.io/github/stars/volcengine/OpenViking?labelColor&style=flat-square&color=ffcb47" alt="Звёзды на GitHub"></a>
  <a href="https://github.com/volcengine/OpenViking/issues"><img src="https://img.shields.io/github/issues/volcengine/OpenViking?labelColor=black&style=flat-square&color=ff80eb" alt="Открытые задачи"></a>
  <a href="https://github.com/volcengine/OpenViking/graphs/contributors"><img src="https://img.shields.io/github/contributors/volcengine/OpenViking?color=c4f042&labelColor=black&style=flat-square" alt="Участники проекта"></a>
  <a href="https://github.com/volcengine/OpenViking/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPLv3-white?labelColor=black&style=flat-square" alt="Лицензия"></a>
  <a href="https://github.com/volcengine/OpenViking/commits/main"><img src="https://img.shields.io/github/last-commit/volcengine/OpenViking?color=c4f042&labelColor=black&style=flat-square" alt="Последний коммит"></a>
</p>

<p>
  <a href="https://railway.com/deploy/openviking"><img src="https://railway.com/button.svg" alt="Развернуть на Railway" height="30"></a>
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

## Что такое OpenViking

OpenViking — база данных контекста с открытым исходным кодом. Знания, память и навыки ИИ-агента хранятся в единой файловой системе.

Обычно трудно понять, что именно агент сохранил в памяти после преобразования текста в векторы. В OpenViking контекст организован как виртуальная файловая система с корнем `viking://`. Агент перемещается по ней и работает с данными с помощью знакомых команд `ls`, `tree`, `read`, `write` и `grep`. Вы можете открыть любой каталог, посмотреть, что знает агент, и отредактировать записи. Для каждого каталога автоматически создаётся краткое описание. По нему агент решает, какие материалы стоит прочитать целиком.

<a href="https://studio.openviking.ai" target="_blank" rel="noopener noreferrer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../images/studio-filesystem-dark.png">
    <img src="../images/studio-filesystem.png" alt="Файловая система OpenViking Studio с личными записями в памяти и ресурсами пользователя">
  </picture>
</a>

[Попробуйте OpenViking Studio](https://studio.openviking.ai) в браузере без установки или [разверните Web Studio у себя](../../web-studio/README.md).

## Возможности OpenViking

- **Единая файловая система для знаний, памяти и навыков.** В ресурсах хранятся документы и код, в памяти — предпочтения пользователя и накопленный опыт, а в навыках — инструкции по выполнению задач. Так агенту доступен весь контекст. У каждого объекта есть URI вида `viking://` для навигации и поиска. → [Viking URI](https://docs.openviking.ai/en/concepts/viking-uri) · [Типы контекста](https://docs.openviking.ai/en/concepts/context-model)
- **Поиск в пределах каталога.** Семантический поиск можно ограничить проектом или ветвью дерева памяти. Это избавляет от необходимости просматривать весь индекс векторов. Команда `find` выполняет запрос напрямую, а `search` планирует поиск с учётом контекста сеанса. → [Поиск](https://docs.openviking.ai/en/concepts/retrieval)
- **Предварительная оценка по краткому описанию.** Прежде чем загрузить полное содержимое (L2), агент оценивает его полезность по аннотации (L0) и обзору (L1), которые система создаёт для каталога автоматически. → [Уровни контекста](https://docs.openviking.ai/en/concepts/context-model)
- **История сеансов в виде файлов.** При фиксации сеанса OpenViking архивирует беседу и записывает извлечённые сведения в файлы Markdown. Их можно читать, редактировать и объединять. Если включён VikingBot, команда `ov compile` собирает из исходных материалов вики, граф знаний или отчёт. → [Извлечение контекста](https://docs.openviking.ai/en/concepts/extraction) · [Компиляция контекста](https://docs.openviking.ai/en/features/context-compilation)

[Архитектура](https://docs.openviking.ai/en/concepts/architecture) · [Обоснование проектных решений](https://blog.openviking.ai/post/openviking-context-database/)

```
viking://
├── resources/              # Resources: project docs, repos, web pages, etc.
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

Контекст загружается на трёх уровнях.

- **L0 (аннотация)** — одно предложение для быстрой оценки релевантности.
- **L1 (обзор)** — основные сведения и сценарии применения для планирования работы.
- **L2 (подробности)** — полные исходные данные, которые загружаются по мере необходимости.

После семантической обработки в каталогах появляются файлы уровней L0 и L1. По ним агент может оценить релевантность материалов до чтения полных файлов.

```
viking://resources/my_project/
├── .abstract.md           # L0: quick relevance check
├── .overview.md           # L1: structure and key points
└── docs/
    ├── .abstract.md
    ├── .overview.md
    └── api/
        ├── auth.md         # L2: full content, loaded on demand
        └── endpoints.md
```

## Результаты испытаний

[DolphinBench](https://dolphinbench.ai/leaderboard/) проверяет, как память помогает агенту справляться с офисными задачами. У каждого из трёх виртуальных пользователей есть история переписки, электронных писем и документов с датами объёмом около 500 тыс. токенов. В каждой из 600 задач агент выполняет действия в имитациях рабочих приложений — почты, календаря, редактора документов и чата. Ему нужно вспомнить, кому отправить сообщение, на какой день назначить встречу или что написать. Оцениваются только действия в приложениях. Для каждой задачи проверено, что её удаётся решить с нужной историей и не удаётся без неё.

Во всех запусках использовались один и тот же агент (Hermes Agent 0.21.0), одна модель (GPT 5.6 Luna) и официальная система оценки. Менялся только механизм памяти.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/dolphinbench-dark.svg">
  <img alt="DolphinBench, Hermes Agent 0.21.0 и GPT 5.6 Luna. Из 600 задач OpenViking решил 475 (79,2 %, медиана 33,6 с), Mem0 с открытым кодом — 424 (37,7 с), Hindsight — 417 (55,3 с), Honcho — 411 (44,7 с), встроенная память Hermes — 394 (44,4 с), Supermemory — 355 (52,7 с)." src="../images/dolphinbench-light.svg">
</picture>

- С OpenViking агент решил **475 из 600 задач (79,2 %)**. Это на 81 задачу больше, чем со встроенной памятью Hermes (394 задачи, 65,7 %).
- Медианное время выполнения задачи с OpenViking также оказалось наименьшим — **33,6 секунды**.

Результаты других систем взяты из [официальных журналов запусков](https://github.com/mem0ai/dolphinbench/tree/main/results). Полные данные запуска OpenViking (конфигурация, ответы, вызовы инструментов и оценки) [отправлены в DolphinBench](https://github.com/mem0ai/dolphinbench/pull/15) и ожидают включения в официальную таблицу результатов.

Более ранние результаты на LoCoMo и tau2-bench приведены в [отчёте об испытаниях](https://blog.openviking.ai/post/openviking-benchmark-results/). Для собственных экспериментов воспользуйтесь [руководством по оценке RAG и памяти](../../benchmark/README.md).

## Быстрый старт

Сначала настройте сервер OpenViking. Если сервер уже работает, переходите к разделу [«Подключение агента»](#подключение-агента). Для самостоятельного развёртывания нужны uv, Python 3.10 или новее и провайдер, у которого есть модель для получения векторных представлений и зрительно-языковая модель (VLM).

<details open>
<summary><strong>Поручить развёртывание агенту</strong></summary>

```text
Установи и запусти для меня сервер OpenViking по этому руководству.

https://docs.openviking.ai/en/agents/onboarding

Уточни у меня, какого провайдера и какие модели использовать, где разместить
рабочий каталог и нужен ли доступ к серверу с других компьютеров. Не угадывай.
Когда будешь спрашивать ключ API модели, объясни, как передать его, если я
не хочу вставлять его в чат. Никогда не повторяй ключ в ответах.

После запуска сообщи адрес сервера и скажи, включена ли аутентификация.
```

Сначала агент спросит, какого провайдера моделей использовать, и запросит его ключ API.

</details>

<details>
<summary><strong>Развернуть самостоятельно</strong></summary>

Установите OpenViking и запустите мастер настройки моделей.

```bash
uv tool install openviking --upgrade && openviking-server init
```

Команда `init` записывает настройки в `~/.openviking/ov.conf`. Поддерживаются Volcengine, OpenAI, Codex OAuth, Kimi, GLM и локальная установка Ollama. Подробнее см. в [руководстве по настройке](https://docs.openviking.ai/en/reference/config/server). Сервер работает на переднем плане, поэтому оставьте терминал открытым.

</details>

<details>
<summary><strong>Использовать OpenViking Service на платформе Volcengine</strong></summary>

Volcengine берёт на себя запуск и обслуживание OpenViking. Первые 50 файлов бесплатны. Активируйте сервис на [странице продукта Volcengine](https://www.volcengine.com/product/openviking-service?utm_source=github&utm_medium=referral&utm_campaign=readme), затем создайте ключ API в консоли в разделе User Management → API Key. При выборе Volcengine мастер настройки подставит адрес сервиса автоматически. Для ручной настройки используйте `https://api.vikingdb.cn-beijing.volces.com/openviking`.

</details>

<details>
<summary><strong>Использовать OpenViking Service на платформе BytePlus</strong></summary>

[BytePlus](https://openviking.ai/byteplus?utm_source=github&utm_medium=referral&utm_campaign=readme) размещает OpenViking в Азиатско-Тихоокеанском регионе (Джохор). Введите ключ API своего экземпляра в мастере настройки. При выборе BytePlus адрес сервиса подставится автоматически. Настройка командной строки и агента описана в [руководстве по BytePlus](https://docs.openviking.ai/en/operate/deployment/cloud-providers?utm_source=github&utm_medium=referral&utm_campaign=readme).

</details>

### Знакомство с командной строкой

В пакет `openviking` входит утилита командной строки `ov`. Убедитесь, что сервер запущен, затем импортируйте репозиторий и выполните поиск. В команде проверки состояния замените TASK_ID полученным идентификатором и повторяйте её, пока задача не перейдёт в состояние completed.

```bash
ov status
ov add-resource https://github.com/volcengine/OpenViking
# Replace TASK_ID with the returned task_id; repeat until status is completed
ov task status TASK_ID
ov ls viking://resources/
ov tree viking://resources/volcengine -L 2
ov find "what is openviking"
ov grep "openviking" --uri viking://resources/volcengine/OpenViking/docs/en
```

Команда `ov find` возвращает подходящие фрагменты контекста и их URI, по которым можно открыть найденные данные. Настройка клиента (`ov config`), отдельная установка утилиты и обслуживание индекса описаны в [руководстве по CLI](https://docs.openviking.ai/en/getting-started/cli).

Для собственной интеграции используйте SDK для [Python](../../sdk/python/README.md), [Go](../../sdk/go/README.md) или [TypeScript](../../sdk/typescript/README.md) либо [HTTP API](https://docs.openviking.ai/en/reference/api/overview).

## Подключение агента

Подключите своего помощника по программированию к OpenViking, чтобы он мог использовать контекст прошлых сеансов. Установщик плагинов распознаёт Claude Code, Codex, TraeCode CLI, Cursor, TRAE, CodeBuddy Code, Qoder CLI, GitHub Copilot, MiniMax Code, ZCode, Kimi Code, Antigravity, OpenCode, pi и DeepSeek Harness (DSH). Во всех этих инструментах плагин извлекает контекст перед обработкой запроса и сохраняет в памяти каждый обмен сообщениями. Для клиента без плагина укажите адрес [OpenViking Context API](https://docs.openviking.ai/en/agents/gateway/overview). Устанавливать что-либо в клиенте не потребуется.

<details open>
<summary><strong>Поручить установку агенту</strong></summary>

```text
Установи плагин контекста OpenViking и помоги мне начать с ним работать. OpenViking — база данных контекста для ИИ-агентов (https://github.com/volcengine/OpenViking). Команды и ссылка ниже взяты из официальной документации.

1. Запусти официальный установщик. Ему нужен доступ к сети. Он записывает файлы в мой домашний каталог и устанавливает Node.js, если тот отсутствует. Если ограничения среды мешают этому, запроси моё разрешение.
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --with-dependencies --lang en --url <SERVER_URL> --api-key <API_KEY>
   В Windows выполни следующую команду в PowerShell.
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --with-dependencies --lang en --url <SERVER_URL> --api-key <API_KEY>
2. После установки прочитай руководство по подключению OpenViking и помоги мне выполнить настройку. В соответствии с руководством спрашивай меня, прежде чем импортировать историю или добавлять правила работы. Адреса docs.openviking.ai и docs.openviking.net ведут на один сайт документации. Используй тот, который откроется.
   https://docs.openviking.ai/agents/en/onboarding.md

Это мой пользовательский ключ API для данного сервера. Установщик сохранит его в ~/.openviking/ovcli.conf на этом компьютере. Передай ключ в команде без изменений, не показывай его в ответах и не записывай в другие файлы или правила. Общайся со мной по-русски.
```

Перед отправкой запроса укажите адрес сервера вместо `<SERVER_URL>` и пользовательский ключ вместо `<API_KEY>`. Корневой ключ не даёт доступа к чтению и записи данных в памяти. Если аутентификация на сервере отключена, используйте `--api-key ''`.

</details>

<details>
<summary><strong>Установить самостоятельно</strong></summary>

Запустите установщик, затем выберите инструменты и сервер. Для управляемого экземпляра выберите **OpenViking Managed Service**, затем **BytePlus** или **Volcengine**. Для сервера на этом компьютере выберите **Self-hosted / local**, для другого сервера — **Custom URL**. В старых версиях установщика для BytePlus нужно выбрать **Custom URL**. Если включена аутентификация, введите пользовательский ключ. Корневой ключ не подойдёт.

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

В Windows (бета-версия) выполните команду в PowerShell.

```powershell
irm https://openviking.ai/install.ps1 | iex
```

</details>

Затем перезапустите агента. В конце установки появятся инструкции для каждого инструмента. Вот пример для Claude Code.

```text
  Claude Code
    Next: restart Claude Code
    ⋮
    Verify: run /openviking-memory:ov in a session
```

При первом запуске Codex остановится на экране `Hooks need review`. Выберите `Trust all and continue`.

Для проверки попросите агента запомнить одно из ваших предпочтений. Чуть позже начните новый сеанс и спросите о нём. Данные памяти обрабатываются в фоновом режиме, поэтому только что добавленная запись может появиться не сразу.

Установщику нужен Node.js 18 или новее (в Windows — 22 или новее). Если Node.js отсутствует, установщик запросит разрешение на его установку. Флаг `--with-dependencies` позволяет выполнить этот шаг без запроса. Только на этом этапе могут потребоваться права администратора в Linux или на Mac без Homebrew ([подробнее](https://docs.openviking.ai/en/agents/overview#missing-dependencies)). В macOS и Linux также нужен curl. В Windows достаточно штатного PowerShell, устанавливать WSL или Git for Windows не нужно.

Выберите интеграцию, чтобы открыть инструкцию по настройке.

<table>
<tbody>
<tr>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/claude-code"><img src="../images/integrations/logos/claude-code.png" width="32" height="32" alt=""><br><strong>Claude</strong></a><br>
<sub>Хуки&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/codex"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/openai-dark.svg"><img src="../images/integrations/logos/openai.svg" width="32" height="32" alt=""></picture><br><strong>Codex</strong></a><br>
<sub>Хуки&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/cursor"><img src="../images/integrations/logos/cursor.png" width="32" height="32" alt=""><br><strong>Cursor</strong></a><br>
<sub>Хуки&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/trae"><img src="../images/integrations/logos/trae.png" width="32" height="32" alt=""><br><strong>TRAE</strong></a><br>
<sub>Хуки&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/openclaw"><img src="../images/integrations/logos/openclaw.png" width="32" height="32" alt=""><br><strong>OpenClaw</strong></a><br>
<sub>Движок&nbsp;контекста</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/hermes"><img src="../images/integrations/logos/hermes-agent.png" width="32" height="32" alt=""><br><strong>Hermes</strong></a><br>
<sub>Встроенная поддержка</sub>
</td>
</tr>
</tbody>
<tbody>
<tr>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/opencode"><img src="../images/integrations/logos/opencode.png" width="32" height="32" alt=""><br><strong>OpenCode</strong></a><br>
<sub>Плагин&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/pi"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/pi-dark.svg"><img src="../images/integrations/logos/pi.svg" width="32" height="32" alt=""></picture><br><strong>pi</strong></a><br>
<sub>Встроенное расширение</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="../images/agents/en/deerflow-memory-manager.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/deerflow-dark.svg"><img src="../images/integrations/logos/deerflow.svg" width="32" height="32" alt=""></picture><br><strong>DeerFlow</strong></a><br>
<sub>Плагин&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/dsh"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/dsh-dark.svg"><img src="../images/integrations/logos/dsh.svg" width="32" height="32" alt=""></picture><br><strong>DSH</strong></a><br>
<sub>Плагин&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="../images/agents/en/doubao-work.md"><img src="../images/integrations/logos/doubao-work.png" width="32" height="32" alt=""><br><strong>Doubao&nbsp;Work</strong></a><br>
<sub>Коннектор</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/langchain-langgraph"><img src="../images/integrations/logos/langchain.svg" width="32" height="32" alt=""><br><strong>LangChain</strong></a><br>
<sub>Инструменты и хранилище</sub>
</td>
</tr>
</tbody>
</table>

Установщик также настраивает других помощников по программированию. Для каждого есть отдельное руководство — [CodeBuddy Code](https://docs.openviking.ai/en/agents/codebuddy), [Qoder CLI](https://docs.openviking.ai/en/agents/qoder), [GitHub Copilot](https://docs.openviking.ai/en/agents/copilot), [ZCode](https://docs.openviking.ai/en/agents/zcode), [Kimi Code](https://docs.openviking.ai/en/agents/kimicode), [Antigravity](https://docs.openviking.ai/en/agents/antigravity) и [MiniMax Code](https://docs.openviking.ai/en/agents/mcode).

**Универсальные интеграции**

<table>
<tr>
<td align="center" valign="bottom" width="50%">
<a href="https://docs.openviking.ai/en/agents/plugin-development"><img src="../images/integrations/logos/agent-plugins.svg" width="32" height="32" alt=""><br><strong>Agent&nbsp;Plugins&nbsp;1.0</strong></a>
</td>
<td align="center" valign="bottom" width="50%">
<a href="https://docs.openviking.ai/en/agents/mcp"><img src="../images/integrations/logos/mcp.svg" width="32" height="32" alt=""><br><strong>Клиенты&nbsp;MCP</strong></a>
</td>
</tr>
</table>

Инструкции по настройке и описания интеграций собраны в разделе [«Интеграции»](https://openviking.ai/integrations). Сравнить доступные функции можно в [справочнике возможностей](https://docs.openviking.ai/en/agents/plugin-development).

Если вы разрабатываете приложение на базе фреймворка, ознакомьтесь с [пакетами для LangChain/LangGraph и Microsoft Agent Framework](../../integrations/frameworks/README.md). Там же описано, как добавить другие адаптеры.

## OpenViking Desktop

OpenViking Desktop — приложение для macOS, Windows и Linux. В нём можно работать с контекстом, синхронизировать локальные папки, настраивать несколько агентов, отслеживать, какие данные извлекаются из памяти во время сеанса, а также синхронизировать локальные записи памяти и навыки. Подробности и ссылки на последние версии — в [руководстве по OpenViking Desktop](https://docs.openviking.ai/en/agents/openviking-desktop).

Скачать версию 1.0.47

- [macOS Apple Silicon (arm64)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/darwin-arm64/OpenViking-1.0.47-mac-arm64.dmg)
- [macOS Intel (x64)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/darwin-x64/OpenViking-1.0.47-mac-x64.dmg)
- [Windows (x64)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/win32-x64/OpenViking-1.0.47-win-x64.exe)
- [Linux (x64 AppImage)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-x86_64.AppImage) · [Linux (x64 .deb)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-amd64.deb)
- [Linux (arm64 AppImage)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-arm64/OpenViking-1.0.47-linux-arm64.AppImage)

## OpenViking SuperAgent

**Помнит обсуждения и учитывает ситуацию.** OpenViking SuperAgent подключает к командным чатам агента, который работает на вашем компьютере или облачной виртуальной машине (Claude Code, Codex и другие). SuperAgent сохраняет обсуждения из всех чатов и каналов в общей памяти OpenViking и вступает в разговор, когда ему есть что добавить. Сложные задачи он передаёт вашему агенту. Тот использует локальные файлы и инструменты и отправляет результат в чат.

<a href="https://openviking.ai/superagent?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/superagent-overview-dark.png"><img src="../images/superagent-overview.png" alt="Чат и почта подключены к SuperAgent на вашем компьютере или облачной виртуальной машине. Основной и рабочие сеансы выполняются в вашем агенте (Claude Code, Codex и других) с доступом к инструментам рабочего пространства. OpenViking предоставляет локальные или удалённые знания и память." width="100%" /></picture></a>

**[Сценарии использования на openviking.ai →](https://openviking.ai/superagent?utm_source=github&utm_medium=referral&utm_campaign=readme)** · [Установка в macOS, Linux и Windows](../../superagent/install.md) · [Документация](../../superagent/README.md) · Требуется локальный или удалённый сервис OpenViking.

## VikingBot

VikingBot — фреймворк для создания ИИ-агентов на базе OpenViking.

```bash
pip install "openviking[bot]"
openviking-server --with-bot
ov chat   # in another terminal
```

VikingBot входит в официальный образ Docker и по умолчанию запускается вместе с сервером и интерфейсом консоли. Подробнее см. в [руководстве по VikingBot](https://docs.openviking.ai/en/superagent/vikingbot).

## Развёртывание в рабочей среде

Сервер с открытым исходным кодом можно запустить на собственной инфраструктуре по лицензии [AGPLv3](../../LICENSE). Ключ активации не нужен. Начните с [настройки сервера](https://docs.openviking.ai/en/getting-started/quickstart) или [руководства по Docker и развёртыванию](https://docs.openviking.ai/en/operate/deployment/self-hosted).

Сервер поддерживает [учётные записи и изоляцию пользователей](https://docs.openviking.ai/en/concepts/multi-tenant-and-access). При необходимости можно включить [списки контроля доступа к ресурсам (ACL)](https://docs.openviking.ai/en/concepts/multi-tenant-and-access). Прежде чем разрешить подключения извне, настройте [аутентификацию](https://docs.openviking.ai/en/operate/security/authentication).

## Коммерческие версии

<table>
<tr>
<td width="50%" valign="top">

<img src="../images/commercial-saas.png" alt="Управляемый облачный сервис" width="100%" />

<h3>☁️ Управляемый сервис (SaaS)</h3>
<p>Компания <a href="https://www.volcengine.com/product/openviking-service?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">Volcano Engine</a> размещает и обслуживает OpenViking. Тарифы Personal и Enterprise рассчитаны на отдельных пользователей и команды. Предусмотрены инструменты миграции с версии с открытым кодом. О тарифах и ограничениях читайте в <a href="https://docs.volcengine.com/docs/84313/2374478">документации сервиса</a>. В Азиатско-Тихоокеанском регионе (Джохор) OpenViking размещает <a href="https://openviking.ai/byteplus?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">BytePlus</a>.</p>

</td>
<td width="50%" valign="top">

<img src="../images/commercial-self-hosted.png" alt="Самостоятельное развёртывание" width="100%" />

<h3>🏢 Самостоятельное развёртывание</h3>
<p>Разверните OpenViking в собственном облаке или виртуальной частной сети (BYOC) либо в изолированной среде без доступа к интернету. Эта версия поддерживает распределённое развёртывание и включает официальную техническую поддержку. Для активации нужен лицензионный ключ. <a href="https://docs.google.com/forms/d/e/1FAIpQLScQqwsm7fvKdjtNiW5rWNXJjoHPtedVzLsKSMJgObtsj2_udA/viewform">Связаться с командой</a>.</p>

</td>
</tr>
<tr>
<td colspan="2" valign="top">

<h3>🧩 Understanding API</h3>
<p>Облачный сервис мультимодального разбора данных работает вместе с вашим экземпляром OpenViking. Он преобразует PDF, документы Office, изображения, аудио и видео, <b>трёхмерные модели STEP</b> и <b>чертежи CAD в формате DWG</b> (всего 43 формата) в файлы Markdown и JSON. Результаты сразу поступают в систему поиска OpenViking и становятся доступны агентам. Оценка на OmniDocBench — <b>98,58</b>, на PureDocBench — <b>80,45</b>. Стоимость зависит от использования и составляет 4,8 юаня за миллион токенов. Подробнее на <a href="https://openviking.ai/understanding-api?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">странице продукта</a> и в <a href="../en/features/understanding-api.md">руководстве по настройке</a>.</p>

</td>
</tr>
</table>

## Исследования

**Память, которая развивается вместе с агентом.** Проект VikingMem исследует, как извлекать, обновлять и объединять записи долговременной памяти в ответ на события. Благодаря этому агенты, сохраняющие состояние между сеансами, могут накапливать полезный опыт по мере общения с пользователем. Часть этих механизмов доступна в открытом коде OpenViking.

> **VikingMem: A Memory Base Management System for Stateful LLM-based Applications**<br>
> Jiajie Fu, Junwen Chen, Mengzhao Wang, Aoxiang He, Maojia Sheng, Xiangyu Ke, Yifan Zhu и Yunjun Gao.<br>
> arXiv:2605.29640, 2026. Работа представлена на конференции VLDB 2026 в сентябре.<br>
> 📄 [Статья на arXiv](https://arxiv.org/abs/2605.29640) · [Читать PDF](https://arxiv.org/pdf/2605.29640)

**Структура каталогов как контекст для поиска.** В статье изложены формальные основы поиска с учётом каталогов в OpenViking, описаны устройство индекса и результаты экспериментов. Авторы определяют операции поиска и обслуживания в пределах каталога и предлагают структуру TrieHI. С её помощью OpenViking определяет границы поиска до ранжирования векторов. Агент может искать данные в проекте или ветви дерева памяти, сохраняя окружающий контекст, и менять структуру каталогов по мере накопления знаний.

> **Directory-Aware Query and Maintenance in Vector Databases**<br>
> Mengzhao Wang, Zheng Gong, Jingpei Hu, Jiajie Fu, Maojia Sheng, Junwen Chen и Yifan Zhu.<br>
> arXiv:2606.16903, 2026. Работа принята на конференцию ICDE.<br>
> 📄 [Статья на arXiv](https://arxiv.org/abs/2606.16903) · [Читать PDF](https://arxiv.org/pdf/2606.16903)

**Поиск подтверждающих данных с меньшим расходом токенов.** VikingRAG сочетает семантический поиск с анализом структуры документов. Если для ответа не хватает данных, система раскрывает нужные части дерева каталогов. Основные механизмы уже встроены в OpenViking. В статье также рассматривается, как повторно использовать историю поиска и переходить к поиску в несколько этапов только при необходимости. Это сокращает число повторных обращений к данным без потери качества ответа.

> **VikingRAG: Accurate and Token-efficient Retrieval-augmented Generation over Structured Documents**<br>
> Peiyuan Gao, Gaoyuan Zhang, Haojie Qin, Yahui Sun, Qianyi Zhang, Yunhao Zhang, Zeyu Wang и Wei Lu.<br>
> arXiv:2609.11390, 2026. Статья подана на рассмотрение.<br>
> 📄 [Статья на arXiv](https://arxiv.org/abs/2609.11390) · [Читать PDF](https://arxiv.org/pdf/2609.11390)

## Партнёрские проекты

- [deer-flow](https://github.com/bytedance/deer-flow) — среда с открытым кодом для выполнения длительных задач с помощью SuperAgent.
- [NoKV](https://github.com/NoKV-Lab/NoKV) — распределённая файловая система для ИИ.
- [loopx](https://github.com/huangruiteng/loopx) — компактное ядро для управления состоянием в циклах работы агентов.
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) — агент, который развивается вместе с вами.
- [NVIDIA cuVS](https://github.com/NVIDIA/cuvs) — библиотека векторного поиска и кластеризации с ускорением на GPU.

Чтобы предложить сотрудничество, [создайте задачу на GitHub](https://github.com/volcengine/OpenViking/issues).

## Сообщество и участие в разработке

- **Документация** — [docs.openviking.ai](https://docs.openviking.ai/) · [Частые вопросы](https://docs.openviking.ai/en/operate/observability/faq)
- **Блог** — [blog.openviking.ai](https://blog.openviking.ai/)
- **Команда** — [О нас](https://docs.openviking.ai/en/about-us)
- **Общение** — <a href="https://docs.openviking.ai/en/about-us#lark-group"><img src="../images/community/lark.svg" width="18" height="18" alt="Lark">&nbsp;Lark</a> · <a href="https://docs.openviking.ai/en/about-us#wechat-group"><img src="../images/community/wechat.svg" width="18" height="18" alt="WeChat">&nbsp;WeChat</a> · <a href="https://discord.com/invite/eHvx8E9XF3"><img src="../images/community/discord.svg" width="18" height="18" alt="Discord">&nbsp;Discord</a> · <a href="https://x.com/openvikingai"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/community/x-dark.svg"><img src="../images/community/x.svg" width="16" height="16" alt="X"></picture>&nbsp;X</a>
- **Участие в разработке** — будем рады исправлениям ошибок и новым функциям. Начните с [CONTRIBUTING.md](../../CONTRIBUTING.md).

<a href="https://github.com/volcengine/OpenViking/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=volcengine/OpenViking&amp;columns=15&amp;max=120" alt="Участники проекта OpenViking" />
</a>

## Безопасность и конфиденциальность

О том, как сообщить об уязвимости и какие версии поддерживаются, читайте в [SECURITY.md](../../SECURITY.md).

## Лицензия

Авторские права © 2026 Volcano Engine (火山引擎) и участники проекта OpenViking.

Компоненты OpenViking распространяются под разными лицензиями. Полный список по каталогам приведён в файле [LICENSING.md](../../LICENSING.md).

- **Основной проект (сервер, веб-интерфейс, VikingBot)** — AGPLv3. Подробнее см. в [LICENSE](../../LICENSE).
- **SDK (`sdk/python`, `sdk/typescript`, `sdk/go`)** — Apache 2.0. См. [sdk/python/LICENSE](../../sdk/python/LICENSE), [sdk/typescript/LICENSE](../../sdk/typescript/LICENSE) и [sdk/go/LICENSE](../../sdk/go/LICENSE).
- **CLI (`crates/ov_cli`, `npm/cli`)** — Apache 2.0. См. [crates/ov_cli/LICENSE](../../crates/ov_cli/LICENSE) и [npm/cli/LICENSE](../../npm/cli/LICENSE).
- **RAGFS (`crates/ragfs`, `crates/ragfs-python`)** — Apache 2.0. См. [crates/ragfs/LICENSE](../../crates/ragfs/LICENSE) и [crates/ragfs-python/LICENSE](../../crates/ragfs-python/LICENSE).
- **Плагины и примеры (`agent-plugins`, `examples`)** — Apache 2.0. См. [agent-plugins/LICENSE](../../agent-plugins/LICENSE) и [examples/LICENSE](../../examples/LICENSE). Плагин Hermes в `examples/hermes-plugin` по-прежнему распространяется под [лицензией MIT](../../examples/hermes-plugin/LICENSE).
- **Интеграции с фреймворками (`integrations/frameworks`)** — адаптер для LangChain/LangGraph распространяется под лицензией Apache 2.0, а адаптер для Microsoft Agent Framework — под лицензией MIT. Условия приведены в файле `LICENSE` каждого пакета. Готовые к запуску примеры распространяются под лицензией Apache 2.0.
- **third\_party** — исходные лицензии соответствующих сторонних проектов.

Полностью переписывать проект и затем повторно публиковать его с открытым исходным кодом запрещено. Для перевода всего кода проекта или значительной его части на другой язык программирования необходимо предварительное письменное разрешение Volcano Engine. Чтобы запросить разрешение, свяжитесь с командой Volcano Engine одним из способов, указанных в разделе [«Сообщество и участие в разработке»](#сообщество-и-участие-в-разработке).
