# 交接：versekit 协调器（2026-11-15）

给新开的协调器 session。**本文件不提交**；接手、读完后可以删掉。
产品设计在另一个 session 讨论，交接页是 `/Users/openclaw/orca/projects/versekit/docs/HANDOFF-2026-11-15.md`。它定下结论、开出 issue 后，这边负责派工。

## 0. 先读

1. `docs/COORDINATOR.md`：协调器职责、收件箱处理、写 issue 的四块、§5.1 选模型三档。
2. `AGENTS.md`：GitHub 身份（只用 `bin/ghx`，**禁止 `gh auth switch`**，不用 `creator-omnikit`）。
3. `docs/design/ACCEPTANCE.md` 开头的**真机红线**。
4. memory 索引：`~/.claude/projects/-Users-openclaw-orca-projects-versekit/memory/MEMORY.md`。

## 1. 用户偏好与红线

- 一律用中文回复；小事别问（"别再问"），大决定要问。
- **不要用 Opus**（额度不够）。实现默认 Sonnet；简单活打 `model:deepseek` 走 opencode + DeepSeek；验收始终是 DeepSeek。
- **真机红线**：用户确认封号根因是开发机 Mac mini（英国）和手机（美国）同时用号、IP 来回跳。所以**这台 Mac mini 上的任何 agent 都不对任何平台的真实账号做登录、发布、体检、采集**，只用 stub、fixture、隔离的假账号。需要真实账号的验证写进 PR 的「待人工」，由用户在**与手机同网的另一台 Mac**（已有 Node 22 和 git）上做。
- 小红书**正常发**，但只在用户自己的电脑上发，开发机上不发。
- 不要关用户的登录浏览器（`~/.local/state/versekit/browser/` 下的 Chrome）。不读、不打印任何 cookie 的值。
- 协调器不写业务代码，不和 worker 私聊，不手改 `s:*` label（用 `node bin/agentctl.mjs`）。`hold:human` 可以手加。

## 2. 运行机制

- Run：`run_bb1ce736a2de`（`~/.orca/versekit-run-id`）。协调器 worktree：`/Users/openclaw/orca/workspaces/versekit/coordinator`，detached 在 `origin/main`。
- **启动派工循环**（脱离终端）：
  ```
  (nohup bin/coordinator-loop.sh --max 2 >> ~/.orca/versekit-state/coordinator-loop.log 2>&1; echo "LOOP_EXIT=$?" >> ~/.orca/versekit-state/coordinator-loop.log) >/dev/null 2>&1 & disown
  ```
  退出码：0 没活了；10 有消息要协调器判断（日志里给出 `--ack delivery_…` 命令）；11 worker 需要关注；12 取消或出错；13 没活可派但 `s:triage` 有积压。每轮完整输出在 `~/.orca/versekit-state/cycle-rounds.log`。
- **循环在跑时不要动协调器 checkout**（bash 是边读边执行脚本的）。任何合并后先停循环（`pkill -f "bin/coordinator-loop.sh --max 2"`），`git fetch && git checkout --detach origin/main`，再重启。
- **派工检查读的是协调器本地的 `ACCEPTANCE.md`**。合并新的 ACC 条目后不更新 checkout，issue 会被判为"引用了不存在的条目"而跳过。
- 协调器自己改文档：**另开 worktree**（`git worktree add -b docs/<名字> /Users/openclaw/orca/workspaces/versekit/docs-<名字> origin/main`），开 PR，等检查变 `CLEAN` 再 `bin/ghx pr merge N --squash --delete-branch`，然后删掉这个 worktree。推送偶尔遇到 SSL 抖动，重试即可。
- 回答 worker 的提问：`orca orchestration reply --run $RID --id <msg> --body …`；确认收件：`orca orchestration check --run $RID --ack <delivery> --json`。
- 验收判 FAIL 并且结论已经发在 PR 上的 escalation 属于机械流程，直接 ack 后重启循环，它会自动进返工。
- issue 的「涉及」要写成 `- 改：\`路径\`` / `- 新增：\`路径\``，否则 claim 会按串行处理，不能并行。
- 环境原因的 FAIL 用 `node bin/agentctl.mjs void --issue N --reason …`，不计返工轮次。
- 模型通道：opencode 的默认模型写在 `~/.config/opencode/opencode.json`（由 `bin/opencode-model.sh` 维护）。火山用环境变量里的密钥，千问在 opencode 凭据库里。

## 3. 当前状态（2026-11-15）

**派工循环已停**（上次 LOOP_EXIT=0），没有在跑的 worker。

| issue | 内容 | 状态 | 下一步 |
|---|---|---|---|
| #102 / PR #116 | 账号状态显示上次检查时间；发布前真实检查登录 | `s:accept`，验收通过 | 启动循环或跑 `node bin/agentctl.mjs merge --pending` 合并 |
| #96 / PR #98 | 小红书已发布却判为失败，失败可重试会重复发帖 | `s:blocked` + `hold:human` | 小红书恢复正常发后**优先解冻**。第 1 轮 FAIL（评论 6873835126）：成功结果可见性是"公开"且没有 state，触发 AdapterContractError 并重试；`result_unconfirmed` 没落进 notify_pending。#93 已合并，返工前先合 main。真机部分改成「待人工」 |
| #101 / PR #115 | 小红书扫码登录（无头取码，不弹窗） | `s:review` + `hold:human` | 机械项和 CI 已过，只剩真人扫码。ACC-account-06/07 的真机扫码要改成**用户在自己电脑上做**（开发机上扫码登录就是这次封号的原因），改完口径再解冻 |
| #35 | 早先冻结 | `s:ready` + `hold:human` | 不动 |
| #120 / PR #124 | 交给手机 | 已关闭 | 用户否掉了，ACC-handoff-* 已作废 |
| #123 / PR #125 | `model:deepseek` 简单活通道 | 已合并 | — |

**待开的 issue**（等产品 session 定稿，或用户直接说开）：
- 试用脚本 `bin/try-pr.sh <PR号>`：在用户那台 Mac 上拉 PR 到独立目录，独立数据目录启动，列出待人工清单。适合 `model:deepseek`。
- 安全预算（PLAN R10）：每账号每天发布、登录、体检的上限。
- 开发机保护：标记为开发机时拒绝操作真实账号。

## 4. 遗留与清理

- 8787 端口上 #102 返工留下的测试服务（pid 40342）已由用户停掉（2026-11-15），现在没有任何 vk 守护进程在跑。
- **用户的 versekit 守护进程已停**，不要在这台机器上用真实账号数据重启它。
- 可清理的 worktree：`pub93`、`issue93-r6`、`review-91`、`product-design`；`engineer`（#123 已合并）。删之前先 `git -C <路径> status --short`，有改动就别删。
- `@测试` 小红书上 11-14 留下的几篇"图文测试"仅自己可见笔记，**只能由用户在手机上删**，开发机不能碰。
- 两个很老的 PR #18、#19 一直开着，没人处理。
- 本 worktree 下还有一个未跟踪的 `docs/ORCA-HANDBOOK.md`，来历见旧会话。
- 套件 `~/.claude/skills/orca-supervised-workflow/kit` 还没同步 #113、#117、#118、#123 的改动。同步要做三方合并。

## 5. 这几天的教训

- 2026-11-14 协调器误关过一次用户正在登录的 Chrome（见 memory `chrome-keychain-background-session.md`）。
- 收件箱里过期的提问（比如 #101 那条扫码请求）也要 ack，否则循环会一直以退出码 10 停下。
- 用户不在线时，循环会停在退出码 10 等人，曾经空等了将近两小时。协调器在线时要及时处理。
