# Hifabu 剩余改名迁移清单

2026-12-25，按 main @ `0166176` 的仓库内容整理。产品名是 Hifabu，命令是 `hifabu`。范围与历史决定见 [RENAME-HIFABU.md](RENAME-HIFABU.md)，验收口径见 [ACCEPTANCE.md](ACCEPTANCE.md) 的 ACC-brand 各条。

下面各项**都还没有迁移**，执行前要所有者逐项批准。包名、技能、图标和 CLI 入口已在 R6 改完，不在本清单内。

**建议顺序：** R6 合入 → 1 GitHub → 2 Orca。3 安装与数据和 4 飞书 profile 在同一个发布机窗口做。5 协议单独排期。6 旧入口最后删。每项验收通过后再做下一项。

## 1. GitHub 组织与仓库

- **现状：** 2026-12-26 已从 `versekit-labs/versekit` 转移到 `hifabu/hifabu`，仓库 ID、分支、标签、issue、规则都核对一致。旧组织保留，不在旧地址重建仓库。旧的 GitHub Pages 页面随转移失效，不再使用。下面几条是执行前的记录。
- **涉及：** `README.md` 的安装和插件市场命令、`plugins/hifabu/.claude-plugin/plugin.json`、`plugins/hifabu/README.md`、`plugins/hifabu-src/version.mjs`、`site/download/render.mjs`、`site/plugin/render.mjs`、`site/terms/index.html`、`packages/core/test/hifabu-plugin-publish.test.mjs`、`scripts/ci/brand-allowlist.txt`、`AGENTS.md`，以及各机器的 `origin`。
- **依赖：** 所有者确认目标名可用并有管理权限。先清点未合并 PR、CI、ruleset 和密钥。先给 Orca 固定项目名（见第 2 项），因为 `bin/orca-flow.mjs` 会从 `origin` 的仓库名推导项目名。
- **验收：** 新地址能 clone、推分支、跑 CI；README 安装命令和插件市场的新装、更新都通过；旧地址的 clone、raw 下载和永久链接逐个实测，不预设会跳转。
- **回滚：** 改回原组织名和仓库名，恢复各机器的 `origin` 和仓库内链接。旧名在观察期内不得释放或另建同名仓库。

## 2. Orca 两机工作区与派工

- **现状：** 两台协作机器的 Orca 项目目录和工作区目录都以 `versekit` 命名（`<Orca 根目录>/projects/versekit`、`<Orca 根目录>/workspaces/versekit/`）。实际位置执行前到各机器上核实。
- **涉及：** `bin/orca-flow.mjs`、`bin/agentctl.mjs`、`bin/dsh-model.sh`、`bin/worker-channel.sh`、`.orca-kit/`、`docs/COORDINATOR.md`；协调器所在机器的 `~/.orca/versekit-run-id`、`~/.orca/versekit-state`、`~/.orca/versekit-locks`。执行前逐台核实哪台机器上有这些文件。
- **风险：** 项目名决定 Run 文件、状态目录、进程名和 Task 前缀（现为 `vk`）。只改 `origin` 会让派工脚本认不出现有任务，还可能重复派工。
- **依赖：** GitHub 改名前，两机先设 `FLOW_PROJECT=versekit`。迁移时先停 `watch`，等在途任务结束，所有 worktree 的改动都已提交或另行备份。
- **验收：** 两机 `git worktree list` 路径正确；只有一个 `watch` 进程；现有 Run 和任务能认出，没有重复派工；一张测试单走完实现和验收。
- **回滚：** 停新 `watch`，恢复目录、状态文件和 `FLOW_PROJECT=versekit`，用 `git worktree repair` 修复关联，再启动旧 `watch`。

## 3. 安装升级与用户数据

- **现状：** 后台服务的新名是 `com.hifabu.daemon`，旧名 `com.versekit.daemon` 的兼容逻辑保留。以下路径仍是真实现用路径：
  - 程序：`~/.versekit`
  - 配置和平台凭据：`~/.config/versekit`
  - 数据库、日志、浏览器登录态：`~/.local/state/versekit`（含 `vk.db`、`vk.log`、`browser/`）
