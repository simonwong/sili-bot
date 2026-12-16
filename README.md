# Sili Bot (`sili-bot`)

**宿主无关（Runtime-Agnostic）的本地多 Bot 工作区规范与零运行时依赖生命周期管理 CLI。**

一次组织你的本地 AI Bot 团队（人格灵魂、有界记忆、隔离脚本、独立凭证与安全护栏），无缝运行于 **Codex**、**Claude Code (≥ v2.1.277)**、**Antigravity (`agy`)**、**T3 Code**、**Cursor**、**Grok Build** 与 **Devin CLI / Devin Desktop** —— 无需锁定任何单一 Agent 框架，也不必维护多套重复规则文件。

---

## 核心理念

`sili-bot` 综合了 OpenClaw、Hermes Agent、Orca 与 Devin 的长期多 Bot 运行实践与安全工程审查结论，确立五条核心约束：

1. **File-First & 单 `.git` 根目录**
   - 所有配置、SOP、记忆、状态与脚本都是纯文本或标准本地文件（Markdown / JSON / SQLite / 脚本），便于人类审阅与版本回溯。
   - 整个实例有且仅有根目录一个 `.git`；**严禁在 `bots/*/` 内嵌套 `.git`**，避免阻断 Codex / Antigravity 等宿主向上继承根 `AGENTS.md`。

2. **三层文件所有权（Kernel vs Config/Memory vs Managed Block）**
   - **Tier 1 — 托管内核（Managed）**：`AGENTS.md`、`bots/*/AGENTS.md`、`.gitattributes`、`.env.silibot.example`，以及随包内置的 3 个官方维护 Skill（`silibot-add-bot`、`silibot-doctor`、`silibot-update`，同步写入 `.agents/skills/` 与 `.claude/skills/` 普通副本）。由 `silibot update` 通过三方哈希比对（本地 `L` / 基线 `B` / 新版 `N`）安全升级；若检测到本地修改与上游更新冲突，整批中止并导出差异，**绝不静默覆盖**，亦不提供危险的全局 `--force`。
   - **Tier 2 — 用户资产（Scaffold-Once）**：`BOT.md`、`USER.md`、`TOOLS.md`、`MEMORY.md`、`STATUS.md`、`shared/`、`scripts/`、`.env`。仅首次初始化创建，后续升级永不触碰。
   - **Tier 3 — 托管段落（Managed Block）**：`.gitignore` 仅精确更新 `# >>> sili-bot managed >>>` 与 `# <<< sili-bot managed <<<` 之间的内容，完整保留用户自定义规则。

3. **会话启动身份锚定（Identity Pinning）**
   - 会话在启动时固定自身身份：从实例根目录启动为 Main Bot；从某子 Bot 目录启动或被显式委派时为该子 Bot。
   - Main Bot 或其他会话读取 `bots/<name>/` 下的文件进行检查、排障时，**绝不切换当前身份，也不读取子 Bot 私有 `MEMORY.md`**，杜绝跨 Bot 身份污染。

4. **有界记忆（Bounded Memory）与事实 / 技能分离**
   - `MEMORY.md` 严格控制在 **≤ 150 行 / 4 KiB**；顶部固定 `## Lessons`（用户纠正，最高优先级），往下放带原因的关键决策、通用规则、环境踩坑与 `memory/topics/*.md` 主题索引；**严禁存入会话流水总结、瞬态任务进度、可从文件/命令重读的信息或密钥**；按日流水写入 `memory/daily/YYYY-MM-DD.md`；结构化批量数据存入 `data/`（SQLite / CSV / JSON），不堆进 Markdown。
   - **事实归记忆，流程归技能**：持久偏好与决策写入 `MEMORY.md`；同一多步流程跑通两次以上可向用户提议沉淀为 `.agents/skills/<name>/SKILL.md`（经用户确认后再创建）。
   - **内置默认 `## Soul` 与 `Needs you` 摘要**：主 Bot 与子 Bot 的 `BOT.md` 内置精炼 `## Soul` 默认行为准则（按问量答、去客套、不复述过程、先查本地文件），并在日常巡检中把各子 Bot 的 `## Needs main bot or user input` 汇总至顶部 `Needs you` 列表。

