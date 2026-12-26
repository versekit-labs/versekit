# Hifabu Claude Code 插件

在 Claude Code 里说「把第 17 期交给发布机」，或运行 `/hifabu:handoff 17`。插件会找这一期的成片、封面和发布文案，先预览，再交到你选的 Hifabu 账号组。新会话里问「Hifabu 到了吗」，可查最近 7 天的交付状态。平台稿在发布机的「今天」页或飞书等待你确认。

请在电脑上使用 Claude Code 2.1.292 或更新版本。你需要一台装了 Hifabu 的发布机，制作机和发布机登录同一个 Hifabu 账号。两台电脑能连上时会直接交付；制作机和发布机在同一台电脑上时，断网也能交。暂时交不了的作品留在制作机排队，连上后自动交过去。

在终端安装市场上的版本：

```sh
claude plugin install hifabu --marketplace https://hifabu.com/plugin/marketplace.json
```

安装后运行 `/reload-plugins` 或重开 Claude Code 会话。已经装过旧版时，可以对 Claude 说「更新 Hifabu 插件」；请它先刷新 Hifabu 市场，再更新插件，并核对实际安装版本。

发出去之后，直接问「那期发了 3 天，比平时高还是低」「评论区都在问什么」就行，插件用 `feedback` 技能去取数据。

要向 Hifabu 提产品问题或需求，可以说「提个问题」或运行 `/hifabu:user-feedback`。核对完整预览后再发送，凭反馈号查进度、回复补充或到「我的反馈」补传截图。

## 插件更新

首次业务请求成功后，如果 Hifabu 市场还没有设置自动更新，Claude 会询问一次。你同意后才会打开持续自动更新设置，可以随时在 `/plugin` 关闭。自动更新未开启或无法确认会生效时，Claude 发现新版会询问是否现在更新一次。

## 会运行和发送什么

- `handoff` 运行随包附带的 `hifabu` 小程序。第一次交付时一起确认怎么找素材和交到哪个账号组。小程序保存约定、暂存素材并在本机预览。
- 用 hifabu.com 登录。插件只发送你选中的成片、封面和发布文案，优先直接交给发布机。关掉 Claude Code 后交付也会继续。电脑重启后，下次使用 Hifabu 会接着交。项目约定、账号组偏好和本机素材路径留在本地。
- 你问到数据时，`feedback` 才从 hifabu.com 取这个账号的作品数据（指标、标题、评论文字），在插件数据目录缓存，1 小时内不重复取。退出 Hifabu 时删掉缓存。
- `user-feedback` 把反馈文字、所选截图以及提交时的插件版本和系统发给 hifabu.com，归到登录的 Hifabu 账号。发送由你确认，反馈由 Hifabu 的人查看。粘贴图片没有本地文件路径时，可以先发文字，再到「我的反馈」补图。
- 电脑上如果没有可用的 Node.js，Claude 会先问你，再从 nodejs.org 下载一次。

## 本机数据与卸载

- 卸载前在 Claude Code 里说「退出 Hifabu」。插件会清掉这台电脑的 Hifabu 登录，并尝试从账号里移除这台设备。离线时可稍后到「我的 Hifabu」移除。
- 在终端运行 `claude plugin uninstall hifabu@hifabu`。卸载最后一个范围时会删除插件数据和未完成的上传，想保留它们可以加 `--keep-data`。项目里的约定仍留在项目中，需要时可以自行删除。

## 给开发者

### 运行时与传片

- 插件含本机 `bin/`，因此网页版 Claude 和 Cowork 无法安装。启动器先找系统 Node.js ≥ 22.13，再找插件数据目录里的 Node。两处均不可用时，经用户同意才调用 `hifabu-runtime` 从 nodejs.org 下载固定版本，校验 SHA-256 后安装到插件数据目录。
- 浏览器授权使用 hifabu.com。找不到匹配的发布机时先更新列表，后台进程核对发布机身份后直接交付素材和 v1 清单。直接连不上但 Hifabu 传片可用时，会提示改走 Hifabu 传片并在后台上传，发布机再来取素材和交付清单。用 `hifabu status --details` 查看最近一次选路的结果和耗时。后台进程由使用 Hifabu 的操作启动。

### 数据、凭据与退出

- 项目只保存一份 `.hifabu/project.json`，可以提交并随工作树移动。约定可记录素材定位规则、稳定标识，以及各版成片的语言和平台。
- 插件数据默认在 `~/.claude/plugins/data/` 下本插件的目录，由 Claude Code 提供路径，跨升级保留。目录含设备记录、项目账号组选择、上传队列、暂存素材和可能安装的 Node 运行时。
- 待发送的反馈草稿留在插件数据目录的 `user-feedback/`。取消会删除草稿，发送完成后本机只留回执。
- 刷新凭据优先存在 macOS 钥匙串（服务名 `hifabu`）或 Linux Secret Service。系统存储锁着或写入失败时，登录自动改存插件数据目录内权限为 600 的 `device.json`。`cloud status` 显示凭据位置。机器令牌只在小程序内存中。
- 脚本可用环境变量 `HIFABU_DEVICE_TOKEN` 提供设备刷新凭据，跳过本地凭据读写。此时 `cloud logout` 返回错误并提示从环境移除变量，设备须在「我的 Hifabu」移除才能彻底作废。
- 卸载前也可以运行 `hifabu --data <插件数据目录> cloud logout`。若已经卸载但未登出，可在钥匙串或 Secret Service 中删除 Hifabu 的此设备条目，并在「我的 Hifabu」移除设备。

### 源码与校验

交付与登录由 `lib/hifabu.mjs` 处理；查看作品数据时加载 `lib/maker-stats.mjs`，提交或查询产品问题时加载 `lib/user-feedback.mjs`。三个文件随插件一起安装。

此版本对应源码标签 [hifabu--v0.3.42](https://github.com/hifabu/hifabu/tree/hifabu--v0.3.42)，发布时建立。检出该标签，在仓库根目录运行：

```sh
node scripts/build-maker-client.mjs --out-dir ./rebuild
shasum -a 256 ./rebuild/lib/hifabu.mjs ./plugins/hifabu/lib/hifabu.mjs
shasum -a 256 ./rebuild/lib/maker-stats.mjs ./plugins/hifabu/lib/maker-stats.mjs
shasum -a 256 ./rebuild/lib/user-feedback.mjs ./plugins/hifabu/lib/user-feedback.mjs
```

每条校验命令打印的两个 SHA-256 应一致。每个 ESM 文件头都记录了构建输入和正文的 SHA-256。发布包的 SHA-256 随 Hifabu 市场清单提供。版本记录见 [CHANGELOG.md](CHANGELOG.md)。
