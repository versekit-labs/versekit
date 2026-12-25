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
| 执行 | Orca 原生 | Task 与依赖、`worker-start` 放置（`--worktree new-child --base-branch origin/main` 由 Orca 在协调器下建目录）、交活后复用同一终端、`worker-list` 的 liveness / attention、`worker-release` |
| 判断 | 协调器（你） | 回答 worker 提问、裁定口径、向人汇报；不写业务代码 |

Orca 不做验收、不管合并（核实过 1.4.237 全部命令）：验收是派一个独立的 DeepSeek worker 写判定，合并只走 `agentctl merge` 的闸门。
本仓库是**公开**的，谁都能看到 issue、PR、评论和附图。里面不写：用户说的原话、邮箱、姓名、账号名、机器名和地址、密钥；截图先遮掉这些再贴。要引用用户反馈时，用自己的话写现象。
main 上有一条规则集（必须走 PR、只能 squash、四项检查必过），但它不检查验收判定，也不含两项 `npm test`，所以**任何 PR 都不手动 `gh pr merge`**，包括协调器自己的文档 PR，合并只走 `agentctl merge`。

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
| 2 回收 worktree | GitHub 确认 issue 已关闭、worker 终端已回收、Git 检查通过后，执行 `worktree rm --force`。只剩 Setup 终端时可回收，同一目录的同一跳过原因只记一次 |
| 3 放行 | 实现 / 返工在跑的少于 `FLOW_LANES`（默认 2）时 `agentctl release-queued`：`s:queued` → `s:ready` |
| 4 验收 | `s:review` 且当前 head 没有判定：建 Task `vk#N 验收 <head7>`，在**本单的 worktree** 里起 opencode（DeepSeek，`bin/worker-channel.sh` + `bin/opencode-model.sh` 选路），同时最多 `FLOW_ACCEPT_MAX`（默认 1）个 |
| 5 返工 | `s:changes`：`agentctl claim --role rework`，建 Task `vk#N 返工 r<k>`；原实现终端还保留着、进程活着就 `worker-start --terminal <它>` 复用，否则在本单 worktree 起新 agent |
| 6 实现 | `s:ready`：`agentctl claim --role engineer`，建 Task `vk#N 实现`，复用本单 worktree 或新建 `issue-N`，再 `worktree set --issue N` 把单子挂到 Orca 卡片上 |

实现、返工、验收都优先复用本单已有 worktree。需要创建时，`worker-start --from <协调器终端> --worktree new-child --base-branch origin/main` 让 Orca 使用协调器所在的 worktree 作父级，用 `orca worktree list --json` 的 `parentWorktreeId` 核对。

根目录 `package-lock.json` 由建 worktree 时的 `npm install` 生成，已在 `.gitignore` 里，worker 不用处理。回收时允许丢掉它（未跟踪或被忽略都算），以及受忽略的依赖、构建产物和缓存。已跟踪的锁文件改动、子目录里未跟踪的锁文件、其他待提交改动和远端没有的提交都会拦住回收。旧 worker 已结算、没有资源记录，且 Orca 查证其终端句柄已失效时，历史保留状态不会拦住回收。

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
| `s:triage` | 还没写口径，或在等架构把关 | 协调器写好口径，有风险的单先过下面的「架构把关」；`orca-flow` **不碰** |
| `s:queued` | 口径已写好，排队等派 | 协调器写好**先给人确认**，人说可以就转 `s:queued`（`agentctl set --issue N --to queued`） |
| `s:ready` | 可派工 | **`orca-flow` 自动放行**，协调器不再手动转 `s:ready` |

每轮 `orca-flow tick` 派工前：活着的实现 / 返工 worker 少于 `FLOW_LANES` 时，按顺序（`prio:high` 优先，其余按 issue 号）把能派的 `s:queued` 转成 `s:ready`，同一轮就派工。
跳过的不卡后面的，原因写进 `orca-flow.log`：依赖没完成（正文写 `**依赖**：#X`）、口径里有 ACCEPTANCE.md 查不到的 id、涉及核心文件却缺 ACC-arch-09。
**issue 正文里出现的每个 ACC id 都算本单口径**（合并闸门逐条核对），说明文字里不要写别的单的 ACC id。
`prio:high` label 只影响排队顺序。想让某张单先做，打 `prio:high`，不要手动转 `s:ready` 插队。