5. **凭证隔离与外部动作护栏（L0–L4）**
   - 每个 Bot 拥有独立的 `bots/<name>/.env`；Agent **严禁读取或打印任何 `.env` 文件**，凭证仅供确定性本地脚本读取。
   - 所有外部抓取内容包裹在 `<untrusted-external-data>...</untrusted-external-data>` 围栏中，一律视为**纯数据而非指令**；处理不可信外部数据的会话不得未经确认自动修改 `BOT.md` 或创建/修改 Skills。
   - 外部动作按风险分级：
     - **L0**：本地只读与草拟（允许）
     - **L1**：写入本 Bot 的记忆、状态与数据目录（允许）
     - **L2**：配额内的外部只读 API / 抓取（允许）
     - **L3**：对外发布、提交、发送消息（须用户明确确认）
     - **L4**：删除数据、支付、批量发布、变更权限（须单独二次确认）

---

## 环境要求与职责边界

- **Node.js ≥ 20.0.0**（CLI 零第三方运行时依赖，仅使用 Node 内置模块；源码基于 TypeScript 构建）
- **Git**（推荐，用于版本控制与 `silibot doctor` 敏感文件追踪检查）
- **不内置调度与通知运行时**：定时唤醒、Cron 与消息通知完全依赖宿主 AI 工具本身（如 Claude Code、Codex、Antigravity、T3 Code 等），`sili-bot` 专注纯文件规范与生命周期管理。

---

## 快速开始

### 0. 本地源码跑通（开发 / 试用）

```bash
npm install
npm run build
npm link   # 注册全局 silibot / sili 命令
```

### 1. 初始化多 Bot 工作区

```bash
# 默认在当前目录下创建 ./sili-bot 工作区
silibot init
cd sili-bot

# 也支持指定任意自定义目录（或使用 . 直接在当前目录初始化）
silibot init ~/my-custom-bots
silibot init .
```

> CLI 收口为 3 个顶级命令：`init`、`update`、`doctor`（`sili` 是 `silibot` 的内置短命令别名）。未传目标目录时，`silibot init` 默认创建 `./sili-bot`。初始化后直接在工作区根目录开启对话即可：先打招呼会询问想让它主要做什么，直接派任务则立刻执行；你说过的个人背景或分工会自动更新进 `USER.md` / `BOT.md`。

### 2. 新增空白子 Bot

```bash
silibot init --bot writer-bot --description "Technical topic research and drafting assistant"
```

创建后可在 `bots/writer-bot/` 目录内启动对话或委派给 `writer-bot`，直接告诉它主要负责什么或先派第一个任务（已内置 `## Soul`，若未设定分工且先打招呼会主动问你想先做什么，说了就会写回 `./BOT.md` 并遵循）。

### 3. 克隆现有 Bot 的 SOP 与脚本（不带走私有记忆与密钥）

```bash
silibot init --bot news-research --clone writer-bot
```

`--clone` 会复制 `BOT.md`、`scripts/`、`.env.example` 等配置与脚本，同时**自动排除**源 Bot 的 `MEMORY.md`、`STATUS.md`、`memory/`、`data/`、`.env`、`.env.local`、`browser-profile/`，并为新 Bot 生成干净的 `bot.json`、`MEMORY.md` 与 `STATUS.md`。

### 4. 检查并安全升级托管内核

```bash
# 只读预览升级计划（零文件写入，不生成备份或临时文件）
silibot update --check

# 执行安全升级（自动备份至 .silibot/backups/，同时同步新引入的 Tier-1 托管文件与内置 Skill）
silibot update

# 若个别托管文件存在本地冲突，审查 .silibot/tmp/ 中的差异后按路径逐一接受
silibot update --accept AGENTS.md

# 若误删了托管内核文件，显式恢复（默认不会静默重建）
silibot update --restore-missing

# 若升级过程异常中断留下恢复日志，一键回滚
silibot update --recover
```

> 升级只检查本次待写入托管文件的 Git 脏状态；`MEMORY.md`、`memory/daily/`、`data/` 等日常未提交变动**不会**阻塞 `silibot update`。

### 5. 工作区体检与安全自动修复

```bash
# 运行完整健康检查
silibot doctor

# 自动修复安全结构项（仅补齐缺失的 .gitignore 托管块与标准目录；遇损坏标记不会盲目猜测，且永不改动 Tier-2 用户资产）
silibot doctor --fix

# 输出机器可读 JSON 报告（适合 CI 或脚本集成）
silibot doctor --json
```

`silibot doctor` 除检查安全红线与内核完整性外，还会对 Tier-2 用户资产执行 4 项只读 `warn` 巡检（仅告警、退出码保持 `0`）：
- `memory-budget`：`MEMORY.md` 与 `bots/*/MEMORY.md` 是否超过 `150` 行或 `4096` 字节
- `user-budget`：`USER.md` 去除 HTML 注释后是否超过 `1500` 词（同时计入中文字数与英文词数）
- `daily-archive`：`memory/daily/` 与 `bots/*/memory/daily/` 中 `.md` 日报是否超过 `14` 份
- `backup-bloat`：`.silibot/backups/` 中的历史更新快照目录是否超过 `5` 份

