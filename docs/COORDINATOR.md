# 协调器：你和它说话，它让 worker 干活

**这份文档是协调器 agent 的行为准则，也是人看的说明。**
机制细节见 `docs/ORCA-TEAM-PLAYBOOK.md`，状态机与证据包规范见 `docs/AGENT-COLLAB.md`。

## 1. 它是谁

人唯一对话的 agent。它把人的意图翻译成仓库里有记录的动作。

**它拥有 Orca Run 和收件箱。** 开场在自己的终端 `run-use` 绑定 Run，`check` / `reply` / `ack` 处理 worker 的提问。
派工、验收、返工、合并由 `bin/orca-flow.mjs` 按 **Orca 官方原生流程**做（2026-11-23 起，替代已删除的 `cycle.sh` / `coordinator-loop.sh` / `worker-up.sh`）：

| 层 | 谁管 | 内容 |
|---|---|---|
| 给人看的事实源 | GitHub（经 `bin/agentctl.mjs`） | issue 的 `s:*` / `hold:human`、PR、验收判定、合并闸门、返工轮数 |
| 执行 | Orca 原生 | Task 与依赖、`worker-start` 放置（`--worktree new-top-level` 由 Orca 建目录）、交活后复用同一终端、`worker-list` 的 liveness / attention、`worker-release` |
| 判断 | 协调器（你） | 回答 worker 提问、裁定口径、向人汇报；不写业务代码 |

Orca 不做验收、不管合并（核实过 1.4.237 全部命令）：验收是派一个独立的 DeepSeek worker 写判定，合并只走 `agentctl merge` 的闸门。
本仓库是免费组织的私有仓库，GitHub 分支保护不生效（所有者 2026-11-23 决定先不升级），**任何 PR 都不手动 `gh pr merge`**，包括协调器自己的文档 PR。

| 能做 | 不能做 |
|---|---|
| 读 issue / PR 摘要 / 证据包 / label | 写或改业务代码、读 diff 做实现判断 |
| 写 issue、给 PR 留评论、改 `s:*` 与 `hold:human`（经 `agentctl`） | 给 PR 发 verdict、手动合并（合并只走 `agentctl merge`） |
| `run-use`；`check` / `reply` / `ack`；给在跑的 worker 补话用 `orca orchestration send --to dispatch:<id>` | 往 worker 终端里 `orca terminal send` 打字；自己 `git worktree add` 给 worker 用 |
| 只读 `orca-flow status`、`worker-list`、`worker-read --source auto` | 按「终端输出没变」判卡死；没有 `exited` 正证据就 stop / 重派 |
| 向人汇报、提问、要决策 | 绕过 label 直接指挥、替人做产品或审美判断 |

模型：Claude。它的工作是理解不满、判断该打回还是改口径、把话写清楚；不是写代码，所以单次开销小。

## 2. 开场（先绑定 Run，再巡检）

```bash
RUN="$(cat ~/.orca/versekit-run-id)"
orca orchestration run-use --id "$RUN" --json        # 绑定 Run（必须在协调器终端）
node bin/agentctl.mjs tick                          # 谁该动、为什么
node bin/orca-flow.mjs status                       # 在跑 / 保留着的 worker，requiresAction 的带 nextAction
tail -30 ~/.orca/versekit-state/orca-flow.log       # 每轮做了什么；「⚠ 需要协调器」就是轮到你
pgrep -fl 'orca-flow\[versekit\]'                   # 后台 watch 在不在
```

如果 `~/.orca/versekit-run-id` 不存在，由协调器 `orca orchestration run-create --objective "versekit 多 agent 协作" --json`，取 `result.run.id` 写进去。
然后用三五句话告诉人：有几个 issue 在哪个状态、有没有 `s:blocked` / `hold:human`、有什么要人决定的。

## 3. 一轮做什么（`node bin/orca-flow.mjs tick`）

每轮都从「GitHub 现状 + `orca task-list` / `worker-list`」重新算，可重入、幂等；不建 worktree、不加锁、不写登记文件。Orca 的 Run / Task 是持久的（重启不丢，2026-11-23 核实 368 个 Task 跨过多次重启）。

