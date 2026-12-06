# Orca 协作工作流手册（给其他项目抄）

来源：versekit 2026-11-12 的真实会话。**每一条都标了验证状态**：
✅ 本次实际跑通 · ⚠️ 跑过但有坑 · ❌ 已知坏的 / 还没验证。没标 ✅ 的不要当成已经可靠。

更细的机制与踩坑历史见 `docs/ORCA-TEAM-PLAYBOOK.md`；官方权威说明用
`orca skills get orchestration --full` 读，**以它为准，本手册只是项目落地经验**。

## 1. 先弄清四个角色

| 角色 | 谁 | 干什么 | 不干什么 |
|---|---|---|---|
| 人 | 你 | 定目标、批口径、验收体验 | 不指挥 worker |
| 协调器 | 一个 Claude 会话，**唯一和人对话的 agent** | 拥有 Run 和收件箱；写 issue、转述、汇报 | 不写业务代码、不私聊 worker、不手改状态 label |
| worker | dsh/其他 agent 的终端 | 在自己的 worktree 里做一个 Task，PR 带证据包，`worker_done` 收尾 | 不改 label、不合并、不给自己发通行证 |
| 脚本 | `bin/cycle.sh` + `bin/agentctl.mjs` | 机械活：迁移、派工、验收派工、合并 | 不做产品判断 |

事实源只有一处：**GitHub issue label**（`s:triage → ready → doing → review → accept → done`，外加
`s:changes`、`s:blocked`、`hold:human`）。Orca 的 Run/Task/Dispatch 是临时执行态，重启即失，不做审计。

## 2. 一次性配置

1. 仓库放 `AGENTS.md`（身份、不可违反的约束、命令、提交规范）和 `docs/COORDINATOR.md`（协调器行为准则：能做/不能做表、开场四条命令、收件箱处理表、写 issue 四块）。✅
2. 验收口径写在 `docs/.../ACCEPTANCE.md`，**每条带稳定 id**（`[ACC-xxx-01]`）。issue 的口径只能引用这里能 grep 到的 id；id 不改，文案可以演进。✅
3. 建一个 Run 并把 id 存文件，之后所有命令引用它：
   ```bash
   orca orchestration run-create --objective "<项目> 多 agent 协作" --json
   # 把 run id 写入 ~/.orca/<project>-run-id
   ```
4. 给 worker 准备一个**已配好的**终端 profile。未配置的 dsh 会停在引导页，注入的 prompt 被当成引导输入吞掉，worker 永远不干活。本项目用 `bin/worker-up.sh`（起终端 → 等 `tui-idle` → 发 Esc 跳 landing page）。⚠️ 这个 Esc 是 hack，TUI 一变就会破。
5. GitHub 操作用固定身份，**不要 `gh auth switch`**（全局状态会污染别的项目）：`bin/ghx <...>`。✅

## 3. 协调器每次会话开场 ✅

```bash
RID="$(cat ~/.orca/<project>-run-id)"
orca orchestration run-use --id "$RID"                 # 绑定 Run，成为收件箱所有者
node bin/agentctl.mjs tick                              # 今天谁该动、为什么
orca orchestration check --run "$RID" --json            # 先处理收件箱
orca orchestration worker-list --run "$RID" --json      # 看 projection.attention
```

然后三五句话告诉人：几个 issue 在什么状态、有无 `s:blocked`/`hold:human`、收件箱有什么要人决定。
**先处理收件箱，再接人的新话题。**

## 4. 写 issue（四块缺一不可）✅

1. 要做什么（一句话）  2. 口径（ACC id）  3. 涉及与不可动  4. 完成定义（可观察证据）

写完先让人确认，再 `agentctl set --issue N --to ready`。**一次只放 1 个 `s:ready`**。
`agentctl tick` 会把口径不全的 issue 标成「补口径」，不会派工。

## 5. 派工

### 5.1 正路：官方 loop（协调器自己在 Orca 终端里）

```bash
orca orchestration worker-start --run "$RID" --task <task_id> \
  --terminal <已配好的终端 handle> --worktree path:<worktree 绝对路径> --json
```
- 成功回执里有 `dispatchId`、`stage: input_accepted`、`effects` 里 `terminal reused` / `dispatch_input accepted`。✅
- 派出去之后 `agentctl set --issue N --to doing`，并把 `dispatch → issue` 的对应记下来（本项目写在 `~/.orca/<project>-state/dispatch-<id>.json`）。没有这份对应，收到 escalation 时不知道是哪个 issue。✅
- 然后在后台等：
  ```bash
  orca orchestration check --run "$RID" --wait --types "worker_done,escalation,question,merge_ready" --timeout-ms 900000 --json
  ```
  **空等和超时是 checkpoint，不是失败。** 连续三次空等后再 `worker-list` 看 `projection.attention`。

### 5.2 脚本路：`bin/cycle.sh`（六段：迁移 → 合并 → 派工 → 验收派工 → 消费消息 → 结算）⚠️