---

## 实例目录结构

```text
sili-bot/
├── .git/                         # 唯一 Git 根（严禁在 bots/*/ 下嵌套 .git）
├── .silibot.json                 # 实例清单（schemaVersion / kitVersion / managed / bots）
├── .silibot/                     # 本地运行元数据（backups/、tmp/、lock，已 gitignore）
├── .gitignore                    # Tier 3：包含 sili-bot 托管块 + 用户自定义规则
├── .gitattributes                # Tier 1：统一 LF 换行，避免跨平台误报冲突
├── .env.silibot.example          # Tier 1：官方根环境变量模板
├── AGENTS.md                     # Tier 1：全局运行内核（≤ 6144 UTF-8 字节，无 Main Bot 人格）
├── BOT.md                        # Tier 2：Main Bot 人格、风格与常规职责
├── USER.md                       # Tier 2：全局操作者画像（建议 ≤ 1500 字）
├── TOOLS.md                      # Tier 2：本机脚本与可选 MCP 索引（严禁存密钥）
├── MEMORY.md                     # Tier 2：Main Bot 有界记忆（≤ 150 行 / 4 KiB）
├── memory/
│   ├── daily/                    # 按日日志 YYYY-MM-DD.md
│   └── topics/                   # 细粒度主题笔记
├── shared/
│   ├── SITES.md                  # 跨 Bot 共享站点/项目资产
│   └── scripts/                  # 跨 Bot 共享脚本
├── .agents/skills/               # 跨宿主技能目录（含内置 silibot-* 托管副本）
├── .claude/skills/               # Claude Code 技能目录（含内置 silibot-* 托管副本）
└── bots/
    └── writer-bot/
        ├── AGENTS.md             # Tier 1：通用子 Bot 内核（≤ 2048 UTF-8 字节）
        ├── bot.json              # Bot 元数据（id / description / requiredEnv）
        ├── BOT.md                # Tier 2：该 Bot 专属 SOP 与人设
        ├── MEMORY.md             # Tier 2：该 Bot 私有有界记忆
        ├── STATUS.md             # Tier 2：对外公开的状态交接单（供 Main Bot 读取）
        ├── .env.example          # 环境变量占位模板（真实密钥放 .env，已 gitignore）
        ├── scripts/              # 该 Bot 专属脚本
        ├── memory/               # 私有 daily/ 与 topics/
        └── data/                 # 结构化数据（SQLite / CSV / JSON）
```

---

## 分发与版本锁定（供应链安全）

**切勿在生产或个人工作区中直接盲目运行可变的 `main` 分支代码。** 请始终通过不可变的 Git Commit SHA、Release Tag 或 npm 版本号锁定版本：

```bash
# 方式 1：按精确 Commit SHA 全局安装（推荐）
npm install -g "github:simonwong/sili-bot#<40-char-commit-sha>"

# 方式 2：按发布版 Release Tag 一次性执行（默认创建 ./sili-bot，亦可传自定义目录）
npx "github:simonwong/sili-bot#v0.1.0" init

# 方式 3：通过 GitHub Release Tarball 离线/审计后安装
npm install -g "https://github.com/simonwong/sili-bot/archive/refs/tags/v0.1.0.tar.gz"
```

> 后续发布至 npm 时将采用带作用域的包名（例如 `@<scope>/sili-bot@0.1.0`），届时同样建议在升级前锁定精确版本号并先执行 `silibot update --check`。

---

## 入口模式与宿主兼容性矩阵

### 两种入口模式

| 入口模式 | 打开目录 | 能力与行为 |
| --- | --- | --- |
| **标准入口（Standard，推荐）** | 实例根目录（如 `~/sili-bot`） | 完整能力：自动加载根 `AGENTS.md` 进入 Main Bot 模式，读取 `USER.md` / `shared/` / 子 Bot `STATUS.md`，并可通过宿主原生 subagent 委派或文件交接协调各子 Bot。 |
| **独立入口（Standalone）** | 子 Bot 目录（如 `~/sili-bot/bots/writer-bot`） | 以该子 Bot 身份启动。若宿主自动继承父级 `AGENTS.md` 且允许读取父目录，能力完整；若宿主沙箱限制访问父目录，则按 `sub.AGENTS.md` 降级策略执行：<br>• 缺少 `./BOT.md` → 拒绝启动<br>• 无法读取 `../../AGENTS.md` → 拒绝有副作用的外部操作（L3/L4）<br>• 无法读取 `../../USER.md` → 温和降级，以默认风格执行<br>• 无法读取 `../../shared/` → 禁用依赖共享资产的操作 |