### 架构把关：有风险的单，排队前先评

所有者 2026-12-25 同意，先人工试一周（到 2027-01-01 左右）。当时已排队或在做的单不追溯。试行期间不改脚本，也不加标签。

在 `s:triage` 写口径时按**行为变化**分流。改动行数、优先级、用哪个模型都不决定风险。左栏任一行命中就先评，右栏只有在左栏全都没命中时才免评。

| 排队前必须评 | 通常直接走 |
|---|---|
| 新增或改变表、列、索引、唯一键、迁移、数据归属、保留和删除规则 | 在现有用户范围内修排序、显示格式，补查询测试 |
| 增删命令，改变参数、返回、权限、幂等、远程入口、跨包接口或设备协议 | 按现有命令接按钮，修不改变含义的提示 |
| 改状态迁移、终态、重试、队列领取、发布确认、风控、账号绑定或执行职责 | 修适配器选择器，保持同一操作、回读和失败语义 |
| 新增跨层读写、凭证访问、对外传输、第三方服务、运行时依赖或信任边界 | 包内整理、离线样例、脱敏日志排版 |
| 改部署拓扑、入口白名单、备份恢复、更新信任、回滚、派工与合并权限 | 按既定办法发版，纯文案或样式修正 |

1. **送审**：单留在 `s:triage`。给架构师看脱敏后的目标、影响范围、现行规则和证据、拟改行为、验收办法。拿不准时只问有疑问的那条边界。
2. **结论写回单里**：约束写进「涉及与不可动」，能验证的条件写进口径和完成定义。口径里单列 `- [ACC-arch-09]`，PR 照旧答六问。第一问按「哪一端持有数据，谁能写，经过哪个入口，如何隔离不同用户和设备」来答。
3. **三种结论**：
   - 通过：照原流程给人确认，再转 `s:queued`。
   - 需补证据：补齐缺项，只复核差异。
   - 需所有者决定：写清选择、影响和建议，等明确答复。

   后两种留在 `s:triage`，其他单照走。**没有回复不算通过。** 改蓝图或跨工作流接口，要先提 ADR。
4. **同一方案拆成多单**：可以引用同一份结论，逐单写明适用哪部分。范围没变就不重评。
5. **做到一半要越过「不可动」**：实现者先停下相关改动并用 `ask` 提问。协调器通知在跑的 worker 暂停，需要人决定时加 `hold:human`。架构师只看新增部分，结论写回单里再继续。验收时才发现越界，已有口径的按条目打回，缺口径的先补再判。

架构师不进 Run，不改状态，不派工，不做验收判定。

**试行记录**：在对应的 issue 下评论，每条以「架构复核」开头，只写脱敏内容，不写反馈原文。

| 记什么 | 写法 |
|---|---|
| 等待时间 | `架构复核 · 通过（或需补证据、需所有者决定）· 送审 <时间> · 答复 <时间> · 依据 <文件:行> · <约束>` |
| 小修误拦 | `架构复核 · 误拦 · <为什么本来不用评>` |
| 验收才发现的越界 | `架构复核 · 越界 · <越过哪条，当初为什么没拦住>` |

试行结束时搜「架构复核」统计三项数字，报给所有者，由所有者决定留不留。

## 5.1 选哪个模型

写新 issue 时按下表打 label，并在 issue「涉及」下一行写明理由。

| 档 | label | 通道 | 适合 | 例子 |
|---|---|---|---|---|
| 默认 | （无 label） | Codex → Neon → DeepSeek | 口径明确的后端、脚本、测试、文档 | 核心逻辑、CLI、适配器内部、不稳定测试排查 |
| 设计 / 出图 | `model:neon` | Neon → Codex → DeepSeek | 设计稿、页面视觉、出图、截图对照 | 页面还原、封面图 |
| 简单活 | `model:deepseek` | opencode + DeepSeek（火山优先，千问兜底） | 口径明确、改动小、有现成测试可对照 | 补测试、改文案、按已有模式加命令或字段 |