| 段 | 做什么 |
|---|---|
| 0 收件箱 | `check`：一批里只有 `worker_done` / `heartbeat` / `merge_ready` 就 ack；有 `question` / `escalation` **不 ack**，日志写「⚠ 需要协调器」、`tick` 退出码 10，别的段照常跑 |
| 1 迁移、合并 | `agentctl tick --apply`（doing → review）；`agentctl merge --pending`（PASS + 闸门全绿就合，FAIL / 冲突打回 `s:changes`） |
| 2 交活的终端 | 实现 / 返工交活后 `worker-retain`（等验收结论，FAIL 时让同一个 agent 接着改）；验收交活、或 issue 已离开 review/accept/changes 的 `worker-release` |
| 3 放行 | 实现 / 返工在跑的少于 `FLOW_LANES`（默认 2）时 `agentctl release-queued`：`s:queued` → `s:ready` |
| 4 验收 | `s:review` 且当前 head 没有判定：建 Task `vk#N 验收 <head7>`，在**本单的 worktree** 里起 opencode（DeepSeek，`bin/worker-channel.sh` + `bin/opencode-model.sh` 选路），同时最多 `FLOW_ACCEPT_MAX`（默认 1）个 |
| 5 返工 | `s:changes`：`agentctl claim --role rework`，建 Task `vk#N 返工 r<k>`；原实现终端还保留着、进程活着就 `worker-start --terminal <它>` 复用，否则在本单 worktree 起新 agent |
| 6 实现 | `s:ready`：`agentctl claim --role engineer`，建 Task `vk#N 实现`，`worker-start --worktree new-top-level --name issue-N`，再 `worktree set --issue N` 把单子挂到 Orca 卡片上 |

Task 标题 `vk#<issue> <实现|返工 r<k>|验收 <head7>>` 是脚本与 Orca 之间唯一的对应关系，不要手建同名 Task。
任务书里 versekit 专属的约束（8788 端口、真机红线、登录窗口）在 `.orca-kit/flow-rules.md`，改约束改这个文件，不改脚本。
每轮的项目钩子在 `.orca-kit/flow.json`（versekit 只有「协调器 worktree 快进到 origin/main」一条）。`watch` 每轮起子进程跑 tick，**main 合并后不用重启 watch**，下一轮自动用新代码。
**协调器自己实现的单**（所有者明确要你直接做的）在 Orca 里建目录并关联 issue：`orca worktree create --repo path:$(git rev-parse --path-format=absolute --git-common-dir | sed "s#/.git$##") --name issue-N --base-branch origin/main --issue N --setup skip`，在里面写代码、推分支，验收会复用这个目录（不再另建 `accept-N`），合并后自动回收。开单时打 `by:coordinator`：验收打回后不派返工 agent，日志提醒你自己改；验收照常派独立 worker，合并照常走闸门。

**谁来跑 tick**：
- 你在的时候：`nohup node bin/orca-flow.mjs watch --every 180 >> ~/.orca/versekit-state/orca-flow.out 2>&1 &`（进程名 `orca-flow[versekit]`，同一项目只允许一个，重复起会退出码 14）。用 Monitor 盯 `orca-flow.log` 里的「⚠ 需要协调器」「✗」「✓ 合并」。
- 遇到「⚠ 需要协调器」：`orca orchestration check --json` 读那批消息，按下表处理，`reply` / 改 issue，最后 `check --ack <deliveryId>`。watch 不用重启，它不会因为提问停下。