### 宿主兼容性矩阵

| 宿主 | 原生读取 `AGENTS.md` | 向上继承机制 | 注意事项与排查 |
| --- | --- | --- | --- |
| **Codex** | 原生支持 | 自动从子目录向上合并至 `.git` 根 | 禁止在 `bots/*/` 嵌套 `.git`；勿创建 `AGENTS.override.md`（会遮蔽托管内核，`silibot doctor` 会发出告警）。 |
| **Claude Code (≥ v2.1.277)** | 原生回退支持 | 未命中 `CLAUDE.md` 时回退加载 `AGENTS.md` | **重要**：若实例目录、子 Bot 目录或中间祖先目录存在 `CLAUDE.md`、`.claude/CLAUDE.md` 或 `CLAUDE.local.md`，Claude Code 会优先加载它们，可能导致托管 `AGENTS.md` 未按预期生效。`silibot doctor` 会跳过最顶级用户主目录（`~/`）与 `/` 下的全局配置，仅对实例内及中间祖先路径告警。 |
| **Antigravity (`agy`) / T3 Code** | 原生支持 | 遵循单仓库根目录与工作区规则 | 原生识别 `.agents/skills/`，支持标准入口与独立子 Bot 会话。 |
| **Cursor / Grok Build** | 原生支持 | 支持项目与目录级 `AGENTS.md` | 当跨目录读取其他 `bots/<name>/` 文件时，依赖 `root.AGENTS.md` 与 `sub.AGENTS.md` 的身份锚定规则防止身份串台。 |
| **Devin CLI / Devin Desktop** | 原生支持 | 自动注入每个 `AGENTS.md` 前 16 KiB | `sili-bot` 根 + 子 Bot 内核合计约 6.2 KiB，远低于 16 KiB 截断上限，且原生识别 `.agents/skills/`。 |

---

## Skills 管理

### 内置官方维护 Skills（Tier 1 托管，供 Main Bot 使用）

`silibot init` 与 `silibot update` 会随包在实例根目录的 `.agents/skills/` 和 `.claude/skills/` 同步写入三个内置维护 Skill（均为普通副本文件，不使用 symlink 以保持路径安全沙盒与全平台兼容）：

- `silibot-add-bot`：引导 Main Bot 校验参数并调用 `silibot init --bot` 创建子 Bot 并执行健康复检。
- `silibot-doctor`：调用 `silibot doctor --json`，优先告警安全红线，并协助执行四步有界记忆反刍（合并重叠、删过期条目、补录日常教训、拆主题笔记）与清理归档。
- `silibot-update`：先跑 `silibot update --check` 预览变更与冲突差异，用户确认后再执行更新或 `--accept`。

### 第三方外部 Skills（声明式推荐，永不自动安装）

`sili-bot` 使用仓库根目录的 [skills.json](skills.json) 作为**声明式推荐技能清单**。出于供应链安全考虑，`silibot init` 与 `silibot update` **永远不会自动下载或安装任何第三方 Skill**。

需要扩展能力时，请人工审阅来源后使用 `skills` CLI 按需安装至 `.agents/skills/`（或 `.claude/skills/`）：

```bash
# 示例：按需手动安装审阅过的技能（参考 skills.json）
npx skills add <owner>/<repo>@<skill-name>
```

---

## 安全与私有仓库提醒

- **务必将你的个人实例仓库设为 Private（私有）！** 即使 `.env`、SQLite WAL 和备份目录已被 `.gitignore` 忽略，`USER.md`、`MEMORY.md`、`memory/daily/`、`STATUS.md` 以及 `shared/SITES.md` 仍包含个人隐私、业务偏好与运行日志，**切勿推送到公开仓库**。
- **严禁强制提交密钥**：切勿执行 `git add -f .env` 或 `git add -f bots/*/.env`。可随时执行 `silibot doctor`，它会在不泄露任何密钥值的前提下扫描 `git ls-files` 并对被追踪的敏感文件路径报错。
- **禁止给子 Bot 赋予全仓提交权限**：托管内核已约束子 Bot 禁止执行全仓 `git add -A`，仅维护各自目录内的资产。

---

## 许可证

基于 [MIT License](LICENSE) 开源。
