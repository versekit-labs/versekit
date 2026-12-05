# AGENTS.md

给 AI agent 与协作者的约定。**动手前先读这一页。**

## 1. GitHub 身份

仓库在组织 `versekit-labs`，由 `buxibuxi` 持有；本仓库内 git 身份 `versekit-labs`（局部配置，不改全局）。

- ✅ 用 `bin/ghx <...>` 或 `GH_TOKEN="$(gh auth token --user buxibuxi)" gh <...>`
- ❌ 禁止 `gh auth switch`（全局状态，会污染本机其他项目）；token 不落盘，现取现用
- ❌ 不要用、也不要把 `creator-omnikit` 加进组织：该账号被 GitHub 标记，会传染组织（证据 `docs/AGENT-COLLAB.md` §10.1）

## 2. 按需读的文档

- `docs/BLUEPRINT.md` —— 唯一架构权威，与旧文档冲突以它为准；动架构前读
- `docs/PRD.md` 该不该做 · `docs/ARCHITECTURE.md` 内核/表/命令/事件 · `docs/adapter-contract.md` 写适配器 · `docs/platforms.md` 平台能力 · `docs/adr-0001-reuse.md` 复用外部代码

## 3. 三条架构约束

1. **CLI 完整律**：能力先在 CLI 上存在，Web / 飞书只调用。
2. **三端一致律**：命令只在 `packages/core/src/commands.mjs` 定义一次，CLI / HTTP / 卡片由它派生。
3. **零后门律**：适配器与通道不直接读写 SQLite / 凭证目录，只走 `core` 接口。

## 4. 代码约定

- ESM、Node ≥ 22.13、无运行时依赖。
- 适配器 `packages/adapter-<platform>`，`export default { platform, capabilities, ready, publish, collect }`。
- 状态迁移必须走 `transitionPublish()`，非法迁移抛错。
- 失败要留现场：`error_code` + 人话 + 事件；**静默失败是 P0**。
- 移植外部代码：文件头写 `// ported from <repo>@<sha> <path>`，剥离硬编码。

## 5. 常用命令

`npm test` · `npm run design:check` · `npm run hifabu -- doctor --human` · `bin/ghx issue list`

## 6. 改界面之前

动 `docs/design/` 下任何页面前：先写任务书 → 先定结构再写代码 → 提交前跑 `npm run design:check` → 有争议的页面跑两个独立 agent 的 critique。完整做法见 `docs/design/DESIGN-PROTOCOL.md`。

## 7. 提交规范

`<type>(<scope>): <句子>`；type：`feat` `fix` `docs` `chore` `test` `refactor`；正文写**为什么**。