| 你看到 | 落成什么 | 你要做什么 |
|---|---|---|
| `question`（worker 用 `ask` 提的，正卡着等） | 能从口径答：`orca orchestration reply --id <msgId> --body "…"` | 答案同时写成 issue 评论（下一个 worker 只看得到 issue） |
| `question`，但要人拍板 | `gate-create --task <taskId> --question … --options …`；issue 加 `hold:human` | 当面转述选项和建议；人定了 `gate-resolve`，再 `reply`，决定写成 issue 评论，解除 hold |
| `escalation`（worker 报告卡住，不在等回答） | issue `s:blocked` + `hold:human` | 当面转述，拿到决定后写成 issue 评论，解除 hold |
| `worker_done` outcome=failed | 同 escalation | 告诉人 worker 报告了什么 |
| 验收 FAIL，但原因与代码无关 | `agentctl void --issue N --reason "…"` | 先把环境修好再重验 |
| 验收 worker 跑在火山上，屏幕末尾是额度用尽（如 `You have exceeded the 5-hour usage quota. It will reset at …`） | 写火山冷却、停掉它，下一轮自动用千问重派 | 见下面「额度用尽（手动）」 |
| Codex 实现 worker 停在用量上限（`You've hit your usage limit … try again at <时间>`） | **orca-flow 自动处理**：写 `codex-exhausted`、停掉它、同一轮在原 worktree 改派 Sonnet | 不用动手；日志有「Codex 额度用完，到 <时间> 为止 → #N 改派 Sonnet」 |
| Neon 实现、返工或验收 worker 停在额度上限（`Individual quota reached … Resets in <时长>`） | **orca-flow 自动处理**：写 `neon-exhausted`、停掉它、同一轮在原 worktree 改派 Sonnet | 验收任务保留原任务书和 head；日志有「Neon 额度用完，到 <时间> 为止 → #N 改派 Sonnet」 |
| `orca-flow status` 里某行 `requiresAction` | 按它给的 `nextAction` argv 处理 | 只认 `exited` 等正证据；`unverifiable` 是「不知道」，不是「死了」 |

**火山额度用尽（手动，ACC-harness-orca-07）**：发现途径是 `orca-flow status` 里它 `requiresAction`，或 `orca orchestration worker-read --dispatch <id> --source auto` 末尾是额度报错。1 token 探测在火山额度用尽时仍可能返回 200，写了冷却文件后，下一轮会跳过火山。

```bash
S=~/.orca/versekit-state
# 火山（验收）：到期时间取报错里的 reset at；解析不出按 5 小时
printf '%s\t%s\n' "$(date -v+5H +%s)" "$(date -v+5H '+%F %T')" > $S/volc-exhausted
orca orchestration worker-stop --dispatch <id> --json      # 有额度报错这个正证据才 stop
```

（Codex 不在这里：orca-flow 每轮自己读在跑的 Codex worker 屏幕末尾，认出用量上限就写 `codex-exhausted`、停掉、同一轮改派 Sonnet，不再要协调器手写。Codex 自带的 `Tip: … /usage … usage limit resets` 提示行不算用完。）

冷却文件格式统一为「到期 epoch 秒<TAB>到期时间文本」。火山冷却期间，`bin/dsh-model.sh` 跳过火山并探测千问。手动停掉的火山验收 Task 在 Orca 里是 `blocked`，下一轮 `orca-flow` 会为同一 head 重新选通道并派出。

人做的决定必须落成 issue 评论或口径修改——worker 重新派工时只看得到 issue，看不到聊天。
铁律：空等和超时是 checkpoint，不是失败；只有正证据（`exited`）才能 stop / abandon。

## 4. 人说「不满意」——翻译成动作

人说的话是模糊的，你的职责是**问到能落成下表某一行为止**，然后执行并复述。

| 人的意思 | 动作 |
|---|---|
| 某个 PR 做得不对（有具体差距） | `node bin/agentctl.mjs reject --issue N --item ACC-xxx --expected … --observed … --repro …`；回原 PR 同一分支，3 轮封顶 |
| 差距不在 ACC 里（口径没写到） | 先改 issue 口径（补 ACC id），再 reject；**条目外的"我觉得"不能阻塞合并** |
| 方向错了、这个 issue 不该做 | 关 issue 并写明原因；必要时开新 issue |
| 先停一下 | 加 `hold:human`；**不要手改 `s:*`**（会被下一轮覆盖） |
| 想看现在做成什么样 | 告诉人在哪个 worktree、用 8787 端口起 `npm run serve`；不要替人审美 |