- 上表适用于实现和首轮返工。`model:codex` 是默认档的旧写法。`model:sonnet` 和 `model:opus` 已停用，路由时忽略这些 label 并记日志。实现与返工共用 `FLOW_LANES`（默认 2），Codex 可占多个名额。
- 第 2 轮返工起按上一轮实际交活通道换模型。Codex 换 Neon，Neon 换 Codex，对侧不可用时用 DeepSeek，都不可用时仍由上一轮的通道返工。上一轮用 DeepSeek 时先试 Codex，再试 Neon。旧任务缺少交活记录时按对应档的首选通道推断。返工可复用所选模型对应的原终端。
- `model:deepseek` 的实现和首轮返工在火山与千问均不可用时本轮停派。第 2 轮起只用 Codex 或 Neon，先试与上一轮不同的那个，均不可用时停派。
- Codex 用 Orca 原生 `--agent codex --model gpt-6.2-sol`，可用 `CODEX_MODEL` 覆盖。可用性看冷却文件、`command -v codex` 和 `codex login status`。
- Neon 用 Orca 原生 `--agent antigravity --model gemini-4-neon-high`，可用 `NEON_MODEL` 覆盖。可用性看冷却文件和 `command -v agy`。界面单的任务书带 ACC-v3-fid-08 证据包要求。
- orca-flow 按「到期 epoch 秒<TAB>到期时间文本」记录额度冷却，时间到期后恢复选路。Codex 从 `try again` 取恢复时间，Neon 从 `Resets in` 取时长，解析不出均按 5 小时。DeepSeek 按活跃模型写 `volc-exhausted` 或 `qwen-exhausted`，解析不出恢复时间按 1 小时。
- 启动失败或额度用尽后，orca-flow 在原 worktree 尝试改派。Codex 优先换 Neon，Neon 优先换 Codex，对侧不可用时试 DeepSeek。DeepSeek 实现耗尽额度先试备用通道，再试 Codex 和 Neon。没有可用候选时本轮停派，恢复原排队状态并记录「⚠ 需要协调器：没有可用的非 Claude 通道」。
- 遇到信任目录或权限提示，需要修改用户全局配置时先问所有者。

## 6. 模型与通道（供你解释给人听）

- 派工只用 Codex、Neon（agy）和 DeepSeek（opencode）。验收依次尝试火山 DeepSeek `deepseek-v4.1-flash`、千问 DeepSeek `deepseek-v4.1-flash-1017`、Neon、Codex，跳过最近一次实际交活的模型。
- 验收改派仍排除交活模型。Codex 或 Neon 额度耗尽时先试对侧，再试 DeepSeek，DeepSeek 额度耗尽时依次试 Neon 和 Codex。改派沿用原任务书和 head。没有可用的独立验收模型时保留 `s:review` 并提示协调器。
- 第 2 轮返工起先换一个模型。另外两个通道都不可用时，仍由上一轮的 Codex 或 Neon 返工，日志写明另外两个为什么不可用。没有交活记录时按 label 推断上一轮的通道。上一轮的通道也额度用完、本轮停用、Codex 未登录或找不到 `agy` 命令时才停派；选路不查 `agy` 的登录，没登录要到启动时才会发现，启动失败时按 §5.1 改派。`model:deepseek` 的单从这一轮起不选 DeepSeek（完整规则见 §5.1）。
- 所有者同意时可以限期让 Codex 验收 Codex 的单：在 `~/.orca/versekit-state/codex-self-accept` 写「到期 epoch 秒<TAB>到期时间文本」。只在独立通道都不可用时生效，验收另开 Codex 会话，日志写明期限。到期自动恢复原规则，没有所有者同意不写这个文件。

## 7. 汇报格式

回合结束时逐 issue 汇报：**结果 · 证据（PR/评论链接）· 未解决的阻塞**。没有证据的不叫完成。