由 Orca automation 每 10 分钟触发：
```bash
orca automations list --json        # 看 enabled、rrule、precheck.command
orca automations runs --id <id> --json   # 看每轮 status
```
状态含义：`dispatched` = precheck 通过；`skipped_precheck` = precheck 退出码非 0，**整轮没干活**。

## 6. 处理收件箱（逐条处理完再 ack）

| 消息 | 动作 |
|---|---|
| `worker_done` succeeded | 记一笔；Task/Dispatch 已自动结算，不要再 `task-update` |
| `worker_done` failed / `escalation` | issue 置 `s:blocked` + `hold:human`，当面转述 |
| `merge_ready` | `agentctl merge --pending`（双门禁：verdict PASS + 五项 CI 全绿 + ACC 逐条覆盖） |
| `question` | 能从 issue 口径答就 `reply`；涉及产品判断问人 |

结束回合前：`worker-list --run "$RID" --terminal-state reclaimable --json` 必须为空（要么复用、要么 `worker-retain`、要么 `worker-release`）。✅

## 7. 人说「不满意」→ 翻译成动作

| 人的意思 | 动作 |
|---|---|
| 某 PR 做得不对（有具体差距） | `agentctl reject --issue N --item ACC-xxx --expected … --observed … --repro …`，回原 PR 同分支，3 轮封顶 |
| 差距不在 ACC 里 | 先补口径（新增 ACC id），再开 issue；**条目外的"我觉得"不能阻塞合并** |
| 方向错了 | 关 issue 写原因 |
| 先停一下 | 加 `hold:human`，不要手改 `s:*` |

## 8. 已踩坑（按严重度）

1. ❌ **automation 的 precheck 不在任何 Orca 终端里跑。** `cycle.sh` 开头 `orca orchestration run-use` 会报
   `no_active_sender_terminal` 然后 `exit 1`，自 09:50 起整轮派工/合并/验收/收消息全停，且无人知晓（本项目 issue #62）。
   **教训：任何需要"发送方终端"的命令都不能放进无终端的定时脚本里；脚本失败必须让人看得见。**
2. ⚠️ **`worker-start` 偶发失败，脚本把 stderr 丢了**（`2>/dev/null`），日志只剩一句"失败"。同一 Task 带同一终端重试一次成功。
   **教训：永远保留 stderr；官方规定失败后先读回执的 `failedStage` / `residualResources`，不要盲目重来。**
3. ⚠️ **失败派发留下孤儿 task**（`ready` 但没有 Dispatch）。重试时复用同一个 task，不要重新 `task-create`。
4. ⚠️ **验收锁按 issue 号、TTL 45 分钟**：打回后想立刻复验，先删对应 `accept-<issue>.lock`。
5. ⚠️ **两个 worktree 同时 `npm run serve` 会抢 8787。** 约定：实现方 8787，验收方 8788。
6. ⚠️ **闸门只查它写进去的东西。** 本项目 `design:check` 全绿，页面却因 JS 语法错误整页卡在"正在加载"（issue #59/#60）。
   **教训：真实打开页面，看控制台；"检测器 0 条"不等于产品成立。**
7. ⚠️ 不要在没和人说的情况下往他们的真实数据里写东西（我为了复现 bug 建了一个探针账号组，只能事后改回当前组，系统还不能删组）。
8. ⚠️ 不要把并发开太早：先把"一个 issue 走完"练熟。

## 9. 最小验收清单（换项目时逐条自检）

- [ ] `orca status --json` 正常，Run 已建，id 已存文件
- [ ] 协调器开场四条命令能跑通，收件箱可 `check`/`ack`
- [ ] `worker-start --task … --terminal …` 成功，worker `liveness: live`
- [ ] 一个 issue 走完 `ready → doing → review → accept → done`，PR 证据包被脚本解析
- [ ] `heartbeat`、`worker_done`、`question/reply`、`verdict` 各至少出现一次
- [ ] 制造一次 FAIL，确认 `s:changes` → 回同分支 → 再 PASS
- [ ] automation 至少连续两轮 `dispatched`，**且日志里能看到它真的在派工，不是"没有可派的活"**
- [ ] 故意让一步失败，确认有人能看到（不是静默）
- [ ] `reclaimable` 为空，没有孤儿 task、僵尸终端

## 10. 本手册目前没验证过的部分

- ✅ 已走通：派工 → worker 开 PR → `worker_done`（带 taskId/dispatchId/outcome）→ 协调器 check/ack → `tick --apply` 转 review → 手动 `cycle.sh` 派出验收 worker（#59 / PR #63）。
- 尚未走到：验收 verdict → `agentctl merge` → `s:done`。
- #62 的修复是否真的让 automation 恢复。
- 验收换成 Claude（现在验收也是 dsh）的效果。

走通以后回来把 ❌/⚠️ 改成 ✅，并更新本节。