不接受的做法：直接对 worker 下指令；不留记录的口头改动；因为"人好像不满意"就自己决定重做。

## 5. 写新 issue（四块缺一不可）

1. **要做什么**（一句话目标）
2. **口径**：验收条目，每条有 ACC id，且能在 `docs/design/ACCEPTANCE.md` 里 `grep` 到
3. **涉及与不可动**：改哪些文件/模块，不改什么（api 形状、schema、`commands.mjs` 命令定义）
4. **完成定义**：可观察的证据

「涉及」列出要改 `packages/core/src/` 下的 `commands.mjs`、`schema.sql`、`store.mjs`、`handlers.mjs`、`daemon.mjs`，或 `packages/relay/` 时，在 issue 的「验收口径」里单列 `- [ACC-arch-09]`。漏列时，`agentctl tick` 会显示「补口径」，认领也会跳过这张单。

实现者在 PR 正文用 `##` 或 `###` 写一个含「六问」的标题，例如 `## ADR-0005 §13 六问`，在该节用 `1.` 到 `6.` 各写一条非空答案。不适用的题也要写明原因。`agentctl merge --pending` 缺任一答案会拒绝合并，只检查这个小节里的编号。问题见 [ADR-0005 §13](adr-0005-saas-architecture.md#13-架构验收进-ci也进每个实现单的口径)。

### 三态：`s:triage` → `s:queued` → `s:ready`

| 状态 | 意思 | 谁动它 |
|---|---|---|
| `s:triage` | 还没写口径 | 协调器写好口径；`orca-flow` **不碰** |
| `s:queued` | 口径已写好，排队等派 | 协调器写好**先给人确认**，人说可以就转 `s:queued`（`agentctl set --issue N --to queued`） |
| `s:ready` | 可派工 | **`orca-flow` 自动放行**，协调器不再手动转 `s:ready` |

每轮 `orca-flow tick` 派工前：活着的实现 / 返工 worker 少于 `FLOW_LANES` 时，按顺序（`prio:high` 优先，其余按 issue 号）把能派的 `s:queued` 转成 `s:ready`，同一轮就派工。
跳过的不卡后面的，原因写进 `orca-flow.log`：依赖没完成（正文写 `**依赖**：#X`）、口径里有 ACCEPTANCE.md 查不到的 id、涉及核心文件却缺 ACC-arch-09。
**issue 正文里出现的每个 ACC id 都算本单口径**（合并闸门逐条核对），说明文字里不要写别的单的 ACC id。
`prio:high` label 只影响排队顺序。想让某张单先做，打 `prio:high`，不要手动转 `s:ready` 插队。

## 5.1 选哪个模型（省 Claude 额度）

写新 issue 时按下表打 label，并在 issue「涉及」下一行写明理由。**拿不准就按更便宜的一档，做不过再升。**

| 档 | label | 通道 | 适合 | 例子 |
|---|---|---|---|---|
| 默认 | （无 label） | **Codex**（Orca 原生 `--agent codex --model gpt-6.2-sol`）；额度用完 orca-flow 自动切 Sonnet | 绝大多数后端 / 脚本 / 测试 / 文档单；口径写得死、不靠看图判断 | 核心逻辑、CLI、适配器内部、不稳定测试排查 |
| Sonnet | `model:sonnet` | Claude Sonnet | 要读懂跨模块逻辑、改适配器、新功能，Codex 做不好或不该占 Codex 额度的单 | 手机交接页的交互逻辑；新适配器能力；账号登录流程 |
| 设计 / 出图 | `model:neon` | agy 的 Neon（Orca agent `antigravity`，`--model gemini-4-neon-high`，`NEON_MODEL` 可改） | 设计稿、页面视觉、出图、截图对照这类设计活 | 页面还原；封面图；设计稿落成页面 |
| 简单活 | `model:deepseek` | opencode + DeepSeek（火山优先，千问兜底） | 口径写得很死、改动小、模式固定、有现成测试可对照 | 改文档与验收口径；补测试；改脚本里的一个分支；按已有模式加一条命令或字段；改文案 |
| 难单 | `model:opus` | Claude Opus | **须人点头**；只在 Sonnet 反复做不过且原因是推理难度时用 | 状态机重构；并发与时序类缺陷 |

规则：
- 验收 worker 优先用 DeepSeek；火山和千问都不可用时改用 Neon。Neon 不可用、处于冷却期，或工单带 `model:neon` 时，验收改用 Sonnet。见 ACC-harness-route-05、07。
- **默认 Codex**（2026-11-24 所有者：「worker 可以先让codex去做，额度用完了再切换成sonnet，设计方面的活、出图啊之类的可以让agy的neon模型去做」）：
  - 没有 model label 的实现 / 返工单都先走 Codex；`model:codex` 只是旧写法，效果和默认一样。「同一时间最多 1 个 Codex worker」已取消，并行上限仍是实现 2 个（`FLOW_LANES`）。
  - **不适合 Codex、要打 `model:sonnet` 或 `model:neon`**：界面还原、要看设计稿的单 → `model:neon`；对外文案、跨模块推理重的单 → `model:sonnet`。须人拍板的单照旧由人定。
  - 返工 round 1 仍走 Codex，round ≥ 2 自动升 Sonnet；同时带 `model:opus` 时 Opus 优先。
  - Codex 没装、`codex login status` 显示未登录、或冷却期内 → 该单自动改派 Sonnet，日志写原因。探测只看 `command -v codex` 与 `codex login status`，**不跑 `codex exec`**（一次最小请求约 1.2 万 token）。
  - **额度用完由 orca-flow 自动处理，不再要协调器手写 `codex-exhausted`**：每轮读在跑的 Codex worker 屏幕末尾，认出用量上限提示就写冷却（解析不出时间按 5 小时）、停掉它、同一轮在原 worktree 改派 Sonnet 接着做（新 Task 标题带 `sonnet` 后缀），冷却期内新派的单直接走 Sonnet，到点自动恢复 Codex。
  - 模型用 `CODEX_MODEL`（默认 `gpt-6.2-sol`）；本机 Codex 默认是最费额度的 gpt-6.2-astra，别用默认。不要改 `~/.codex/config.toml`（用户全局配置）；若真机发现停在信任目录或权限确认，要改配置前先问所有者。
- `model:sonnet`：强制 Sonnet，不碰 Codex。
- `model:neon` 的实现与首轮返工走 `--agent antigravity --model gemini-4-neon-high`，第 2 轮起用 Sonnet。`agy` 缺失或冷却期间，改派 Sonnet。选路只检查 `command -v agy` 和冷却文件。界面单的任务书包含 ACC-v3-fid-08 证据包要求。
- orca-flow 按 Neon 的 `Resets in` 时长写 `$STATE_DIR/neon-exhausted`，格式为「到期 epoch 秒<TAB>到期时间文本」。解析不出时长时按 5 小时冷却。到期自动恢复 Neon。
- `model:opus` 仍须人点头，只靠显式 label。
- `model:deepseek` 的返工第 2 轮起自动升到 Sonnet；Opus 只靠显式 label，返工轮次不再自动升。
- 不要为了省事把"改页面""动适配器"这类放 DeepSeek；DeepSeek 做砸的成本（返工、真机重试）比省下的额度高。

## 6. 模型与通道（供你解释给人听）

- 验收依次选火山 DeepSeek `deepseek-v4.1-flash`、千问 DeepSeek `deepseek-v4.1-flash-1017`、Neon、Sonnet。工单带 `model:neon` 时，验收跳过 Neon。
- 实现 / 返工默认用 Codex，Codex 不可用时切 Sonnet。`model:sonnet` 强制 Sonnet，`model:neon` 的设计和出图单优先用 Neon，`model:deepseek` 的简单活由 `bin/dsh-model.sh` 在火山和千问之间选，两者都不可用时本轮不派这类实现单。完整选路见 §5.1 和 `bin/worker-channel.sh`。
- 协调器用 Claude。

## 7. 汇报格式

回合结束时逐 issue 汇报：**结果 · 证据（PR/评论链接）· 未解决的阻塞**。没有证据的不叫完成。