- **涉及：** `packages/core/src/index.mjs`、`packages/core/src/components.mjs`、`packages/core/src/update.mjs`、`packages/cli/src/service.mjs`、`packages/cli/src/maker.mjs`、`packages/channel-feishu/src/index.mjs`、`deploy/hifabu/install-template.sh`、`deploy/hifabu/install-template.ps1`、`install.sh`。中转配置也用 `.config/versekit`，见 `deploy/volc1/`。
- **依赖：** 先实现 RENAME-HIFABU.md §3 的迁移程序（日志、备份、断电续做、回滚），并在临时 HOME 用数据副本演练。真机执行前停服务、关账号浏览器、备份数据库。`vk` 别名和 `VK_*`、`VERSEKIT_*` 后备的删除另行安排。
- **验收：** 新装、旧版升级、重复运行、中途断电都通过；账号数、作品数和平台登录状态与迁移前一致；只有一个后台服务，`hifabu doctor` 通过。真机由所有者在自己的发布机上操作，开发机不碰真实平台。
- **回滚：** 停新服务，按迁移日志逆序恢复目录和数据库名，启动旧程序和旧服务，再次核对数量和登录状态。确认稳定前不删备份。

## 4. 飞书 profile

- **现状：** 默认 profile 名是 `versekit`，可由配置 `channel.feishu.profile` 或环境变量 `HIFABU_FEISHU_PROFILE` 指定。
- **涉及：** `packages/core/src/config.mjs`、`packages/channel-feishu/src/index.mjs`、`packages/cli/src/hifabu.mjs`、`docs/channels.md`。
- **依赖：** 与第 3 项同一窗口。RENAME-HIFABU.md 写的是复制 profile，但现有代码注明 lark-cli 不允许同一应用重复添加，所以要先在测试应用上确认用改名还是重新接入。
- **验收：** profile 指向原来的 App ID；能发卡片，按钮回调能到；只有一个事件消费者；失败时不回落到机器上的其他应用。
- **回滚：** 停服务，把 profile 名和配置改回 `versekit`，重启后再测发卡片和按钮。密钥不写进日志或仓库。

## 5. 协议兼容

- **现状：** 机器令牌 audience `versekit-relay`（`packages/cloud/src/machine-token.mjs`）和签名串 `versekit relay account control v1`（`packages/cloud/src/relay-control.mjs`）是线上协议常量。**不随品牌替换。**
- **依赖：** 等协议 v2 立项。先让验证方同时接受新旧两种值，再切换签发方，最后等旧客户端退场后停用旧值。
- **验收：** 新旧云端、中转、制作机、发布机的组合都能认证、投递和拉取；签名错误和过期的令牌仍被拒绝。
- **回滚：** 签发方切回 v1。验证方在观察期内一直接受 v1，因此不需要用户重新登录。

## 6. 旧入口转发文件

- **现状：** CLI 入口是 `packages/cli/src/hifabu.mjs`。`packages/cli/src/vk.mjs` 只在同一进程里转到新入口，供已安装的旧服务定义、旧启动脚本和中转的 systemd 单元使用。
- **涉及：** `packages/cli/src/vk.mjs`、`packages/cli/src/entry.mjs`、`deploy/hifabu/` 的两份安装模板和 `publish-release.mjs`、`deploy/volc1/`、`docs/deploy-relay.md`。
- **依赖：** 中转单元先改到新路径并完成部署；确认不再需要从只有 `vk.mjs` 的版本升级，也不再需要退回这些版本。`vk` 命令别名的删除另行安排。
- **验收：** 中转重启后健康；从最低支持版本升级、安装失败回滚、自检失败回滚都通过。
- **回滚：** 把转发文件加回发布包，重新发版。

## 全部完成的标准

- `npm run ci` 和 `npm run check:brand -- --strict` 通过，剩余旧名都在白名单里并写明理由。
- 历史文档、ADR、旧版本记录和带提交号的永久链接保持原样。
