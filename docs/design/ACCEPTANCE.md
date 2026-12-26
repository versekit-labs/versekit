# 设计验收

设计方（本分支）只做两件事：**定稿**与**验收**。实现由另一个 session 在 `packages/` 里做。
这份文件是验收口径，验收人只认这里写的东西。

## 一、验收怎么跑

```bash
# 1. 起离线服务（实现方负责）：只能用 --offline，不得起会连真实平台的服务
export VK_HOME=$(mktemp -d)
npm run hifabu -- demo seed            # 演示数据：待确认（长片+短片）、已发布（有好有差）、出问题
npm run hifabu -- serve --offline      # http://127.0.0.1:8787；不跑队列/体检/采集，不接飞书，平台类接口返回 offline_mode

# 2. 机械验收（一条命令）
npm run design:accept -- --url http://127.0.0.1:8787

# 3. 全量门禁（实现方合并前必须自己跑过）
npm run ci
```

> 页面路径映射写在 `scripts/design-accept.mjs` 的 `PAGES` 表里（`/accounts`、`/plan`…）。
> 实现方若改路由，必须同步改这张表并在 PR 说明——验收脚本以它为准。

`design:accept` 会依次检查并给出通过/打回：

| 检查 | 判定 |
|---|---|
| 九个页面在真实服务上返回 200 | 缺一个就红 |
| 页面**不再引用** `store.js`（原型假数据） | 引用了就是没接真实数据 |
| 页面引用了 `api.js` 或含 `fetch('/api` | 没有就是硬编码 |
| `design-check --url` 通过（任务书/导航/死链/检测器/触控/溢出/hidden） | 任一失败即打回 |
| 每页的任务书存在 | 缺一页即打回 |
| [ACC-gate-01] 每页、每个视口加载后无未捕获脚本错误（`Runtime.exceptionThrown` / error 级控制台消息） | 任一页出现即打回，并输出页面名与错误文本 |

> **真机红线（2026-11-14 起，11-15 扩大）**：`@测试` 小红书号被平台处罚，用户确认的根因是**开发机（Mac mini，英国）与手机（美国）同时使用同一个号，IP 来回跳**，当天短时间内又自动发了多篇测试笔记。
> 因此**开发机上的任何 agent（实现、验收、协调器）不得对任何平台的真实账号做登录、发布、体检或采集**，包括"仅自己可见"和草稿；只用 stub driver、fixture、录制页面或隔离的假账号。
> 需要真实账号的验证写进 PR 的「待人工」，由用户在**与手机同一网络的另一台电脑**上按试用说明执行，结果回填到 PR。

## 二、逐页验收项（v1，已作废，仅留档；v2 见第十节）

每页都要过三件事：**数据来自 `/api`**、**每个动作有对应命令**、**空/错/权限三态真实**。

> **条目 id 是给机器看的。** PR 里的证据包必须逐条引用 `ACC-*` id 并给 pass/fail；
> 引用不到的 PASS 无效（见 `docs/AGENT-COLLAB.md` §4）。改条目文案时不要改 id——
> id 是跨 PR 的稳定引用，文案可以演进而 id 不能。

### 账号页 `account-wall.html`
- [ACC-account-01] 只显示**当前账号组**的五个平台槽位；未接入的显示缺口与添加入口。
- [ACC-account-02] 点账号行，详情在组内就位；主动作指向具体账号。
- [ACC-account-03] 空组：五个缺口 + 一句引导，不能白屏。
- [ACC-account-04] 状态文案与接口一致：`/api/accounts` 返回 `state=ok` 时页面显示「正常」，不得显示「即将过期」；同一平台只渲染一个槽位。
- [ACC-account-05] 在账号页点「重新登录」并在弹出的窗口里完成登录后，不用刷新、不用再点别的：页面自己检查登录态，成功才把该账号显示为「正常」；没登录成功时不得显示成功，也不得保持「已失效」不变（小红书、B站都要）。数据库里的 `account.state` 与页面一致。
- [ACC-account-06] （真机部分**仅用户本人在自己电脑上执行**；开发机上的验收只用 stub driver / 录制的登录页，不打开真实平台页面）小红书扫码登录不弹窗口：在账号页对小红书账号点「重新登录」，页面里直接显示二维码（后台无头 Chrome 取自创作服务平台登录页），**屏幕上不出现新的浏览器窗口**；扫码确认后，页面无需刷新自己变为「正常」。开发机验收：用录制页面 / stub 模拟「出码 → 已扫 → 确认成功」，验证页面无窗口、自动变「正常」。真机核对（用 `@测试` 扫一次，关闭该账号 Chrome 后再做一次账号检查仍为 `ok`）写进 PR 的「待人工」，由用户在与手机同网的电脑上做。
- [ACC-account-07] 二维码过期（约 1–2 分钟）时页面自动换新二维码或给出「刷新」并能换新；已扫未确认时显示「请在手机上确认」；失败（被风控、页面结构变化）时用人话说明并给出备用入口：短信验证码登录、打开登录窗口。不得静默卡住。
- [ACC-account-08] CLI 同等可用：`vk account login <id> --qr` 输出二维码图片路径并等待到成功或过期；`vk account login <id> --phone <11 位手机号>` 与 `--code <验证码>` 能被正确解析（单元测试覆盖参数解析；不得在测试里真的发短信）。
- [ACC-account-09] 状态不冒充：账号行显示「上次检查时间」；超过 24 小时未检查的显示「待确认」而不是「正常」。发布创建/排队时对目标账号做一次真实检查（指调用适配器的 `check()`，而不是读库里的旧状态），未登录直接拦下并提示「重新登录」，publish 不落到执行阶段才失败。开发机验收用 stub driver 让 `check()` 返回未登录来验证拦截；真实平台上的检查列为「待人工」。
- [ACC-account-10] 账号名是 VerseKit 里给自己看的名字，不影响平台，也不设无谓的限制（所有者 2026-11-23：各平台的号都叫 AssureLane，和账号组同名，被添加表单拦住）：添加或改名时，名字只要求去掉首尾空格后非空、不超过 40 个字；**可以和账号组同名，可以和同组其他平台的账号同名**（一个平台在一组里只有一个位置，靠平台区分）。系统页添加表单与 `vk account add` / `POST /api/accounts` 用同一套规则（规则在 core，网页不另加限制）；有测试钉住「名字 = 组名」「两个平台同名」都能加成功，空名被拒并用人话说明。**输入法组字时按回车不提交**（所有者 2026-11-23：用拼音输入法打英文，回车本想上屏，表单却直接提交，名字存成了「A s su re L a ne」并弹出登录）：网页所有「回车即提交」的输入框（添加账号名、改名、新建账号组、凭据、手机号、验证码等）在 `event.isComposing` 为真或 `keyCode === 229` 时不提交；有浏览器测试用组字中的回车事件钉住。
- [ACC-account-11] 账号能改名：`vk account rename <账号 id> --name <新名字>`（`commands.mjs` 定义一次，HTTP 与网页由它派生）；系统页账号行有「改名」，就地编辑、保存后不刷新页面即显示新名字。只改 VerseKit 里的名字：账号 id、平台标识（handle / 平台用户 id）、登录状态、凭据、已有平台稿与发布记录都不变；今天页、排期、作品页、飞书卡片之后都显示新名字。名字规则同 ACC-account-10；改名写一条事件。有测试钉住改名前后上述字段不变。
- [ACC-account-12] 「重新登录」要真的重新登录（所有者 2026-11-28 在发布机上遇到）。B 站号续期失败后，所有者点了「重新登录」，登录窗口里还留着旧的网页登录，页面直接跳过了扫码，接着又报同样的 `biliup 续期失败 -400`。所有者手动退出网页登录、重新扫码后才恢复。根因：读取登录窗口时，只要 cookie 里有 SESSDATA 和 bili_jct 就算登录成功，但这些 cookie 其实已经失效。随后换取续期令牌失败，代码又悄悄退回去只保存网页 cookie，biliup 一续期就是 -400。要求：
  - 点「重新登录」打开登录窗口之前，先清掉登录窗口里这个平台的旧网页登录，确保一定会出现二维码，让人重新扫码。每个平台都按这条处理，不只是 B 站。
  - B 站换取续期令牌失败时，不能悄悄只保存网页 cookie、然后当作登录成功。要明确显示失败，提示「B 站没给续期凭据，请在登录窗口里重新扫码」，并留下 error_code 和事件。
  - 测试：用假的登录窗口模拟「cookie 在但已失效、换令牌失败」，结果不能是登录成功；模拟「重新登录」，要先清掉旧 cookie，再显示二维码。
- 实现提示 命令：`vk account list --group <g>`、`vk account reauth <id>`、`vk account remove <id>`

### 选择账号组 `groups.html`
- [ACC-groups-01] 首次进入无当前组时落到这里；选组后所有页面跟着变。
- [ACC-groups-02] 新建组后进入空组，不报错。
- 实现提示 命令：`vk group list`、`vk group add`、`vk group use`

### 矩阵总览 `matrix.html`
- [ACC-matrix-01] 跨组只读；点格子进入对应组。
- [ACC-matrix-02] 页面明确写"只读"，不能在这里改数据。

### 发布台 `publish.html`
- [ACC-publish-01] 只列**当前组**账号；已失效的账号不可选并说明原因。
- [ACC-publish-02] 平台差异字段只出现在真正不同的地方；预演列出将发生什么。
- [ACC-publish-03] 发布后生成 work + 多条 publish，状态可查。
- [ACC-publish-04] 素材类型与平台能力不匹配时在**创建前**拒绝并说人话：素材类型与平台声明的 `assetTypes` 不符时，发布台直接提示该平台能发什么并不创建 publish；不得把图片当视频硬传（小红书图文支持后见 ACC-publish-06）。
- [ACC-publish-05] `auto_running` 有总时限（默认 5 分钟，可配置）：超时后转 `failed`，写 `error_code=timeout` 与人话原因（停在哪一步），关闭为它开的浏览器；发布台与 `vk publish list` 都能看到失败原因和「重试」入口。任何发布不得无限停在 `auto_running` 而没有错误。
- [ACC-publish-06] 小红书支持**图文**笔记：发布台选图片素材（jpg/png/webp，1–18 张）发小红书不再被拒；适配器在发布页切到「上传图文」、按顺序上传全部图片、填标题（≤20 字）与正文（≤1000 字）、话题从话题面板选；视频素材仍走「上传视频」，两种不混用。同一作品里图片与视频混选时创建前拒绝并说人话。
- [ACC-publish-07] （**仅用户本人手动执行，agent 不得执行**，见真机红线）用测试账号（「测试探针」组的 `@测试`）以**草稿/仅自己可见**方式真实发一条 2 张图的图文：publish 进入 `done`（或平台草稿成功的等价终态），创作服务平台里能看到这条图文且图片顺序正确；失败时有 `error_code` 与人话原因，不得停在 `auto_running`。验收证据含平台页面截图。
- [ACC-publish-08] （真机部分**仅用户本人手动执行**；agent 只用录制的接口响应 / fixture 验证判定逻辑）小红书点「发布」后，以平台的**发布接口响应**（或发布后在笔记管理里按标题+时间查到新笔记）判定成功，不只靠跳转 `/publish/success` 或页面文字；平台已发出时 publish 必须进入 `done` 并记下笔记 id/链接。用 `@测试` 发一条（仅自己可见/草稿）验证：平台出现该笔记 ⇔ versekit 显示成功。
- [ACC-publish-09] 点击「发布」之后判不出结果时，不得当作可重试的 `flaky_ui` 自动重试或转草稿（会重复发帖）：转为「结果待确认」类终态，error_message 说明「已点击发布、未确认结果，请到笔记管理核对」，并自动去笔记管理核对一次；核对到就改判成功。点击之前的失败仍按原重试规则。
- 实现提示 命令：`vk publish <asset> --group <g> --to ... --schedule ... --dry-run`

### 交给手机（已取消，2026-11-14）

用户决定不做该模式（手动步骤太多），#120 已关闭。下面 ACC-handoff-* 作废，不再验收；保留仅供将来重提时参考。真机红线不受影响。

- [ACC-handoff-01] 账号发布模式新增 `handoff`（交给手机）：`vk account mode <id> handoff` 可设，**新建的小红书账号默认 `handoff`**，已有小红书账号由迁移改为 `handoff`。handoff 账号的 publish 到点时**不启动浏览器、不发出任何访问小红书域名的请求**，直接进 `notify_pending`，`fallback_reason=phone_handoff`。测试用 stub driver / 拦截 fetch 断言调用次数为 0。
- [ACC-handoff-02] 交接页：每条 handoff publish 有一个签名链接 `/h/<token>`（复用审批链接的 HMAC 与 24 小时有效期；与 `/a/` 同一安全边界，是局域网可访问的第二个路径，其他接口仍只允许本机）。在 375px 宽的手机视口里依次显示：账号名、标题、正文（含话题）、全部图片（按作品顺序）或视频。图片可长按保存，另有「保存全部图片」入口。
- [ACC-handoff-03] 「复制标题」「复制正文」在 **http 局域网地址**（非 secure context）下也能用，复制成功有提示；失败时退回到选中文本并提示手动复制，不得无反应。
- [ACC-handoff-04] 「打开小红书」按钮用深链拉起 App（scheme 须在 PR 里给出处；查不到可靠出处时只拉起 App 首页）。当页面处在 secure context 且 `navigator.canShare({ files })` 为真时，额外显示「一键分享到小红书」，用 Web Share API 把图片和正文一起交给系统分享面板；条件不满足时该按钮不出现，也不报错。
- [ACC-handoff-05] 回执：交接页有「我已发布」（可选粘贴笔记链接，只接受 `xiaohongshu.com` / `xhslink.com`，记入 `external_url`）→ publish 进 `published`；「这次不发了」→ 终态并记原因。重复点击按 `command_audit` 去重；链接过期或 publish 已终结时页面说人话，不再显示按钮。CLI 有等价命令（走 `commands.mjs`）。
- [ACC-handoff-06] 通知：到点时飞书卡片带交接链接和标题；电脑端发布台 / 作品页对该 publish 显示「待在手机上发布」和交接链接的**二维码**（手机扫码直接打开交接页）。二维码生成零运行时依赖（可移植 MIT 实现，文件头写 `ported from`）。
- [ACC-handoff-07] handoff 账号不参加定时体检、不做数据采集、不要求电脑登录：账号页显示「交给手机 · 无需在电脑登录」，不得显示「未登录 / 已过期 / 重新登录」，`vk doctor` 也不把它算异常。
- [ACC-handoff-08] 验收全程不碰小红书：验收证据包含 driver 调用计数与网络请求记录，证明零访问小红书域名；真机「扫码打开交接页 → 在 App 里发布」列为 PR 的「待人工」，由用户本人做。
- [ACC-handoff-09] 手机经 Tailscale 访问：`vk serve` 新增 `--host <地址>`（可只绑一个地址，如本机的 `100.x` Tailscale IP，不必用 `--lan` 的 0.0.0.0）；生成交接链接时，若配置了 `server.public_url` / `VK_PUBLIC_URL` 就用它，否则在存在 Tailscale 地址（`100.64.0.0/10`）时**优先用它**，再退到局域网 IP。`vk doctor` 报告交接链接的实际地址，以及它在 http 下不是 secure context（只影响一键分享，复制与保存不受影响，见 ACC-handoff-03/04）。非本机请求仍只放行 `/a/` 与 `/h/`，其余接口 403（有测试）。

### 发布计划 `calendar.html`
- [ACC-calendar-01] 一条排期 = 一个作品一张卡，卡上带该作品要去的平台；**不要拆成平台碎片**。（12-26 补：已发布、正在发、出了问题、暂时不能改时间的平台稿，以及同一平台同一账号的多支成片，按 ACC-cal-edit-01、02 单独成卡。）
- [ACC-calendar-02] 周/月/列表三视图；手机默认列表。
- [ACC-calendar-03] 改期 1 步可达（快捷项），保存有 toast + 撤销；过去时间拦截；撞车在保存前提示。（12-26 补：整卡改期命令 `publish.reschedule` 遇到冲突时拒绝并给建议，见 ACC-reschedule-04；`schedule.move --force` 的行为不变。）
- [ACC-calendar-04] 撞车必须在卡片上有标记，不能只在摘要里报数。
- [ACC-calendar-05] 空档行可逐日选择。
- 实现提示 命令：`vk schedule list --group <g> --from --to`、`vk schedule move`、`vk schedule cancel`

### 作品详情 `work.html`
- [ACC-work-01] 每个数字旁边有来源与时间；采集缺口要画出来。
- [ACC-work-02] 平台级状态逐平台显示，不用一个状态盖住全部。

### 总览 `overview.html`
- [ACC-overview-01] 数字带口径（作品数 vs 平台发布数分开）；跨组汇总只读。
- [ACC-overview-02] 数据新鲜度面板与账号页一致。

### 任务与日志 `runs.html`
- [ACC-runs-01] 失败条目就地展开现场：错误码、平台原文、尝试次数、任务号。
- [ACC-runs-02] 重试有上限；不静默放弃。
- 实现提示 命令：`vk run list`、`vk publish retry`

### 添加账号 `add.html`
- [ACC-add-01] 组已锁定；已接入平台灰掉并说明被谁占用。
- [ACC-add-02] 完成回到账号页能看到新账号。
- [ACC-add-03] 添加 B站账号后，用户在页面上点一次即可完成登录，全程不需要打开终端、不需要复制命令；账号页 B站失效后的「重新登录」同样是点一次开扫码窗，不开终端。`biliup … login` 命令最多作为「高级/手动」折叠项保留，不得是必经步骤。
- [ACC-add-04] 登录完成后页面自己检查并给出结果（成功 / 失败原因），不依赖用户回来点「我已登录，检查」；失败有可读原因与重试入口，不静默。没有真的完成登录时不得出现「重新登录完成」「已登录」等成功文案——只有 `login.status` / `check` 确认 `state=ok` 才算成功。
- 实现提示 命令：`vk account add --group <g> <platform>`

## 三、数字一致性（最容易糊弄的地方）

同一组、同一时间范围，三处必须相等：

```
页面显示  ==  CLI --json  ==  /api 返回
```

抽查三条：
```bash
hifabu schedule list --group ai --from 2026-11-01 --to 2026-11-30 --json | jq '.works | length'
curl -s 'http://127.0.0.1:8787/api/schedule?group=ai&from=2026-11-01&to=2026-11-30' | jq '.works | length'
# 与计划页摘要里的「N 个作品」对照
```

## 四、判定

| 结论 | 含义 |
|---|---|
| **通过** | `design:accept` 全绿 + 逐页项全过 + 数字一致 |
| **打回** | 任一机械项失败，或逐页项缺失，或数字对不上 |
| **有条件通过** | 只欠非阻塞项（如 hover 预览、拖拽改期），需在 PR 里列出并登记 |

打回时验收意见写到 PR 评论，格式：`[打回] 页面 / 验收项 / 实测 / 期望`，一条一行，实现方逐条回复。

## 五、不在验收范围

视觉风格的主观偏好、动效手感、文案润色——这些在设计阶段定稿，验收只查"是否照做"。
要改设计，先改 `DESIGN.md` 与对应 surface brief，再改实现；反向操作一律打回。

## 九、Harness 验收口径：dsh 模型通道与协调器准则

不是界面验收，但流程要求每个 issue 的口径都能在这里 `grep` 到 ACC id，所以和界面条目放在同一份文件。
验收人**不得打印、复制或引用 `~/.dsh/.credentials.yaml` 的内容**。

| ACC id | 怎么验 | 通过标准 |
|---|---|---|
| ACC-harness-model-01 | `dsh --profile dsh-tui --patch bin/dsh/volc-flash.patch.yml --dump-config`，再对 `qwen-flash.patch.yml` 重复一次，看最后一个 `agent-default-model` | 火山为 `arkcli-coding-plan` / `deepseek-v4.1-flash`；千问为 `qwen-token-plan-cn` / `deepseek-v4.1-flash-1017` |
| ACC-harness-model-02 | `STATE_DIR=$(mktemp -d) bin/dsh-model.sh --force` | 火山可用时 stdout 只有 `volc`，退出码 0 |
| ACC-harness-model-03 | `ARKCLI_CODING_PLAN_API_KEY=bad STATE_DIR=$(mktemp -d) bin/dsh-model.sh --force` | stderr 说明火山不可用，stdout 只有 `qwen`，退出码 0 |
| ACC-harness-model-04 | `HOME=$(mktemp -d) ARKCLI_CODING_PLAN_API_KEY= QWEN_TOKEN_PLAN_CN_API_KEY= STATE_DIR=$(mktemp -d) bin/dsh-model.sh --force` | stdout 为空，stderr 说"本轮不派工"，退出码 1 |
| ACC-harness-model-05 | `bash -n bin/cycle.sh bin/worker-up.sh bin/dsh-model.sh`；`grep -nP '\$[A-Za-z_]\w*[^\x00-\x7F]' bin/*.sh`；`bin/cycle.sh --dry-run --no-consume` | 语法检查无输出；grep 无输出（变量名后紧跟全角标点会在 `set -u` 下报未绑定，`bash -n` 查不出）；dry-run 退出码 0，且不改任何 issue 状态 |
| ACC-harness-model-06 | 用 `bin/worker-up.sh` 在选定通道为 volc 时起一个 worker 终端，发一条最小请求后读终端底部模型名，并看该 dsh 进程的实际出站连接 | 模型名是火山的 `deepseek-v4.1-flash`（不是千问的 `-1017`）；出站连接指向 `ark.cn-beijing.volces.com`（不是千问 token-plan 的地址）；`--dump-config` 对、运行时不对也算失败。通道为 qwen 时同理反向验证 |
| ACC-harness-model-07 | 用假 `orca` 让在跑的验收 worker 的 `worker-read` 末尾出现 `You have exceeded the 5-hour usage quota. It will reset at 2026-11-16 13:47:50 +0800 CST`，此时 `dsh-model.sh` 的 1 token 探测仍返回 200（模拟 2026-11-16 实况）；跑一轮 `bin/coordinator-loop.sh` 与 `bin/cycle.sh` | 循环把火山记为「额度用尽，到 <重置时间> 为止」（解析消息里的时间，解析不出按 5 小时），写进 `STATE_DIR`；在此之前 `dsh-model.sh` 不再选 volc、直接给 qwen，并在 stderr 写原因；到点后自动恢复 volc。额度用尽是正证据：循环对该验收 worker 自动 `worker-stop`、清掉它的验收锁、本轮用 qwen 重派，日志写明三步；实现 worker 遇到 claude 额度用尽时同理降级（ACC-harness-claude-04）。不打印任何密钥 |
| ACC-harness-coord-01 | 读 `docs/COORDINATOR.md` | 含"开场""worker 的消息怎么到你这里""不满意→动作""四块 issue"四部分；明确协调器不写业务代码、不私聊 worker、不手改 `s:*`；**协调器拥有 Run 与收件箱，开场 `run-use` 并 `check` / `ack`**；`cycle.sh` 不拥有 Run、不消费收件箱、不释放终端 |
| ACC-harness-run-01 | 读 `bin/cycle.sh`；`bash -n`；`env -u ORCA_TERMINAL_HANDLE bin/cycle.sh --dry-run --no-consume` | 可执行的 `run-use` / `run-create` / `ack` / `worker-release` 调用为 0；`task-create` / `worker-start` 显式带 `--run` + Run 所有者 `--from`；消费段只有只读 `check --peek`，失败写 `cycle-owner-failures.log`、连续 >=2 次写 `cycle-owner-alert.txt`，且不阻断派工/合并；无终端 dry-run 退出码 0 |
| ACC-harness-cycle-01 | 在无终端环境（如 `env -i` 或 Orca automation precheck）下运行 `bin/cycle.sh --max 1` | 不再因 `no_active_sender_terminal` 退出；`task-create` / `worker-start` 用 Run 所有者的 `--from` 完成派工，`s:ready` 的 issue 能被派工（派工失败只影响该 issue，不回滚整轮） |
| ACC-harness-cycle-02 | 让 Run 所有权探测失败一次以上（如 `ORCA_TERMINAL_HANDLE` 指向非所有者终端）；无终端 automation 跑两轮 | 非所有者：日志写明错误码/原因，每次写 `cycle-owner-failures.log`，连续 >=2 次写 `cycle-owner-alert.txt` 供协调器开场读取；无终端：正常跳过并写 `cycle-owner-state.log`；两者都不阻断派工、都不 ack |
| ACC-harness-cycle-03 | 对照 `docs/COORDINATOR.md` 与 `bin/cycle.sh` 注释 | 分工一致、不互相抢占：Run 与收件箱归协调器；脚本不依赖终端句柄也能完成派工与合并；无所有权时跳过消费/结算并留痕，不 ack |
| ACC-harness-cycle-04 | 用假 `orca` 包装脚本让 `worker-start` 首次失败、第二次成功，跑 `bin/cycle.sh --max 1` | 同一 task 在短退避后自动重试至多 2 次，重试前不新建 task；日志含失败回执的 stderr 与 `failedStage`/`residualResources`；成功后只有 1 个 task、1 个 Dispatch |
| ACC-harness-cycle-05 | 让 `worker-start` 连续失败（假 `orca`），跑一轮后 `orca orchestration task-list --ready` | issue 退回 `s:ready`，该 task 被标记为已放弃，`ready` 列表里没有无 Dispatch 的孤儿；下一轮同一 issue 不会因此重复新建 task |
| ACC-harness-cycle-06 | 在 `env -i HOME=$HOME bin/dsh-model.sh --force`（无 shell 环境变量，模拟 automation precheck）与普通终端下各跑一次，密钥来源只用 `~/.zshrc` 的 `export` 行 | 两种环境选出同一通道；读取只在内存，不打印、不写文件、不改 `~/.zshrc`；读不到才降级到千问并说明原因 |
| ACC-harness-cycle-07 | 准备一个 `s:changes` 的 issue（有验收 FAIL 评论与原 PR 分支），跑 `bin/cycle.sh --max 1` | 自动派返工 worker，任务书引用最近一条验收评论并要求在原分支继续；派出后 issue 变 `s:doing`；3 轮封顶后不再派，转 `s:blocked` + `hold:human` |
| ACC-harness-cycle-08 | 准备两个互不相关的 `s:ready` issue（涉及文件不相交），`bin/cycle.sh --max 2` | 每个 issue 各得到**独立 worktree、独立终端、独立 Dispatch**，不会把两个 issue 塞进同一 worktree；`dispatch-<id>.json` 各记各的 issue |
| ACC-harness-cycle-09 | 准备两个 `s:ready` issue，「涉及」里列了同一个文件 | 只派其中一个，另一个保持 `s:ready` 并在日志写明「与 #N 涉及同一文件，串行」；工单没写「涉及」的文件时按串行处理 |
| ACC-harness-cycle-10 | `git ls-files bin`；对同一 PR 在验收未结束时连续跑两轮 `bin/cycle.sh` | 仓库里不存在 `bin/cycle.sh-E`；同一 PR 同一 head 不会被重复派验收（沿用验收锁）；并行 lane 数有上限（默认 3，可配置）；旧 lane 的 worktree 空闲后可复用，不无限新建 |
| ACC-harness-cycle-11 | 删掉本地分支 `issue-N-lane-1` 与 `rework-N` 目录（远端分支保留），让 `bin/cycle.sh --max 1` 为该 issue 新建返工 worktree | `ensure_rework_worktree` 的 stdout **只有** `path:<绝对路径>` 一行，git 的提示（如 `branch '…' set up to track '…'`）不得混入；`worker-start` 第一次就成功，不出现 `selector_not_found`（2026-11-15 #101 返工三连败的根因）|
| ACC-harness-cycle-12 | 用假 `orca` 让某个在跑的 worker：(a) `worker-read` 末尾出现额度/限流错误（`exceeded … quota`、`usage limit`、`HTTP 429`）；(b) 终端输出连续 30 分钟没有变化 | 循环**不得**再报「worker 仍在跑，无需处理」：(a) 下一次检查就以退出码 11 停下，(b) 30 分钟到点以退出码 11 停下；日志写明 issue 号、dispatch id、原因（额度用尽/疑似卡住）和 `worker-read` 末尾几行（不含密钥）。不自动 kill，由协调器决定 `worker-stop` 后重派。不以 `lastHeartbeatAt` 判活（正常干活的 worker 心跳也可能只有派出时一次）（2026-11-15 #102 验收因火山周额度用尽空挂近 1 小时）|
| ACC-harness-cycle-13 | 用假 `bin/ghx` 让 `issue view --json labels` 失败（首次失败、或两次都失败），对一个带 `model:opus` 的 `s:ready` issue 跑 `bin/cycle.sh --max 1` | 首次失败：重试一次后照常按 `model:opus` 派出；两次都失败：日志写 `✗ 取 #N 的 label 失败：<stderr 摘要>`，**该单本轮不派**、保持 `s:ready`，下一轮再试；任何情况下都不得在取不到 label 时退回 Sonnet 派出（2026-11-15 #145 带 `model:opus` 却被 Sonnet 做了） |
| ACC-harness-loop-01 | 在同一项目里先起一个 `bin/coordinator-loop.sh`，再起第二个；然后 `kill -9` 第一个，留下旧的锁文件，再起一次 | 第二个立即退出（退出码 14），stderr 写明「已有循环在跑：pid=<N>」，不调用任何 `orca`/`cycle.sh`；第一个不受影响。锁文件在 `COORD_STATE_DIR` 下，记 pid；锁里的 pid 已不存在（或不是本项目的循环）时视为陈旧锁，接管并在日志写一行；正常退出（任何退出码）都删掉自己的锁，不删别人的 |
| ACC-harness-loop-02 | 起循环后 `pgrep -fl 'coordinator-loop\[<项目名>\]'`；再在另一个项目目录里起一个同名脚本（或用临时目录模拟），重复一次 | 进程命令行带项目名，形如 `coordinator-loop[versekit]`；按项目名 pgrep 只命中本项目的循环；项目名默认取仓库名（`origin` 远端的仓库名，取不到用仓库目录名），可用 `COORD_PROJECT` 覆盖；脚本内容不写死 `versekit`，同一份脚本放进别的项目可直接用；`docs/COORDINATOR.md` 写明按项目名查进程的命令 |
| ACC-harness-offline-01 | 用假 driver / 假适配器（被调用就记录）在临时 `VK_HOME` 里跑 `hifabu serve --offline`，库里放几个 `last_checked_at` 为空的账号和到点的已确认平台稿，等过一轮 daemon tick；再调 `/api` 的账号检查、发布、采集 | 全程**零次**体检/发布/采集/登录调用，没有起任何 Chrome；这些接口返回 `offline_mode` 和人话；启动时打印「离线模式：不会访问任何平台」；页面和只改库的动作（确认、改时间、跳过）照常可用。ACCEPTANCE 第一节与验收任务书只允许用 `--offline` 起服务（2026-11-16 验收起 daemon 自动体检访问了一次小红书） |
| ACC-harness-leak-01 | 假 `orca` 包装脚本：让一个 worker 完成并被 `cycle.sh` 处理（ack）后，查看 `terminal close` 调用 | 该 worker 的终端被自动关闭；验收 worker 同理；仍在运行的 worker 终端不被关；关闭失败只写日志，不阻断整轮 |
| ACC-harness-leak-02 | 假 `orca` 与假 `dsh-model.sh`：`$role.channel` 记录 volc，本轮选 qwen，跑 `ensure_terminal` | 先关闭旧终端、再新建；日志含「通道切换，已关旧终端」；不出现两个终端同时留存 |
| ACC-harness-leak-03 | 假 `orca` 返回超过「lane 数 + 2」个已完成未关的 worker 终端，跑 `bin/cycle.sh --max 1` | 派工前先清理已完成终端；清完仍超上限则不再开新终端并写 `cycle-owner-alert.txt`；上限可配置 |
| ACC-harness-leak-04 | 读 `bin/cycle.sh` 验收任务书模板，并实际跑一次验收 | 任务书要求收尾关闭自己起的 Chrome 与测试服务，且只关自己启动的（按 pid/端口），不碰 `~/.local/state/versekit/browser/` 下的登录窗口；验收结束后 `ps` 中无该验收遗留的测试 Chrome |
| ACC-harness-leak-05 | 假 `orca`：`worker-list` 返回 50 个已结算 worker，它们的终端已不存在（如重启后），`terminal close` 回 `terminal_handle_stale`；跑 `bin/cycle.sh --max 1` 两轮 | 已不存在的终端按「已关」记入台账、不计入「未关」数，不触发上限告警，本轮照常派工；第二轮不再对这些 handle 重复 close、日志不刷屏（每轮至多一行汇总） |
| ACC-harness-claude-01 | 选定通道为 claude 时用 `bin/worker-up.sh` 起一个实现 worker 终端，发一条最小请求，读终端底部模型名与进程命令行 | 终端里跑的是 Claude Code（`claude`，不是 dsh），模型为 Sonnet（`claude-sonnet-5-5` 或别名 `sonnet`）；以跳过权限确认的模式启动，无人值守时不会停在权限确认框；起终端后能被 `worker-start --terminal` 正常派工并收到 `worker_done` |
| ACC-harness-claude-02 | `bin/cycle.sh --dry-run --no-consume`（或假 `orca`）各准备一个 `s:ready` 与一个 `s:review` 的 issue，看日志里每次派工选的通道 | 实现 worker（含返工）默认走 claude 通道；验收 worker **始终**走 DeepSeek 通道（volc 优先、qwen 兜底），不会选 claude；日志每次派工写明「角色 → 通道 → 模型」（2026-11-24 起实现默认改为 Codex，以 ACC-harness-route-01 为准） |
| ACC-harness-claude-03 | 给 issue 打 `model:opus` label 后派实现；另造一个第 3 轮返工（round ≥ 3）派工 | **只有显式 `model:opus` label** 才用 Opus（`claude-opus-5-5` 或别名 `opus`）；返工轮次不再自动升 Opus（额度原因，2026-11-14）；其余实现单子用 Sonnet；日志写明选择原因 |
| ACC-harness-claude-04 | 让 claude 通道不可用（`PATH` 里没有 `claude`，或用假 `claude` 模拟额度用完/限流报错），跑一轮实现派工 | 自动降级到 DeepSeek 通道照常派工，stderr/日志写明降级原因；不会因 claude 不可用整轮停派；通道变化时按 ACC-harness-leak-02 先关旧终端；探测不打印任何凭据 |
| ACC-harness-claude-05 | 读 claude 通道实现 worker 的任务书；`bash -n bin/*.sh`；`grep -nP '\$[A-Za-z_]\w*[^\x00-\x7F]' bin/*.sh` | 任务书明确「只改本 worktree 内、工单涉及的文件，不碰 worktree 以外的路径、不改用户全局配置」；语法检查与 grep 均无输出 |
| ACC-harness-claude-06 | 给 issue 打 `model:deepseek` label 后派实现；再造该 issue 的一个返工（round 1）派工；用假 `claude`（调用即报错并记录）跑 | 实现与返工 worker 都走 DeepSeek 通道（`--agent opencode`，volc 优先、qwen 兜底），**全程不调用、不探测 claude**；日志写明「issue 带 model:deepseek label → DeepSeek」；DeepSeek 两个通道都不可用时本轮不派并说明原因，**不得自动改用 claude** |
| ACC-harness-claude-07 | `model:deepseek` 的 issue 造第 2 轮及以后的返工派工 | 自动升到 Sonnet（简单活 DeepSeek 做不好时的台阶），日志写明「DeepSeek 第 N 轮仍未过 → 升 Sonnet」；仍不自动升 Opus；`IMPL_CHANNEL` / `IMPL_MODEL` 显式覆盖照旧生效 |
| ACC-harness-claude-08 | 读 `docs/COORDINATOR.md` | 有「选哪个模型」一节：给出 `model:deepseek`（简单活）/ 默认 Sonnet / `model:opus`（须人点头）三档的判定表与例子；写新 issue 时协调器必须按它打 label，并在 issue 里写明理由 |
| ACC-harness-lane-01 | 从 market-research #40/#189（78a1dec）移植。离线测试造一个不能复用的 lane worktree（有已跟踪改动），调用 `prepare_lane_worktree` / `reset_lane_worktree` | 函数 stdout 只有 worktree 路径（或为空），说明性日志全部走 stderr，含原因与路径（如「有未提交或未跟踪文件：<前 5 个路径>」）。起因：versekit 2026-11-17 lane 1 每次派工都失败，「不能安全复用」这行日志混进了路径，`worker-start` 报 `selector_not_found`（#196、#197 都先在 lane 1 失败） |
| ACC-harness-lane-02 | 离线测试用临时 git 仓库覆盖三种情况，再跑 `node bin/agentctl.mjs tick` | ① 旧 worktree 只有未跟踪文件（无已跟踪改动、无未推送提交）→ `git clean -fd`（不带 `-x`）后复用；② 有已跟踪改动或未推送提交 → 不复用、不删，新建并写日志和 `cycle-owner-alert.txt`（同轮不被清掉）；③ 新建成功后旧的若已干净 → `orca worktree rm --force` 回收，失败只告警不阻塞派工；④ tick 列出「未登记 worktree」（排除主仓库、lane 登记、验收 worktree、协调器 worktree），不自动删除。lane 1 修好后实际派一单成功 |
| ACC-harness-codex-01 | 给 issue 打 `model:codex` label 后派实现；用假 `orca` 记录 `worker-start` 参数，跑 `bin/cycle.sh --max 1`（2026-11-21 所有者加了 Codex 账号） | 实现 worker 走 `--agent codex --model <CODEX_MODEL>`（默认 `gpt-6.2-sol`，环境变量可改）；日志写明「issue 带 model:codex label → Codex」；全程不调用、不探测 claude；不带这个 label 的单子照旧 Sonnet，验收照旧 DeepSeek |
| ACC-harness-codex-02 | 真机：派一张 `model:codex` 的小单，看 Orca 起的 Codex 终端 | 无人值守跑完：不停在登录、信任目录、权限确认或沙箱拦截（`git push`、`bin/ghx pr create` 能执行）；按任务书开 PR 带证据包并发 `worker_done`；Dispatch 正常结算、`worker-release` 后终端关闭 |
| ACC-harness-codex-03 | `model:codex` 的 issue 造返工 round 1 与 round 2 派工 | round 1 仍走 Codex；round ≥ 2 升 Sonnet，日志写明「Codex 第 N 轮仍未过 → 升 Sonnet」；不自动升 Opus；同时带 `model:opus` 时 Opus 优先 |
| ACC-harness-codex-04 | ① `PATH` 里没有 `codex`；② `codex login status` 显示未登录；③ 用假 `orca` 让在跑的 Codex worker 屏幕末尾出现用量上限提示（如 `You've hit your usage limit ... try again at <时间>`）；各跑一轮 | ①② 本单改派 Sonnet，日志写明原因；③ 循环记下「Codex 额度用完，到 <时间> 为止」（解析不出时间按 5 小时），停掉该 worker、issue 退回 `s:ready`，冷却期内 `model:codex` 的单子都改派 Sonnet，到点自动恢复；探测不花 token（不跑 `codex exec`），不打印凭据 |
| ACC-harness-codex-05 | 读 `docs/COORDINATOR.md` §5.1 | 选模型的表里多一档 `model:codex`：写明适合（口径写得死、不靠看图判断的后端/脚本/测试单，如核心逻辑、CLI、适配器内部、不稳定测试排查）和不适合（界面还原、要看设计稿的单、对外文案、须人拍板的单），以及额度用完自动改派 Sonnet；协调器打这个 label 要在 issue 里写理由（2026-11-24 起以 ACC-harness-route-04 为准） |
| ACC-harness-verdict-01 | `packages/core/test/agentctl.test.mjs` 用真实出现过的五种写法各造一条 PASS 判定评论（`acceptance:` 下的 ① `- id:` + `status:`；② `- item:` + `status:`（versekit #257/PR #260）；③ `- id:` + `result: pass`（trustbridge PR #683）；④ 行内 `- {id: ACC-x, status: pass}`（trustbridge PR #679）；⑤ 映射 `ACC-x: pass`（versekit #247）），调用 `parseVerdict` 和 `merge --pending --dry-run` | 五种都解析出同样的逐条结果，`merge --pending` 不再报「verdict 没有逐条覆盖」；只认 `acceptance:` 段，`failed:` 段里的 `- item:` 不会被当成 pass；同一条既有 pass 又有 fail 时按 fail；`status` 写成 pass/fail 以外的值（如 `待人工`）不算覆盖 |
| ACC-harness-verdict-02 | 读 `bin/cycle.sh` 里验收任务书 | 判定 YAML 给出一份完整可抄的样例（PASS 一份、FAIL 一份），`acceptance:` 每条固定 `- id:` + `status:`，`failed:` 每条也用 `id:` 而不是 `item:`；`agentctl reject` 写出的 FAIL 评论同样改用 `id:`（旧评论里的 `item:` 仍能被读） |
| ACC-harness-verdict-03 | 读 `bin/cycle.sh` 里的验收任务书；`bin/cycle.sh --dry-run --no-consume` 看渲染结果 | 任务书写明「PR head 落后 main」怎么判：某条口径只在 head 上失败、失败来自本 PR 没改过的文件、main 上已修好、PR 与 main 为 CLEAN 时，按合并 main 后的结果判，note 里写明 head 上的现象、合并后的现象和两边的复现命令；失败落在本 PR 改过的文件上，照 head 判。这种情况不发 question，直接判（2026-11-21 #293、#305 的验收员各为此问了一次，循环每问一次停一次）|
| ACC-harness-verdict-04 | `packages/core/test/agentctl.test.mjs` 造一条没有 ```yaml 代码块、正文直接以 `verdict: FAIL` 开头的判定评论（2026-11-21 PR #320 评论 7065173194 的原样），head 与 PR 当前 head 相同；再跑 `merge --pending` 与验收派工的 dry-run | ① 这种裸 YAML 也能解析出 verdict/round/head_sha/failed，`merge --pending` 照常打回 `s:changes`；② 同一个 head 已经有验收员发过判定评论（不论能不能解析）时，不再给它派验收；解析不了就写 `cycle-owner-alert` 并在日志里给出评论链接，不能悄悄重派。（2026-11-21：解析不到 FAIL，循环在 c1dccb7 上连派 2 次验收，都被协调器手动停掉）|
| ACC-harness-codex-06 | 读 `bin/cycle.sh` 给 Codex 通道的实现与返工任务书；`bin/cycle.sh --dry-run --no-consume` 看渲染结果 | 任务书写明：推本单分支、用 `bin/ghx pr create` 开 PR、工单「完成定义」里明确要求的 PR/issue 评论，都是本单交付物，允许执行，不用先问；Orca 前言里「不要向 GitHub 发帖」指不拿 GitHub 当汇报渠道（进度、提问、完成走 Orca）；除此之外不在别的 issue/PR 上发评论。2026-11-21 Codex 一单为此提问 2 次（#268、#269） |
| ACC-harness-codex-07 | 用假 `orca` 让在跑的 Codex worker 屏幕末尾只有 Codex 自带的提示行 `Tip: When signed in with ChatGPT, use /usage to check your account usage and access available usage limit resets.`（2026-11-21 真实出现过），跑一轮 `bin/coordinator-loop.sh`；再让屏幕出现真正的用量上限提示各跑一轮 | 只有提示行时不报「额度用尽」、不写任何冷却、不要协调器处理；真正的用量上限照 ACC-harness-codex-04 处理。通用的额度识别（火山、claude 等）也不会被这行提示触发。停摆报警里的 issue 号取自 `dispatch-<id>.json` 的派工记录，不从 worktree 目录名猜（那次把 #284 报成了 #197）；取不到就写「issue 未知」。测试不得碰真实 GitHub：`AGENTCTL_BIN`、`ghx` 一律指向测试目录里的假脚本，派工记录里用不存在的 issue 号（如 99999），测试跑完 `git grep` 不到真实 issue 号（2026-11-21 测试用 #284 和真 agentctl，把真单子改回 s:ready 九十次，循环重复派工） |
| ACC-harness-cycle-14 | 用假 `orca` 模拟「`git worktree add` 新建的 `rework-<issue>` 目录要过几秒才出现在 `orca worktree list` 里，在此之前 `worker-start --worktree path:…` 回 `selector_not_found`」（2026-11-21 #290 返工连败 6 次的真实情况）；跑一轮返工派工 | `bin/cycle.sh` 新建返工 worktree 后，先等它出现在 `orca worktree list` 里（有上限，如 60 秒，期间轮询）再 `worker-start`；等到上限还没出现就记一行人话（「Orca 还没认出新建的 worktree <路径>」）、不消耗 3 次重试、下一轮再派，不把任务标 failed。`selector_not_found` 的重试之间也要先确认 worktree 已被 Orca 认出。已有 worktree 的返工照旧。测试里不碰真实 orca、agentctl、GitHub（见 ACC-harness-codex-07）。 |
| ACC-harness-merge-01 | 离线测试（假 GitHub 接口）造一张 `s:accept`、verdict PASS、门禁全绿，但 PR `mergeable=false`（跟 main 冲突，2026-11-21 抖音 #276 的 PR #303 在视频号 #275 先合并后就是这样）的 issue，跑 `node bin/agentctl.mjs merge --pending` | 不调 GitHub 的合并接口；把 issue 打回 `s:changes`，PR 上留一条 FAIL 评论，写明「跟 main 冲突，合并 main 解决冲突后重验」和冲突的文件；这类打回不算质量 FAIL，不推高返工轮次，也不触发换模型；`mergeable` 还在计算（null）时本轮跳过、下轮再看；退出码 0，不再每轮报同一个错 |
| ACC-harness-arch-01 | 离线测试造两张 issue：「涉及」含 `packages/core/src/commands.mjs`、`schema.sql`、`store.mjs`、`handlers.mjs`、`daemon.mjs` 或 `packages/relay/` 之一，一张口径列了 ACC-arch-09、一张没列；再造一个对应 PR 描述里没有六问的情况，跑 `agentctl tick` 和 `merge --pending --dry-run` | 没列 ACC-arch-09 的那张被 tick 标「补口径」、不派工；PR 描述里没有六问（6 个编号答案）时 `merge --pending` 拒绝合并并写明「缺 ADR-0005 §13 六问」；不涉及这些文件的单子不受影响 |
| ACC-harness-ci-01 | `npm run ci` | 五道门禁全绿，不新增 skip |
| ACC-harness-queue-01 | 离线测试（假 GitHub、假 orca，见 ACC-harness-codex-07 的隔离要求）造：一张 `s:doing`、零张 `s:ready`、三张新状态 `s:queued`（口径已写好、排队等派；其中一张正文「**依赖**：#X」而 #X 还没 `s:done`，一张口径里有 ACCEPTANCE.md 里查不到的 id），`CYCLE_LANES=2`；跑一轮 `bin/cycle.sh --no-consume` 与 `bin/coordinator-loop.sh` 的派工段。再造「两条 lane 都占满」「已有一张 `s:ready`」两种情况各跑一轮 | ① `s:ready` 为空、活着的实现/返工 worker 少于 `CYCLE_LANES` 时，循环自己把排在最前、能派的那张 `s:queued` 转成 `s:ready` 并派出，日志写「从排队里放行 #N（排第 1，前面跳过 #M：依赖 #X 未完成）」；② 顺序：带 `prio:high` 的在前，其余按 issue 号从小到大；③ 跳过依赖没完成的、口径查不到的、缺 ACC-arch-09 的（与 ACC-harness-arch-01 同一套检查，不另写一份），被跳过的写进 `cycle-owner-alert.txt` 并说原因，不卡住后面的；④ lane 占满或已有 `s:ready` 时不放行；⑤ `s:triage` 只表示「还没写口径」，循环不碰它；有 `s:queued` 可放时，`coordinator-loop` 不因「s:triage 里还有」退出 13；⑥ `docs/COORDINATOR.md` 写明三态：`s:triage` 没口径 → 协调器写好口径转 `s:queued` → 循环自动放行成 `s:ready`；「一次只放 1 张 s:ready」由脚本保证，协调器不再手动转 `s:ready`；⑦ 仓库里建好 `s:queued`、`prio:high` 两个 label。（2026-11-22：#339 进了验收、第 2 条 lane 空着，#336、#333、#334 却停在 s:triage 等协调器手动放行，所有者问「为啥还没做」，并要求靠流程而不是靠协调器记住）|
| ACC-harness-accept-01 | 读 `bin/cycle.sh` 的验收任务书与 `--dry-run --no-consume` 渲染结果；离线测试造三张 `s:review` 的 PR：门禁全绿、门禁有红、门禁还在跑 | 验收不再在本机跑全量 `npm run ci`：任务书改成「门禁以 GitHub 上该 head 的 check-run 为准（`bin/ghx pr checks`），本机只跑与本单口径直接相关的测试文件，并实际操作验证行为」；口径本身要求并发或多轮全量测试的（如 ACC-test-load-01）照口径做。派验收前先看门禁：全绿才派；有红的不派验收，直接打回 `s:changes`，PR 上留 FAIL 评论写明哪道门禁红、失败用例名和日志链接，这类打回不计验收轮次，但同一 PR 连续 3 次门禁红就挂 `hold:human`；还在跑的本轮跳过。（2026-11-22：#332 第 1 轮验收花 26 分钟判出的问题，GitHub CI 早已是红的；验收和 CI 各跑一遍全量测试，一轮十几分钟，还各起一批 Chrome）|
| ACC-harness-accept-02 | 读实现、返工任务书；离线测试造「worker_done 到达时该 head 的门禁有红」 | 实现和返工的任务书写明：推完后等 GitHub 上的门禁全绿（`bin/ghx pr checks --watch`）再发 `worker_done`，红了自己接着修，本机 macOS 测试通过不算数；`worker_done` 之后不再往分支推提交。循环收到 `worker_done` 时门禁有红，按 ACC-harness-accept-01 打回，不转 `s:review`。（2026-11-22：#332 本机 872 项全绿，Linux CI 红；返工 worker 发完 worker_done 又推了两次）|
| ACC-harness-accept-03 | 离线测试（假 orca、假 GitHub）造一个正在跑的验收 Dispatch（记录的 head = A），PR 当前 head 变成 B；跑一轮循环 | 发现验收中的 PR head 变了：`worker-stop` 那个验收、清它的锁和 `acceptance.*` 记录，下一轮按新 head 重派，日志写「验收中 head 变了（A → B），重派」；作废的那次不计轮次、不留 FAIL。同一 PR 这样重派超过 2 次挂 `hold:human`。（2026-11-22：#332 第 2 轮验收验的是 d5744be，判完时 head 已是 86c0951，整轮作废）|
| ACC-harness-void-01 | 离线测试（假 orca、假 GitHub）：PR head = A，A 上有一个 completed 的验收任务和一条 FAIL，执行 `agentctl void` 后跑一轮循环 | 下一轮按 head A 重新派验收：void 同时把那个验收任务标成可重派，或 `orca-flow` 判断「这个 head 验过没有」时认得作废的判定。（2026-12-20：#1021 void 后静默卡了 25 分钟）|
| ACC-harness-void-02 | 同上，造一张因为「这个 head 已有验收任务」被跳过的 `s:review` 单 | `orca-flow` 跳过时写一行日志，写明 issue、head、任务 id 和原因，不静默 |
| ACC-harness-void-03 | 离线测试：head 没变、判定也没作废 | 不重复派验收（ACC-harness-cycle-10 仍成立）|
| ACC-harness-loop-01 | 离线测试造收件箱里一条验收发来的 `escalation`，对应 PR 上有可解析的 FAIL 判定且 head 对得上；再各造一条 `question`、一条非验收的 `escalation`、一条 FAIL 判定解析不了的 | 验收 FAIL 这一条循环自己处理：`merge --pending` 打回 `s:changes`、ack、接着派返工，不退出，日志一行「#N 第 k 轮验收 FAIL → 已打回返工」。其余三种照旧停下来等协调器（退出码 10）。3 轮上限、`hold:human` 的判断不变。（2026-11-22 一天里循环为验收 FAIL 停了 4 次，每次等协调器 ack、打回、重启）|
| ACC-harness-rework-01 | 离线测试（临时 git 仓库、假 orca）造一张 `s:changes`，它的原分支没有任何 worktree 检出（原 lane 已被别的单切走），循环自己跑在协调器 worktree（`COORD_WT` 或脚本所在仓库根）里；跑一轮返工派工 | 给原分支新建 `rework-<issue>` worktree 再派（等 Orca 认出，见 ACC-harness-cycle-14）；任何情况下都不把 worker 派进协调器 worktree 或主仓库，建不出来就本轮不派并写 `cycle-owner-alert.txt`。日志里不再出现「仍在 current 里派工」。（2026-11-22：#339 返工被派进协调器 worktree，把它切到了 issue-339-lane-1，循环此后读的是该分支的 `bin/` 和 `ACCEPTANCE.md`，协调器的口径 PR 也做不了）|
| ACC-harness-ci-02 | 读 `.github/workflows/ci.yml`；开一个 PR 推一次提交，看 Actions | 分支上的一次推送只触发一轮 CI：`push` 只对 `main` 生效，其余走 `pull_request`；同一 PR 有新提交时取消旧的那轮（`concurrency` + `cancel-in-progress`）。`.orca-kit/gates.txt` 里的门禁名在 PR head 上照样能查到，`agentctl merge --pending` 的门禁判断不受影响（PR 里贴一次真实的门禁输出）。（现在 `on: push` + `pull_request` 同时开，每次推送跑两遍）|
| ACC-harness-watch-01 | 跑新增的 `bin/coordinator-watch.sh`（给协调器挂 Monitor 用），用假日志喂各种事件 | 只在需要协调器动手时输出一行：循环退出（带退出码和原因）、`question`、非验收 `escalation`、worker 停摆、额度用尽、`hold:human` 新增、磁盘剩余低于阈值（默认 4GB，可配）；派工、交活、验收 PASS/FAIL、合并这些进度事件不输出。循环进程验活按完整命令行。`docs/COORDINATOR.md` 写明协调器用它盯循环，不再手写 grep。（2026-11-22：协调器的监控每个进度事件都通知一次，每次都要回一句，白耗 token）|
| ACC-harness-accept-04 | 离线测试造三张 issue：带 `verify:light`、PR 只改了允许的路径；带 `verify:light`、PR 改到了 `packages/*/src/`；不带。各跑一轮循环，再跑 `node bin/agentctl.mjs approve --issue N --pass` 与 `--fail --item … --expected … --observed …` | 分级验收（所有者 2026-11-22 同意）：协调器开单时给「只改测试、文档、`bin/`、`scripts/`、`.github/` 且口径都能用测试或命令机械判定」的单打 `verify:light`，在 issue「涉及」下一行写理由。轻验收单门禁全绿后不派验收员，循环发一条「#N 轻验收待协调器审」（进 ACC-harness-watch-01 的输出），协调器对照口径看 diff 和 CI 后用 `agentctl approve` 下结论：它按标准 YAML 在 PR 上发判定（head_sha 取 PR 当前 head、`acceptance` 逐条覆盖本单口径），之后照常 `merge --pending` 或打回返工，3 轮上限不变。PR 改到允许范围以外的文件时自动退回完整验收，日志写明哪个文件。`docs/COORDINATOR.md` 写明打 `verify:light` 的条件和不能打的情况（产品功能、界面、真机、对外文案）。|
| ACC-harness-orca-01 | 离线测试用假 `orca` 记录 `worker-start` 的参数，造：原分支已有登记过的 worktree；原分支没有任何 worktree；实现 worker 交活时门禁红且它的 Dispatch 终端仍是 Orca 证实可复用的 | 按 Orca 官方放置方式派工（`orca skills get orchestration --full` 的 placement 一节）：原分支已有 worktree 时用它的精确选择器 `--worktree id:<Orca 返回的完整 worktree id>`；没有时用 `worker-start --worktree new-top-level --name rework-<N>`，由 Orca 建好并登记，任务书写明先 `git checkout` 原分支；不再自己 `git worktree add` 再轮询等 Orca 认出；任何情况下都不用 `--worktree current`。门禁红打回时，如果原实现 worker 的终端仍可复用，就按官方「交活后复用同一终端」用 `worker-start --task <修复任务> --terminal <handle>` 让它接着修，不 release 再新起一个。|
| ACC-harness-orca-02 | 离线测试用假 `orca` 造 `worker-list --json` 的几种行：`projection.attention.requiresAction=true` 带 `nextAction` argv；终端输出 40 分钟没变但 `requiresAction=false`；有待回答的 `question`；`liveness=exited` 且没发 `worker_done` | 停摆判断按官方：只看 `worker-list` 的 `projection.attention` / `nextAction` 和 `liveness`，终端输出不变不算证据。`requiresAction` 或 `exited` 且没交活才报给协调器（带 `nextAction` 原样）；在等回答的报「有问题待回答」，不报卡住。`docs/COORDINATOR.md` 写明：给在跑的 worker 补充说明用 `orca orchestration send --to dispatch:<id>`，不往它的终端里直接打字（`orca terminal send`）；看 worker 输出用 `worker-read --source auto`。（2026-11-21 协调器把一个在等回答的验收员当卡死停掉；2026-11-22 协调器两次用 `terminal send` 给 worker 发话）|
| ACC-harness-orca-03 | `node --test packages/core/test/orca-flow.test.mjs`；本机 `node bin/orca-flow.mjs tick --dry-run` | 派工换成 Orca 官方原生流程（所有者 2026-11-23：「换成 orca 工作流，别自己搞了」）：`bin/orca-flow.mjs tick` 每轮从 GitHub 现状与 `orca task-list` / `worker-list` 重新算，不建 worktree、不加锁、不写登记文件。实现用 `worker-start --worktree new-top-level --name issue-N`（Orca 建目录）后 `worktree set --issue N`；验收建 Task `vk#N 验收 <head7>`，在本单 worktree 里起 DeepSeek（`worker-channel.sh` + `opencode-model.sh`），同一 issue + head 不重复建；返工优先 `worker-start --terminal` 复用本单保留着、liveness=live 的实现终端，否则在本单 worktree 起新 agent。实现 + 返工并行不超过 `FLOW_LANES`（默认 2），验收不超过 `FLOW_ACCEPT_MAX`（默认 1）；`exited` 之外的 liveness 都占名额。Task 标题 `vk#<issue> <实现|返工 r<k>|验收 <head7>>` 是唯一对应关系，可解析、别的标题不认。|
| ACC-harness-orca-04 | 同上测试 | 收件箱归协调器：tick 读一批消息，只有 `worker_done` / `heartbeat` / `merge_ready` 时 ack；含 `question` / `escalation` 时不 ack、日志写「⚠ 需要协调器」、`tick` 退出码 10，迁移、合并、派工照常进行（不再像旧循环那样整个停下）。|
| ACC-harness-orca-05 | 同上测试 | 官方 Completion accounting：交活（reclaimable）的实现 / 返工终端在 issue 处于 review / accept 时 `worker-retain`（FAIL 时复用），验收终端与 issue 已离开 review / accept / changes / doing 的保留终端 `worker-release`；不用 `terminal close` 代替。|
| ACC-harness-orca-06 | `ls bin/`；`grep -rn "cycle.sh\|coordinator-loop" docs/COORDINATOR.md bin/*.mjs`；本机起两次 `orca-flow watch` | 删除 `bin/cycle.sh`、`bin/coordinator-loop.sh`、`bin/worker-up.sh` 及只测它们的测试；仍有用的测试（验收任务书含落后 main 规则与可解析的判定样例、合并冲突返工任务书）改测 `orca-flow.mjs`。`docs/COORDINATOR.md` 第 1–3 节改写为新流程（谁跑 tick、遇到「需要协调器」怎么处理、任何 PR 都不手动 `gh pr merge`）。`orca-flow watch` 进程名 `orca-flow[versekit]`，同一项目第二个 watch 以退出码 14 拒绝并写出对方 pid。本表里描述 `cycle.sh` / `coordinator-loop.sh` 行为的旧 harness 行随之作废，以本行和 orca-03..07 为准。|
| ACC-harness-orca-07 | 读 `docs/COORDINATOR.md` §5.1 | 记下迁移后变成手动的部分，不假装还在：Codex / 火山额度用尽的屏幕识别与自动冷却（原 coordinator-loop.sh）改为协调器看 `orca-flow status` 的 attention 后手动处理；「终端输出 30 分钟不变判卡死」取消，只认 `worker-list` 的 attention / nextAction 与 `exited`（ACC-harness-orca-02）。|
| ACC-harness-orca-08 | `node --test packages/core/test/orca-flow.test.mjs packages/core/test/agentctl.test.mjs` | `orca-flow` 不绑项目，可进套件给别的项目用：项目名取 `FLOW_PROJECT`，否则 origin 远端仓库名（https / ssh、带不带 `.git`），都没有用目录名；Run 文件 `~/.orca/<项目>-run-id`、状态目录 `~/.orca/<项目>-state/`、进程名 `orca-flow[<项目>]`、Task 前缀（versekit 仍是 `vk`，其余用项目名，彼此不认）都由它决定。项目专属的任务书约束（versekit 的 8788 端口、真机红线、登录窗口）从 `.orca-kit/flow-rules.md` 的「## 实现」「## 验收」两节的列表行读，脚本里不再写死。issue 带 `by:coordinator` label（协调器自己实现的单）：`agentctl claim --role rework` 不认领它，`orca-flow` 日志提醒「等协调器自己改」，不派返工 agent。|
| ACC-harness-orca-09 | `node --test packages/core/test/orca-flow.test.mjs` | `orca-flow` 能接带定制的项目（trustbridge、market-research）：读可选的 `.orca-kit/flow.json`——`hooks.beforeTick`（每轮开头依次跑，如 pull main、内容引擎、项目自己的放行脚本）、`hooks.beforeMerge`（`merge --pending` 之前跑，如本机 CI 写提交状态）、`release:false`（不跑 `agentctl release-queued`）、`inbox:"external"`（收件箱归 automation 里的协调器 agent，tick 不读不 ack）。钩子在仓库根目录用 `sh -c` 跑，失败记「✗ 钩子」但不中断本轮；配置写坏按默认跑并在日志说明。`watch` 每轮起子进程跑 `tick`，磁盘上的新代码（含钩子刚 pull 下来的）下一轮生效，不用重启 watch。versekit 的 `flow.json` 只有一个钩子：协调器 worktree 处于分离 HEAD 时快进到 `origin/main`，在分支上就不动。|
| ACC-harness-orca-10 | `node --test packages/core/test/orca-flow.test.mjs` | 任务书里的 CI 命令取 `.orca-kit/flow.json` 的 `ci`（默认 `npm run ci`；空串按默认），实现、返工、验收三种任务书都用它，脚本不再写死。验收任务书的 PASS / FAIL 样例里，每个口径条目都带 `evidence:` 一行（要求写可回查的证据，没有证据不得写 pass）：有的项目闸门缺证据会拒绝合并，versekit 的判定解析忽略这个字段、照常合并。返工任务书带「协调器裁定」：上一轮验收评论之后、正文以「协调器裁定」「协调器：」「协调器:」开头的 issue 评论，最多最近 3 条，原文附在验收意见之后，并写明优先于工单旧口径；没有裁定不出现这一段；取评论失败不阻断派工。返工任务书提示「口径若在 main 上有修订，先 git merge origin/main」。|
| ACC-harness-orca-11 | `node --test packages/core/test/orca-flow.test.mjs` | 接 trustbridge 的返工协议，靠 agentctl 自己声明、脚本不认项目：返工认领结果带 `reasonComments` 时，任务书照抄为「返工原因（最近一条验收之后的评论）」（作者、时间、原文），并且不再另拉协调器裁定；带 `lastVerdict: PASS` 时任务书开头点明「验收已 PASS，本次返工原因见下方评论」。认领结果带 `bodyHash` 时，派出后写 `~/.orca/<项目>-state/rework/<issue>.json`（head、bodyHash、dispatch、pull）；之后每轮，记录对应的 dispatch 已不在跑（或 Run 里找不到）就调 `agentctl rework-check --issue --head --body-hash` 并删记录，失败只记日志。认领结果没有这两个字段（versekit、market-research）时行为与之前完全一样。另：`.orca-kit/flow.json` 的 `settle:false` 让 tick 跳过 retain / release 一段（watch 不在 Run 所有者终端里跑的项目，如 trustbridge 的守护终端，由协调器收尾），默认 true；这类项目由 Run 所有者（如 automation 里的协调器 agent）处理完收件箱后跑 `node bin/orca-flow.mjs settle`：只做 retain / release，不派工、不认领，可以和 watch 同时跑。|
| ACC-harness-orca-12 | `node --test packages/core/test/orca-flow.test.mjs` | 合并后回收 issue 的 worktree（所有者 2026-11-23：「不是说 orca 原生工作流可以复用 worktree 吗」——Orca 回收终端，不删目录，旧流程也从不清理，攒了 15 个约 1GB）。每轮在回收终端之后：只看本仓库（按 Orca 的 repoId 过滤，别的项目同号 issue 的目录不碰）、关联了 issue（`linkedIssue` 或 `linkedItems`）、不是主仓库、不是脚本所在目录的 worktree；issue 还开着、或它还有没回收的终端（在跑、交活待定、保留中）就不动；GitHub 上确认 issue 已 CLOSED；目录里有未提交改动、有不在任何远端的提交、或有依赖 / 构建产物 / 缓存以外的被忽略文件（只有路径里某一级目录正好叫 node_modules、dist、.playwright-mcp、.impeccable——任意层级都算，按整段比，`dist-config.json`、`dist-archive/` 不算——或文件是 .DS_Store，才算可丢），就不删并在日志写一次原因（同一目录同一原因不重复）；否则 `orca worktree rm --force`。`.orca-kit/flow.json` 的 `cleanup:false` 关掉这一步。另：查找本单 worktree 时同样只看本仓库。协调器自己实现的单要用 Orca 建 `issue-N` 目录并关联 issue（`docs/COORDINATOR.md`），验收才会复用它，不再另建 `accept-N`。|
| ACC-harness-orca-13 | `node --test packages/core/test/orca-flow.test.mjs` | 返工复用原 agent 终端时，`worker-start` 同时带 `--terminal` 与本单 worktree 的 `--worktree id:`（只带终端时 Orca 按 `--from` 即 Run 所有者终端所在目录核对，报 `terminal_worktree_mismatch`；market-research #267 2026-11-23 连续 3 次派不出去、单子在 s:doing / s:changes 间来回强制迁移）。复用失败（任何原因）就 `worker-release` 那个终端，同一轮改派新 agent（有本单目录用它，没有新建 `issue-N`）；只有新 agent 也派不出去才退回 s:changes。（12-26 补：旧 dispatch 未确认停止时除外，以 ACC-harness-orca-25 为准） |
| ACC-harness-orca-14 | `node --test packages/core/test/agentctl.test.mjs` | `release-queued` 判断「已有 s:ready 不放行」时，不算挂着 `hold:human` 的 ready 单（它们不会被认领、不占派工）：只有 s:ready + hold:human 时照常从排队放行 1 张；还有不带 hold 的 s:ready 时照旧不放。2026-11-23 #35（v0.1 出门验收，等所有者真机）停在 s:ready + hold:human，把 #374/#375 堵了 30 分钟。|
| ACC-harness-orca-15 | `node --test packages/core/test/orca-flow.test.mjs` | versekit 的 `.orca-kit/flow-rules.md`「实现」节写明界面单（口径含 ACC-v3-fid-08）证据包三件事：1360 宽、`vk demo seed` 数据的截图放 `docs/design/screenshots/impl/`；PR 描述里与 `docs/design/screenshots/v3/` 同页并排；贴 ACC-v3-fid-01 实测值（#fafaf8、34px、antialiased、tabular-nums、焦点环 2px、#ffd84a）。实现与返工任务书都带这一行。2026-11-23 #374、#376 第 1 轮都只因这条被打回。|
| ACC-harness-orca-16 | `node --test packages/core/test/orca-flow.test.mjs` | orca-flow 转录 `agentctl merge` 的输出时，「✗ 不合并 #N：」后面以 `- ` 开头的原因行并进同一行（用「；」隔开）写进流程日志；✓ / ↩ / 迁移 / → 行照旧；其他行不写。2026-11-24 #395、#396 的日志只有「✗ 不合并 #N：」，看不出原因 |
| ACC-harness-orca-17 | 读 `bin/orca-flow.mjs` 的 `commonConstraints`；`node --test packages/core/test/orca-flow.test.mjs` | 实现与返工任务书的通用约束写成「不改已有的 API 形状、数据库 schema 和 commands.mjs 里已有的命令定义；口径要求新增的命令、字段、表，可以向后兼容地加（只加不改不删）」，不再一刀切禁止改 commands.mjs。2026-11-24 worker 为原句问了 4 次（#395、#396、#397） |
| ACC-harness-orca-18 | `node --test packages/core/test/orca-flow.test.mjs`；读 `bin/orca-flow.mjs` 派验收的循环 | 某张单的实现或返工 worker 还在跑（Dispatch 没结算、进程没退出）时，orca-flow 不给它派验收，日志写「#N 跳过验收：实现 / 返工 worker 还在跑，等它交活」；验收 worker 本身不算。2026-11-24 #398 的实现方开了 PR 后还在修 Linux 测试，同一目录里却被派了两个验收员 |
| ACC-harness-orca-19 | `node --test packages/core/test/orca-flow.test.mjs`；读 `bin/orca-flow.mjs` 的 `startWorker` | `worker-start` 被判为失败（命令出错，或者回执 status/state 是 failed、outcome_unknown），而回执里带有 dispatchId 时，先 `worker-stop --dispatch <id>` 停掉它，日志写「启动结果不明，已停掉 dispatch … 再退回」，然后再按原规则退回或改派；停不掉时写 ⚠ 提醒协调器。2026-11-25 #435 的第一次派工回执是 outcome_unknown，被退回后重派，同一个 worktree 里出现了两个 Codex。（12-26 补：`turn_start_unobserved` 先按 ACC-harness-orca-24 处理；旧 dispatch 没确认停下时，以 ACC-harness-orca-25 为准，不退回改派） |
| ACC-harness-orca-20 | `node --test packages/core/test/orca-flow.test.mjs`；合并后看下一张新派的单：`orca worktree list --json` 里它的 `parentWorktreeId` | worker 的 worktree 一律挂在协调器下面，用完一定回收（所有者 2026-12-23：「所有的worker创建子worktree，这个规矩你看到了吗，用完的要回收」）。(a) 实现、返工、验收凡是要新建 worktree，都用 `worker-start --worktree new-child`，不再用 `new-top-level`；基线写明 `--base-branch origin/main`，不跟着协调器当时检出的提交走。ACC-harness-orca-01、ACC-harness-orca-03 里的 `new-top-level` 以本条为准。(b) 本单已有 worktree 时照旧复用，不新建。(c) 装依赖时自动生成、没有入库的根目录 `package-lock.json` 不算未提交的改动，不挡 ACC-harness-orca-12 的回收；它如果已被 git 跟踪并有改动、或在别的目录，照旧不删。其他没提交的文件、没推送的提交照旧保护。(d) issue 已关闭、目录干净、只剩 Setup 终端的 worktree 要能回收（2026-12-20 的 #1021 合并后目录干净，却留了 3 天）；回收不了时日志写明原因，不静默跳过。测试覆盖以上四点。 |
| ACC-harness-orca-21 | `node --test packages/core/test/orca-flow.test.mjs`；在本单分支的 worktree 根目录放一个 `package-lock.json`，`git status --short` 不列出它 | 建 worktree 时生成的根目录 `package-lock.json` 不打断 worker，也不挡回收。(a) `.gitignore` 只忽略根目录的 `package-lock.json`，子目录的照旧显示为未跟踪。(b) 回收检查把根目录 `package-lock.json` 当作可丢弃，未跟踪和被忽略两种状态都算；子目录的锁文件、已跟踪锁文件的改动、没推到远端的提交照旧拦住回收。(c) `docs/COORDINATOR.md` 同步写明。 |
| ACC-harness-orca-22 | `node --test packages/core/test/orca-flow.test.mjs` | 验收任务书也带协调器裁定（12-24 #1130：裁定写在 issue 里，验收方看不到，同一条判了两次 FAIL）。① 验收派工时取该 issue 里以「协调器裁定」「协调器：」「协调器:」开头的评论，最多最近 3 条，不限于上一轮验收之后，原文和链接附进任务书，写明它解释或收窄 `ACCEPTANCE.md` 的对应条目，两者冲突时以裁定为准；没有裁定不出现这一段。② 仓库是公开的，只认仓库所有者、组织成员或协作者（GitHub 返回的 `author_association` 为 `OWNER`、`MEMBER`、`COLLABORATOR`）写的评论，其他人写的同样开头的评论不带入，返工任务书也按这条过滤；认领结果自带 `reasonComments` 的项目不受影响。③ 取评论失败不阻断派工，但在流程日志写明「没取到裁定」。④ 测试覆盖：有裁定、没有裁定、外人冒充、取评论失败、超过 3 条。 |
| ACC-harness-orca-23 | `node --test packages/core/test/orca-flow.test.mjs` | 返工单这一轮没派出去时日志写明原因（12-24 #1155：打回后两轮没派，日志没有任何说明，实际是和 #1131 涉及同一文件）。`agentctl claim --role rework` 返回的 `skipped` 照实现那一步的格式逐条写 `· #N 跳过：<原因>`，同一轮里每单最多一行，认到了别的返工单时也要写；`--dry-run` 同样写。没有被跳过的单时不多写日志。派工、认领和串行规则不变 |
| ACC-harness-orca-24 | `node --test packages/core/test/orca-flow.test.mjs`（假 `orca`，真跑派工路径，不是只对源码做正则） | 新派工（指定或新建 worktree，不含派进已有终端）的回执 stage/failedStage 为 `turn_start_unobserved` 且带 dispatchId 时，确认旧 worker 停下后原地重试一次。确认停下指 `worker-stop` 退出码为 0 且回执成功，再用 `worker-show` 查到同一 dispatch 编号、状态为 `stopped`；每秒最多查两次，含单次查询在内总等待不超过 10 秒。重试用同一任务、同一通道和型号、同一 worktree（新建的用回执里那个 id，不再新建、不再跑 setup），`--retry-of` 只出现一次、指向刚停的 dispatch；worktree 里已有的修改和提交保留，不清理、不重置。重试成功时返回新的 dispatchId 和 worktreeId，认领、轮次、并发上限不变；日志写明新旧 dispatch。重试仍失败，按 ACC-harness-orca-19 停掉第二个 dispatch 再退回，不为同一次故障启动第三次。拿不到 worktree id 时不重试，照 ACC-harness-orca-19 退回。其他失败不走这条。（2026-12-26 #1216 验收连续三次被误判为启动失败，worker 其实已在干活；停掉后带 `--retry-of` 重派，10 秒内就绪） |
| ACC-harness-orca-25 | 同上；另有一个跨两轮的用例：第一轮停止结果不明，第二轮仍不派且仍提醒，确认停止后才恢复正常处理 | ① 旧 dispatch 没确认停下（停止报错、退出码非零、回执缺失、编号不符、查询失败或超时）时，不再用任何通道启动这个任务，启动失败改派、复用终端失败改派新 agent 也不行；单子保持原状态，不退回可派状态。用 `coordinatorNotice` 提醒协调器，日志和 `report.needsCoordinator` 都写明单号、任务编号、dispatch 编号、worktree 和失败原因。后续轮次仍未确认停止时继续阻止并提醒，直到确认停止、已有有效完成结果或协调器明确处理；不得只凭 issue 状态或任务被标成 blocked 就重派。② 停下后、重试前发现该任务已有完成回执，或该 head 已有有效验收判定时，不重试，提醒协调器核对结果。③ 派进已有终端时遇到 `turn_start_unobserved`，确认停下后只走一次 ACC-harness-orca-13 的改派新 agent，不另加原地重试。④ 独立的 `agent_readiness` 故障照 ACC-harness-route-06，但不能绕过 ① |
| ACC-harness-scope-01 | `node --test packages/core/test/agentctl.test.mjs` | 工单「涉及」段里，「改：」和「不动：」下面缩进写的子条目，继承父行的归属：「改：」下的路径计入涉及文件，「不动：」下的不计入；单行写法照旧有效。2026-11-26，#482 把路径写成子条目，被判定为没写涉及，结果 #486 一直不能并行 |
| ACC-harness-arch-answers-01 | `node --test packages/core/test/agentctl.test.mjs` | 合并闸门判断「六问」小节时，标题里含「六问」「ADR-0005 §13」「ACC-arch-09」三者中任意一个都认；小节里仍须写全 1 到 6 条。（起因：2026-11-26，#496、#497 两单的标题没写「六问」两个字，验收已经 PASS，合并时却被拒） |
| ACC-harness-route-01 | （2026-12-07 起，其中改派 Sonnet 的部分以 ACC-harness-route-08 为准）离线测试：`bin/worker-channel.sh --role engineer` 与 `--role rework --round 1/2`，分别给 label：无、`model:sonnet`、`model:opus`、`model:deepseek`、`model:neon`；用假 `codex` 分别模拟「可用」「没装」「未登录」「冷却期内（`codex-exhausted` 未到期）」（所有者 2026-11-24：「worker 可以先让codex去做，额度用完了再切换成sonnet」） | 没有 model label 的实现单和返工 round 1 **默认走 Codex**（`codex\|<CODEX_MODEL>\|…`）；Codex 不可用或在冷却期内时改派 Sonnet，原因写进日志；返工 round ≥ 2 升 Sonnet；`model:sonnet` 强制走 Sonnet；`model:opus`（显式、须人点头）、`model:deepseek` 的行为不变；`model:codex` 仍然认，效果和默认一样；验收仍优先走 DeepSeek（都不可用时的备用见 ACC-harness-route-05）；探测不跑 `codex exec`，不花 token |
| ACC-harness-route-02 | （2026-12-07 起，其中改派 Sonnet 的部分以 ACC-harness-route-08 为准）离线测试（假 `orca`）：让一个在跑的 Codex 实现 worker 的 `worker-read` 输出末尾出现用量上限提示（如 `You've hit your usage limit ... try again at <时间>`）；另造一次只有 Codex 自带提示行 `Tip: ... /usage to check your account usage ...` 的情况；各跑一轮 `bin/orca-flow.mjs tick` | 出现用量上限提示时，orca-flow 写 `codex-exhausted`（「到期 epoch 秒<TAB>到期时间文本」；解析不出时间就按 5 小时算），停掉这个 worker，**同一轮里**把这张单改派 Sonnet，在原 worktree 接着做，不丢已有提交；日志写「Codex 额度用完，到 <时间> 为止 → #N 改派 Sonnet」；冷却期内新派的单都直接走 Sonnet，到点自动恢复 Codex；只有 Tip 提示行时不算额度用完，什么都不做 |
| ACC-harness-route-03 | （2026-12-07 起，其中改派 Sonnet 的部分以 ACC-harness-route-08 为准）离线测试：给 issue 打 `model:neon`，跑 `bin/worker-channel.sh --role engineer`，再用假 `orca` 跑一轮 `bin/orca-flow.mjs tick` 并记录 `worker-start` 的参数；另模拟 `agy` 不在 `PATH` 里（所有者 2026-11-24：「设计方面的活、出图啊之类的可以让agy的neon模型去做」） | `model:neon` 的实现单和返工 round 1 走 `--agent antigravity --model <NEON_MODEL>`（默认 `gemini-4-neon-high`，环境变量可改）；返工 round ≥ 2 升 Sonnet；`agy` 不可用时改派 Sonnet，原因写进日志；验收仍优先走 DeepSeek（都不可用时的备用见 ACC-harness-route-05）；Neon 实现单的任务书同样带 ACC-v3-fid-08 证据包要求（界面单时） |
| ACC-harness-route-04 | （2026-12-07 起，其中改派 Sonnet 的部分以 ACC-harness-route-08 为准）读 `docs/COORDINATOR.md` §5.1、§6 | 选模型的表改成：默认 Codex（额度用完自动 Sonnet）、`model:sonnet`、`model:neon`（设计稿、页面视觉、出图、截图对照这类设计活）、`model:deepseek`、`model:opus`（须人点头）；写明「`model:codex` 只是旧写法」、「同一时间最多 1 个 Codex worker」这条已经取消（并行上限仍是实现 2 个）；额度用完由 orca-flow 自动处理，不再要协调器手写 `codex-exhausted` |
| ACC-harness-route-05 | （2026-12-07 起，其中改派 Sonnet 的部分以 ACC-harness-route-08 为准）离线测试：让火山与千问都不可用（无凭据），分别在「有 `agy`」「没有 `agy`」时跑 `bin/worker-channel.sh --role acceptance`，以及带 `--labels model:neon`；再读 `bin/orca-flow.mjs` 派验收时传给选通道的参数（所有者 2026-11-24 定：验收「DeepSeek 不行时用 Neon」） | DeepSeek 能用时验收照旧走 DeepSeek；火山和千问都不可用时改用 Neon（`antigravity\|<NEON_MODEL>`），日志写「DeepSeek 不可用 → 验收改用 Neon」；实现方就是 Neon（issue 带 `model:neon`）时改用 Sonnet，保证验收与实现不是同一个模型；`agy` 也不可用就退出码 1、本轮不派验收；探测 agy 只看 `command -v`，不发请求；orca-flow 派验收时把这张 issue 的 label 传给选通道 |
| ACC-harness-route-06 | 离线测试（假 `orca`）：让一个实现 worker 的 Dispatch 回 `status: failed`、`stage: agent_readiness`、`lastFailure: Agent startup blocked: agent-update-prompt`（2026-11-24 #395、#396 的实况），issue 在 `s:doing`，跑一轮 `bin/orca-flow.mjs tick`；返工 worker 同样造一次；另造一个 `s:doing` 的 issue，它的实现 Dispatch 已结算但既没有 PR、也没有 `worker_done` | 启动失败的单子**同一轮**改派：Codex 或 Neon 启动失败时改派 Sonnet，Sonnet 启动失败时退回 `s:ready` 并写「⚠ 需要协调器」；改派时沿用原 worktree，并在日志写「#N <通道> 启动失败（<lastFailure>）→ 改派 <新通道>」；同一张单同一通道启动失败两次后，这个通道在本轮不再用于新单；`s:doing` 却没有在跑的 worker、也没有 PR 的单子，每轮都写一次「⚠ 需要协调器：#N 在 s:doing 但没人在做」，不会静默。验收与 ACC-harness-route-05 的备用规则不变 |
| ACC-harness-route-07 | （2026-12-07 起，其中改派 Sonnet 的部分以 ACC-harness-route-08 为准）离线测试（假 `orca`、假 `agy`）：① 让在跑的 Neon（antigravity）worker 屏幕末尾出现 `Individual quota reached ... Resets in 91h36m40s`（2026-11-29 实况），实现、返工、验收各造一次，跑一轮 `bin/orca-flow.mjs tick`；② `neon-exhausted` 未到期、火山与千问都不可用时，跑 `bin/worker-channel.sh --role acceptance`、`--role engineer --labels model:neon`；③ 到期后再跑一次（所有者 2026-11-29：「agy的quota用完了」） | ① orca-flow 写 `$STATE_DIR/neon-exhausted`（「到期 epoch 秒<TAB>到期时间文本」，按 `Resets in` 解析；解析不出按 5 小时），停掉这个 worker，**同一轮**在原 worktree 改派 Sonnet，验收沿用原任务书和原 head；日志写「Neon 额度用完，到 <时间> 为止 → #N 改派 Sonnet」；② 冷却期内 `probe_neon` 判不可用：验收输出 `claude\|sonnet\|…`，`model:neon` 的实现与返工改派 Sonnet，原因里写冷却到期时间；③ 到点自动恢复 Neon。本条取代 ACC-harness-route-05 中「`agy` 也不可用就退出码 1」：DeepSeek 与 Neon 都不可用时，验收改用 Sonnet，不停派 |

## 账号浏览器的内存（driver-browser）

每个账号一个独立 Chrome profile 是为了登录态隔离，必须保留；要管的是「用完不收、守护进程重启后留孤儿」。

| ACC id | 怎么验 | 通过标准 |
|---|---|---|
| ACC-browser-mem-01 | 起 `hifabu serve`，触发一次账号检查（会起该账号 Chrome），然后 `kill -TERM` 守护进程 | 守护进程退出前关闭它起的所有账号 Chrome；`ps` 里不再有 `--user-data-dir=…/browser/acc_*` 进程 |
| ACC-browser-mem-02 | 先手动留一个账号 Chrome（模拟上次守护进程被 `kill -9` 留下的孤儿），再起 `hifabu serve` 并空闲等待超过空闲回收时限（测试可用环境变量缩短） | 新守护进程接管或关闭孤儿：空闲时限到后该 Chrome 被关闭；正在被用户使用（有非空白标签页）的登录窗口不被强关 |
| ACC-browser-mem-03 | 在账号页点「重新登录」→ 扫码成功 | 登录确认成功后，登录用的可见窗口在 10 秒内自动关闭（或转为无头），不会一直留在屏幕和内存里 |
| ACC-browser-mem-04 | 设 `VK_BROWSER_POOL=2` 起服务，依次对 3 个账号触发检查 | 同时存活的账号 Chrome 不超过 2 个；第 3 个排队或复用槽位，不报错；默认值与上限行为不变 |
| ACC-browser-login-01 | 从**后台会话**（`launchctl managername` 输出 `Background`，例如 agent 的 shell）起 `hifabu serve` 或直接调 driver，对一个临时账号 id 开 Chrome，用 CDP 写入一个带 30 天有效期的测试 cookie，等待落盘后关闭该 Chrome，再重新打开同一账号 | 重新打开后该 cookie 仍在；profile 的 `Default/Cookies` 里 `cookies` 表行数 > 0。验收人必须自己实际执行这一步，不得引用实现方的证据；不得读取或打印任何真实账号 cookie 的值 |
| ACC-browser-login-02 | 构造「cookie 存不下来」的情形（例如用环境变量关掉修复、或让 cookie 存储不可写），然后跑 `hifabu doctor --human` 与一次账号检查 | 明确用人话报出「登录不会被保存」及原因，不静默；修复生效的正常情形下该项为通过 |
| ACC-browser-login-03 | 关闭账号 Chrome（空闲回收、守护进程退出、`closeAccount`）之前刚发生过登录或 cookie 变更 | 关闭前留出落盘时间或主动刷盘，优先 `Browser.close`；紧接着重开，刚写入的持久 cookie 不丢 |

## 十、v2 验收口径（作品为中心，2026-11-15）

依据：`docs/PRD.md` v0.2、`docs/design/HANDOFF.md`（v2）、`docs/design/*.html`、`docs/design/screenshots/v2/`。第一节的真机红线照旧适用。

### 模型与入库

- [ACC-v2-cut-01] 一个作品有 1 到多支成片，一支成片有 1 到多个语言版本。`vk work add <一个视频文件>` 得到 1 个作品、1 支成片、1 个版本；多支成片、多语言用同一条命令的完整形式入库。同一来源、同一标题重复入库是更新，不新建。
- [ACC-v2-cut-02] 平台稿挂在成片下并记录用的是哪个语言版本；同一作品在同一个账号上可以有多条平台稿（每支成片最多一条）。旧库升级后每个旧作品有一支成片，原有平台稿、快照、任务都还在；`npm test` 全绿。
- [ACC-v2-work-01] `vk work list` 和 `vk work show <id>` 输出 JSON：作品、成片、每条平台稿的状态。作品状态由平台稿推出，只取最要紧的一个：出了问题 > 等确认 > 已确认等时间 > 都发完了。

### 确认（红线）

- [ACC-v2-confirm-01] 没有人确认的平台稿，到了建议时间也不会被队列领取、不会发出。有测试钉住：造一条到点但未确认的平台稿，跑一轮队列，断言没有任何发布尝试。
- [ACC-v2-confirm-02] 按成片确认：一次确认这支成片下所有待确认平台稿（TikTok 官方接口除外），小红书一起带上（2026-11-30 起，见 ACC-xhs-confirm-01）。有测试钉住。
- [ACC-v2-confirm-03] "这支先不发"跳过整支成片，包括小红书那条；跳过的以后还能再确认。
- [ACC-v2-confirm-04] 确认前可以改每条的标题和时间，发布用的是改后的值（所有平台的适配器都读改后的标题）。
- [ACC-v2-confirm-05] 以上每个动作都是 `commands.mjs` 里的命令，CLI、HTTP、卡片按钮由它派生；现有 `publish.confirm`（notify 模式下确认已在 App 里发完）含义不变。
- [ACC-v2-confirm-06] 改的时间违反平台规则时拒绝，并给出最近的可用时间。默认值：每个平台、每个账号每日上限 10 条，最小间隔 10 分钟（所有者 2026-11-15 定），写在配置里，可以按平台覆盖。
- [ACC-v2-confirm-07] 平台稿用自己那支成片、那个语言版本的文件发布：传给适配器的素材路径由 core 按平台稿的 `version_id` 解析，适配器不自己读 `work` 表。有测试钉住：同一作品长片、短片各一条平台稿，发短片那条时，适配器拿到的是短片文件。

### 发布方案（最小形式，所有者 2026-11-16 定）

- [ACC-v2-plan-01] `hifabu plan apply <cutId> [--accounts a,b] [--group 名字]` 为这支成片生成平台稿（命令在 `commands.mjs` 定义为 `plan.apply`，CLI、HTTP 由它派生）。不给 `--accounts` 时按 PRD 的默认方案：当前账号组里**所有已接入平台**的账号各一条。每条挂在这支成片下、用它的语言版本（有多个版本时默认 `zh`，没有 `zh` 用第一个），状态一律是待确认，不会自动发。已经有平台稿的账号跳过并在输出里列出，重复执行不新建。
- [ACC-v2-plan-02] 建议时间按 ACC-v2-confirm-06 的平台规则排：从现在起找每个账号最近的可用时间，不违反每日上限和最小间隔；输出里每条带建议时间。有测试钉住：同一账号已有一条 10 分钟后的平台稿时，新稿的建议时间不早于它之后 10 分钟。
- [ACC-v2-plan-03] 平台稿发出去用的是**成片**的标题和元数据：生成时由 core 把成片标题写进平台稿（如 `overrides_json`，人在确认前改过的值优先），适配器不再 JOIN `work` 表取标题/元数据（与 ACC-v2-confirm-07 同理，零后门）。有测试钉住：作品标题与短片标题不同，发短片那条时适配器拿到的是短片标题。

### 平台文案：标题、正文、话题（所有者 2026-11-16 定：入库时由 Claude 写好）

- [ACC-v2-copy-01] `vk work add` 的完整形式（清单）可以给每支成片、每个语言版本带各平台的文案：`copy: { <platform>: { title, body, tags: [] } }`，也可以给一份不分平台的默认文案。入库时按平台字段限制校验，超限的拒绝入库并指出是哪个平台、哪个字段、限多少（不悄悄截断）。限制写在 core 的一张表里，至少覆盖：B站 标题 ≤80、简介 ≤2000、话题 ≤10 个且每个 ≤20 字；小红书 标题 ≤20、正文 ≤1000；抖音 文案含话题 ≤1000；TikTok 文案 ≤2200；YouTube 标题 ≤100、简介 ≤5000。查不到官方数字的平台在表里标「未核实」，不校验但在 `hifabu doctor` 里列出。
- [ACC-v2-copy-02] `plan.apply` 生成平台稿时把这支成片、这个语言版本、这个平台的文案（没有就用默认文案，再没有就用成片标题、正文空、话题空）写进平台稿；`vk work show` 每条平台稿输出 `title`、`body`、`tags`，并标出哪些是空的。
- [ACC-v2-copy-03] 发布时适配器拿到的标题、正文、话题来自平台稿（人在确认前改过的值优先），由 core 解析后传入，适配器不读 `work` 表。有测试钉住：同一作品 B站、小红书两条平台稿文案不同，各自适配器收到的是各自的文案；B站的 `--desc`、`--tag` 与小红书的正文、话题都按平台稿填写。
- [ACC-v2-copy-04] 确认时能看到并修改每条平台稿的标题、正文、话题（Web 确认面板与 `publish.edit` 命令；飞书卡片至少能看到正文前几行与话题）。正文或话题为空时在该行明确标出「没有正文」「没有话题」，不阻止确认。修改同样按 ACC-v2-copy-01 的限制校验。改页面前先改 `docs/design/` 的原型与任务书（AGENTS.md §6）。

- [ACC-v2-title-01] 「实际会发出去的标题」只有一份规则：core 的 `effectiveTitle`。`notify.mjs` 不再自己算标题。有测试钉住：同一条平台稿（分别覆盖人改过标题、成片标题与作品标题不同、都没有这三种情况），`vk work show` / workView、飞书确认卡片、适配器收到的标题三者相等。

### 今天、账号组、和平时比

- [ACC-v2-today-01] `hifabu today` 输出 JSON 四块：等确认的作品（按成片分）、出了问题的、已确认等时间的队列（按时间排）、最近发布满 24 小时的结果。
- [ACC-v2-group-01] work、today、stats 类命令默认只看当前账号组，可用 `--group` 指定；能查到其他每个组各有几件事等处理。
- [ACC-v2-base-01] 倍数 = 这条发布 24 小时的播放 ÷ 同一个账号最近 20 条发布 24 小时播放的中位数。2 倍及以上标"比平时好"，一半及以下标"比平时差"，阈值可配。这个账号历史不足 5 条时不给倍数。任何地方都不把不同平台的播放数相加。

### Web

- [ACC-v2-web-01] 真实服务上 `/today`、`/works`、`/work`、`/data`、`/system` 返回 200；侧栏四项顺序和 `docs/design` 一致；页面数据来自 `/api`，不含原型的演示数据（`WORKS`、"露营小记"）。还没实现的页面显示"还没做"的空状态，不能 404。
- [ACC-v2-web-02] 今天页的结构、文案、状态词和 `docs/design/today.html` 一致，1360 宽截图和 `docs/design/screenshots/v2/today.png` 并排对得上：聚焦面板（视频、各平台一行、TikTok 官方接口单独一块、吸底的确认按钮）、右侧成片列表与"接下来要发"、其他待办各一条、最近结果表。没有待办时是 `today.html` 里那个安静的空状态。
- [ACC-v2-web-03] 确认一支成片后自动跳到下一支还没处理的；按钮文字带条数（"确认这 6 条，按时间发"）；只有 1 支成片时不出现成片列表，只有 1 个语言版本时不出现语言切换。
- [ACC-v2-web-04] 作品页和作品详情页与 `works.html`、`work.html` 及对应截图一致：按状态筛选、按标题搜；平台图标三态（已发、未发、出问题）；详情里发过的成片每行显示倍数，出问题时有红底说明和"再试一次"。
- [ACC-v2-web-05] 账号组切换在侧栏顶部，只有一个组时也显示；别的组有待办时带数字；每页副标题带当前组名；切换后页面只显示那个组的内容。
- [ACC-v2-web-06] `npm run design:check -- --url <服务地址>` 通过；颜色、字号、圆角只用 `DESIGN.md` 里有的。

### YouTube 官方接口（`packages/adapter-youtube`，2026-11-21）

所有者 2026-11-21 定：先把自动发布跑通，YouTube 是海外第一个平台。移植自 `trustbridge@1f9c92f videos/factory/publishers/youtube.mjs`（`docs/adr-0001-reuse.md` §4.1）。agent 只对 mock 服务端验证，真机由所有者在同网电脑上做（第一节真机红线照旧）。

- [ACC-youtube-01] 结构与移植：`packages/adapter-youtube` 按 `docs/adapter-contract.md` 导出 `{ platform, capabilities, ready, publish, collect }`，`npm run check:contract` 通过；文件头写 `// ported from trustbridge@1f9c92f videos/factory/publishers/youtube.mjs`；不引入运行时依赖。工厂里的硬编码全部剥离，仓库里 grep 不到：播放列表名 `Overseas Compliance Explained`、`categoryId: '28'` 写死、`defaultLanguage: 'en'` 写死、过滤 `learnontiktok|techtok`、`filesOf()` / `episode` 目录约定、`~/.config/assurelane/youtube-*.json`。`hifabu publish --platform youtube --dry-run` 能单独跑、无副作用、产出将要提交的元数据。
- [ACC-youtube-02] 授权在网页上完成：系统页账号那一行「接入 YouTube」→ 填用户自己的 Google OAuth client（client id / secret）→ 打开 Google 授权页 → 只在 `127.0.0.1` 临时端口收回调（带 `state` 和 PKCE S256），拿到 code 立即关端口。token 经 core 接口存本地凭证目录，账号表只存 `credential_ref`；client secret 和 token 不进库、不进日志、不进审计参数，仓库里 grep 不到。token 过期前用 refresh 续期；续期失败或被撤销时账号变「需要重新登录」并发事件。界面上不出现命令行。对 mock 授权服务器有测试。
- [ACC-youtube-03] 发布：对 mock 服务端跑通 `videos.insert` 可续传上传，**分块读文件**，不整段读进内存（测试断言单次读取不超过分块大小）；中途断开从服务端报告的偏移续传。标题、描述、标签来自平台稿；语言来自成片的语言版本；类目、「含 AI 合成内容」声明、播放列表都是平台稿参数，默认不加播放列表。竖版且时长在 YouTube Shorts 上限内的成片按 Shorts 处理（按成片比例与时长判断，不靠写死话题）。「预约发」用私享上传加 `publishAt`，到点由 YouTube 公开；「现在发」按平台稿的可见性直接发。平台稿经 `transitionPublish()` 到已发布，并用 `videos.list` 回读核实 id、链接和状态，不信任上传返回。（12-26 补：确认之后又被人改过时间、还没被领取的预约稿例外，到了新时间才开始上传，不提前私享上传；普通确认后的预约不变。）
- [ACC-youtube-04] 不静默的私享：回读的 `privacyStatus` 和请求的不一致时（API 项目未过 Google 审核会被强制锁成私享），平台稿记 `visibility_forced_private`，发事件，人话写「YouTube 把这条锁成了私享：接入用的 Google 项目还没过审，需要在 YouTube Studio 里手动改成公开」，今天页和成片面板看得到，不算悄悄成功。视频上传成功后，缩略图、字幕、播放列表这些步骤失败只写进 notes、尽力而为，不重传视频。有测试。（人话以 ACC-youtube-audit-01 为准。）
- [ACC-youtube-05] 错误与配额：429 和 5xx 指数退避重试；`quotaExceeded` 立即停下、不重试，该账号暂停到太平洋时间次日零点（配额重置）并发事件；`uploadLimitExceeded`、token 失效（转「需要重新登录」）、视频被拒等，每种都有 `error_code` + 人话 + 事件，测试逐个钉住。PR 里写明按官方文档（附链接和查阅日期）一次发布消耗多少配额单位、默认每日配额多少；发布前预估当天剩余配额不够就不开始，并说明原因。
- [ACC-youtube-06] 采集：`collect()` 用 `videos.list`（statistics）回填播放、点赞、评论；授权里有 Analytics 权限时再取观看时长，没有时不报错。数据页能看到 YouTube 的行，倍数口径和别的平台一致。有测试。
- [ACC-youtube-07] 待人工（所有者在同网电脑上做，agent 不做）：用所有者的 Google 账号真机授权一次、发一条私享视频，核对回读、强制私享提示和数据回填。写进 PR 的「待人工」，不计 pass/fail。
- [ACC-youtube-audit-01] `visibility_forced_private` 的两句人话不再出现「没过审」「未过审」「审核」（2026-11-02 起 YouTube 已取消未审核项目强制私享，所有者确认没过审的项目发出去是公开的）。现在发的：「YouTube 把这条设成了私享，没有公开。到 YouTube Studio 把它改成公开。」预约的：「YouTube 没有保留预约时间（<时间>），这条现在是私享，到点不会自动公开。到 YouTube Studio 设成公开或重新预约。」今天页、作品页、飞书卡片跟着用这两句（和 ACC-flowfix-01 的按钮配套）。字面检查：`packages/adapter-youtube/src` 里给人看的字符串没有「过审」。ACC-youtube-04 的测试改断言新文案，行为（状态、待办、事件）断言不变。设计：`docs/design/FIX-YOUTUBE-AUDIT-WORDING-2026-12-03.md`（design/next 53db87b）。
- [ACC-youtube-audit-02] 文档对齐：`docs/platforms.md` 里 YouTube 那两处（表格「无（未审核项目会被锁私享…）」和「强制私享不静默」一段）改成「2026-11-02 起 YouTube 不再因为项目没审核而强制私享（见 docs/research/platform-rules.md）；回读不一致时仍然如实提示」，人话引文换成 ACC-youtube-audit-01 的新句子；`packages/adapter-youtube/src/index.mjs` 里 `requiresQualification` 旁的注释同样更新。`requiresQualification` 的取值不动。不提交 YouTube API 合规审核或 OAuth 应用验证，不改接入方式。
- [ACC-ytapp-01] YouTube 应用凭证来源：`packages/adapter-youtube/src/settings.mjs` 的 `clientCredentials()` 依次读环境变量、`config.json`（用户自己填的）、安装包内置文件；用户填过的永远优先。内置文件由发版构建生成、不在 git 里：`deploy/hifabu/publish-release.mjs` 从发版环境变量 `HIFABU_YOUTUBE_CLIENT_ID` / `HIFABU_YOUTUBE_CLIENT_SECRET` 读入并写进安装包，两项都没给时照常构建、不生成该文件，日志里不打印 secret。字面检查：仓库里没有 Google client secret 格式的字符串，`.gitignore` 覆盖生成文件。`credentialStatus()` 返回来源 `env` / `config` / `builtin`，仍然永远不返回 secret。没有任何来源时行为和现在一样（提示填凭证）。测试覆盖四种情况的优先级和发版脚本生成/不生成。设计：`docs/design/YOUTUBE-BUILTIN-APP-2026-12-03.md`（design/next a5654ba）。
- [ACC-ytapp-02] YouTube 接入：有内置凭证时，系统页 YouTube 的接入行只有主按钮「授权 YouTube」，不出现填凭证表单、client id、secret、Google Cloud 字样；授权成功后这一行变成已接好。「⋯」里有「用我自己的 Google 项目」，打开的是现在的填凭证表单；用户自己填过凭证的，「⋯」里有「改用 Hifabu 的授权」，确认一次（说明要重新授权）后清掉自己填的凭证并重新授权。版面以 ACC-layout-07 为准。命令行有对应命令。有测试。设计：`docs/design/YOUTUBE-BUILTIN-APP-2026-12-03.md`（design/next a5654ba）。
- [ACC-ytapp-03] YouTube 权限范围：用内置凭证授权时只请求 `youtube.upload` 和 `youtube.force-ssl`，不带 `yt-analytics.readonly`；用户自己的凭证照旧三项。没有分析权限时数据采集不报错，观看时长留空，播放、点赞、评论照常。测试断言授权地址里的 scope。设计：`docs/design/YOUTUBE-BUILTIN-APP-2026-12-03.md`（design/next a5654ba）。（2026-12-04 起第二项权限改为 `youtube.readonly`，以 ACC-ytapp-08 为准。）
- [ACC-ytapp-04] 未验证提示：配置开关 `youtube.builtin_unverified`（默认开）开着时，用内置凭证授权的登录框里写「Google 还在审核 Hifabu，授权页会先提示未验证，点「高级」再点「继续前往 Hifabu」就行。」；关掉后不出现；只对内置凭证生效。有测试。设计：`docs/design/YOUTUBE-BUILTIN-APP-2026-12-03.md`（design/next a5654ba）。
- [ACC-ytapp-05] YouTube 额度：用内置凭证时撞上 `quotaExceeded`，人话写「YouTube 今天给 Hifabu 的上传额度用完了，这条明天 <时间> 后自动接着发，不用你做什么」；用户自己的项目保持现有说法。到太平洋时间次日零点后这几条自动重新排上，不需要人点重试。先核实现在到点后是否已自动重排，PR 里写明核实结果；不是的话按这一条改。测试：模拟撞额度后过了重置时间，稿子回到队列并被领走。设计：`docs/design/YOUTUBE-BUILTIN-APP-2026-12-03.md`（design/next a5654ba）。
- [ACC-ytapp-06] 官网 YouTube 条款（site/ 以 origin/main 为底，中英文都改）：隐私政策在已有的 Google API Limited Use 声明旁补一段 YouTube：Hifabu 通过 YouTube API 服务上传视频、设置封面字幕和播放列表、读取视频的公开数字；授权令牌只存在用户自己的电脑上，hifabu.com 收不到；可以在 `https://myaccount.google.com/permissions` 撤销；附 YouTube 服务条款 `https://www.youtube.com/t/terms` 和 Google 隐私政策 `https://policies.google.com/privacy` 的链接。服务条款里加一句：使用 YouTube 功能即同意 YouTube 服务条款。设计：`docs/design/YOUTUBE-BUILTIN-APP-2026-12-03.md`（design/next a5654ba）。
- [ACC-ytapp-07] 用内置凭证时，从「接入账号」加 YouTube，加完当场开始授权，和别的平台「接入后当场登录」一致：这一行直接展开登录框，主按钮是「打开 YouTube 授权页」（ACC-sysfix-04：由人点的链接，不自动弹窗），未验证提示开着时同时显示那句说明（ACC-ytapp-04）。不再加完后停在一行没登录的账号上、要人再找「授权 YouTube」。面板上「接入后当场登录」这句不改。去掉系统页 `addAccount` 里对内置 YouTube 的提前返回，走和其他官方接口一样的 `startLogin`。测试：内置凭证下加一个 YouTube 账号，加完这一行有「打开 YouTube 授权页」；授权完成后这一行变成已接好。设计：`docs/design/YOUTUBE-BUILTIN-APP-2026-12-03.md`（design/next 72b7d06）。
- [ACC-ytapp-08] （12-04 所有者定）内置凭证的第二项权限从 `youtube.force-ssl` 换成 `youtube.readonly`。原因：force-ssl 是为字幕和播放列表申请的，但产品里没有任何地方能设字幕和播放列表（适配器支持，没有入口），录屏演示不出来，验证会被问；现在实际用到的只有读回发布结果、检查登录、读播放数，`youtube.readonly` 都够，封面（`thumbnails.set`）用 `youtube.upload` 就够。以后做字幕和播放列表时再加回 force-ssl，那时再验证一次。 要求：(a) 授权请求：内置凭证只请求 `youtube.upload` 和 `youtube.readonly`；用户自己的凭证不变。 (b) 「能读」的判断：token 里有 `youtube.readonly` 或 `youtube.force-ssl` 任一项就算能读（`auth.mjs:129`、`index.mjs:385`、`:510` 三处）。已经用 force-ssl 授权过的账号不用重新授权，照常能发。缺读权限时的人话改成「YouTube 授权里缺「查看你的 YouTube 账号」这一项：到系统页重新授权」，不再说「管理账号」。 (c) 字幕、播放列表这两步只在 token 有 force-ssl 时执行；没有时跳过，不报错、不写进给人看的说明（产品里本来就设不了，没什么可提醒的）。 (d) `settings.mjs` 的注释、`docs/platforms.md` 里关于权限的说法同步。 测试：内置凭证的授权地址里 scope 正好是这两项；只有 upload + readonly 的 token 能发布、能读回、能采数据；只有 upload + force-ssl 的旧 token 照样能发；没有读权限时报上面那句话。 设计：`docs/design/YOUTUBE-BUILTIN-APP-2026-12-03.md`（design/next 14a58a5）。
- [ACC-ytapp-09] 授权完成和取消后浏览器里显示的页面（`adapter-youtube/src/auth.mjs:52`、`:58`，`adapter-tiktok-api/src/auth.mjs:54`）把「versekit」改成「Hifabu」：「授权完成，可以关掉这个页面，回到 Hifabu。」字面检查：这两个文件给人看的字符串里没有 versekit。 设计：`docs/design/YOUTUBE-BUILTIN-APP-2026-12-03.md`（design/next 14a58a5）。
- [ACC-ytvis-01] （设计 docs/design/YOUTUBE-VISIBILITY-2026-12-05.md）作品页 YouTube 那一行（待确认、已确认还没发的都可以改）的「改」里有「谁能看到」：公开 / 不公开（有链接的人能看） / 私享（只有你），默认公开。改了写进平台稿的 `visibility`（`public` / `friends` / `private`），发布时按它发。行上在不是公开时写出来（「不公开」「私享」），公开不写。预约发布时选不公开或私享，到点按这个可见性发（YouTube 的 `publishAt` 只配私享，适配器已经处理，核实后照现有逻辑）。命令行和飞书改稿表单有同样的选项。测试：选不公开后发布请求里 `privacyStatus` 是 `unlisted`；回读一致时不出「被设成私享」的提示。

### 抖音（`packages/adapter-douyin`，第一版只存草稿，2026-11-21）

所有者 2026-11-21 定：先把自动发布跑通。流程参考 `dreammis/social-auto-upload@3847fff uploader/douyin_uploader/main.py`（MIT），按 `docs/adr-0002-sau-backend.md` §4.1 方式 B 带声明移植，用现有 `driver-browser` 重写，不走 Python sidecar。用哪个抖音号由用户自己在发布机上登录决定，适配器不写死账号。agent 只用录制页面和 stub driver 验证；真机由所有者在和手机同网的电脑上做（第一节真机红线照旧，本开发机不打开 `creator.douyin.com`）。

- [ACC-douyin-01] 许可与移植：仓库根先有 `THIRD_PARTY_NOTICES.md`，收录 social-auto-upload 的 MIT 全文、版本 `3847fff` 和移植了哪个文件；适配器文件头写 `// ported from dreammis/social-auto-upload@3847fff uploader/douyin_uploader/main.py`。SAU 里的账号名、cookie 目录、固定话题、写死的等待秒数等硬编码全部剥离，仓库里 grep 不到。不引入运行时依赖（不装 Python、patchright）。
- [ACC-douyin-02] 契约：按 `docs/adapter-contract.md` 导出，`capabilities.draft` 为 true，`npm run check:contract` 通过；遵守 14 条硬规则里适用的那些（持久 profile、真实鼠标事件、点前 `scrollIntoView`、中英文案双匹配、每步回读、按真实耗时给超时、失败留截图）。`hifabu publish --platform douyin --dry-run` 能单独跑，停在「存草稿」前一步并截图，不产生任何平台副作用。（2026-12-01 修订：`capabilities.draft` 为 `false`；dry-run 停在「发布」前一步，见 DOUYIN-PUBLISH-2026-12-01.md §4）
- [ACC-douyin-03] 存草稿：对离线模拟页跑通（`fixtures/` 里手搭的页面，复现 SAU 依赖的发布页结构和文案；本开发机不能打开真实页面去录，真实页面上选择器对不对由 ACC-douyin-07 真机验证）：上传成片 → 填标题（不超过 55 字，超了在发布前就报错）→ 正文 → 话题（来自平台稿，逐个输入并回读）→ 封面（有入库封面用它，没有用平台默认）→ 点「存草稿」→ 到草稿箱回读出这一条，才记 `draft_pending`（状态「已送到抖音草稿箱，在手机上点发布」），不算已发布。每一步填完都回读，回读对不上就抛 `flaky_ui` 并留截图。（2026-12-01 作废：由 ACC-douyin-pub-01、02 取代）
- [ACC-douyin-04] 时间：第一版不用抖音页面自带的定时。「预约发」到计划时间由 VerseKit 把稿子送进草稿箱，并在今天页、飞书卡片提醒「去手机上发」；「现在发」立即送草稿箱。（2026-12-01 作废：由 ACC-douyin-pub-03 取代）
- [ACC-douyin-05] 登录与体检：`account.check` 打开创作者中心的一个只读页面判断登录态（正常 / 过期 / 被限），给人话；过期时账号变「需要重新登录」并发事件。登录走系统页已有的「在发布机上打开登录窗口」方式（ACC-v3-login-03），本单不做抖音扫码取二维码。（12-24 改：小红书、抖音、B 站、视频号的登录都在系统页里扫码，以 ACC-login-uni-01～04 为准；其余不变）
- [ACC-douyin-06] 风控与错误：适配器不另设每日条数上限（所有者 2026-11-21 定）。遇到验证码、滑块、「操作太频繁」这类风控页面立即停下、不重试，账号暂停到次日并发事件，人话写清「抖音要你在发布机的窗口里手动过一下验证」。每种失败都有 `AdapterError` 的 code + 截图 + 事件，测试逐个钉住。（2026-12-01 补：风控出现在点「发布」之后的，按 `result_unconfirmed` 处理，同时暂停账号）
- [ACC-douyin-07] 待人工（所有者在和手机同网的电脑上做，agent 不做）：用所有者自己的抖音号在发布机上登录一次，送一条成片进草稿箱，在手机上确认草稿内容（标题、正文、话题、封面）都对，再手动发布。写进 PR 的「待人工」，不计 pass/fail。（2026-12-01 作废：由 ACC-douyin-pub-06 取代）
- 补充（2026-12-01，`docs/design/DOUYIN-PUBLISH-2026-12-01.md`）：抖音改为直接发布，不再存草稿
- [ACC-douyin-pub-01] 对离线模拟页（改版后的结构：「内容管理」，只有「作品」标签，没有草稿箱）跑通：上传 → 标题 → 正文 → 话题 → 封面 → 点「发布」→ 在「作品」列表里找到标题对得上、发布时间不早于点击时间的那一条，记 `published`，`external_url` 是作品链接。整个流程不打开、不依赖草稿箱。适配器没有 `draftOnly`，`capabilities.draft` 为 `false`，`npm run check:contract` 通过。
- [ACC-douyin-pub-02] 点了「发布」之后，没等到成功提示，或者列表里没核对到，抛 `result_unconfirmed`，平台稿落「结果待确认」，人话写明到「内容管理 → 作品」核对；不记 `published`，不自动重试。点「发布」之前的失败照旧可以重试。测试覆盖：模拟页「点了没出现」变体，以及点完后超时。
- [ACC-douyin-pub-03] 不会重复发：同一个 `publishId` 在本机记账里已有「点过发布」，再跑时不上传、不点击，直接 `result_unconfirmed`。只有人对这条执行 `publish.retry` 时才清掉这条记账，确认框写明先核对。测试：第一次点完发布后进程中断，第二次运行不产生第二次点击。「预约发」到点由 Hifabu 发，「现在发」立即发，都不用抖音定时。
- [ACC-douyin-pub-04] 抖音适配器不再声明 `draftOnly`，新的抖音稿不会进 `draft_pending`；core 的通用 `draftOnly` 分支保留，视频号的行为不变（现有测试照旧通过）。已有的 `draft_pending` 老行照旧显示、能取消，文案是「这条是之前送进抖音草稿箱的，在手机上发，或者在这里取消」。没有抖音老行时，今天页、飞书卡片、确认面板上不出现「抖音草稿箱」，也不会对抖音稿说「去手机上发」（字面检查加进测试；视频号草稿的文案不在此列）。确认面板上抖音这一行写「公开发布」。（12-24 改：视频号也改为直接发表，以 ACC-shipinhao-pub-01～05 为准）
- [ACC-douyin-pub-05] 风控（验证码、滑块、操作太频繁）照 ACC-douyin-06 立即停下、暂停账号；出现在点「发布」之后的，平台稿是 `result_unconfirmed`，不是 `failed`。有测试。
- [ACC-douyin-pub-06] 待人工：所有者在发布机上真机发一条，核对标题、正文、话题、封面和链接（本文第 2 节）。写进 PR，不计 pass/fail；agent 不打开真实抖音页面。
- [ACC-douyin-pub-07] 抖音填作品描述在改版后的真实页面上不再卡在清空（所有者 2026-12-04：发布失败，报「清空作品描述失败：清空失败：编辑器里还有内容「false」」）。核实：报这句时描述框已找到（`descEditorReady`、`findDescEditor` 取第一个可见的 `div.zone-container[contenteditable]`），但 `descEmpty`、`descText`（`page.mjs` 约 155、230 行）取的是第 [0] 个、不管可不可见；残留零宽字符或占位文字也会算成有内容；`clear()` 把 false 拼进人话。要求：(a) 找框、清空判断、读描述（含话题回读）都用同一个可见元素；(b) 判断是否为空前去掉零宽字符；(c) 找不到描述框时报「找不到作品描述框」，清不干净时报出残留的文字（零宽字符转义显示），不再出现「false」；(d) 失败时除截图外，存描述框附近的 `outerHTML`（截断）和页面上所有可编辑框的数量与可见性，截图和这份现场的路径写进失败事件，作品页「看经过」里能打开；(e) 离线模拟页补三种情况的测试：两个编辑框且第一个隐藏带字、只剩零宽字符、占位文字，都能清空并继续填写；真找不到时人话正确。

### 视频号（`packages/adapter-shipinhao`，登录提醒 + 存草稿，2026-11-21）

所有者 2026-11-21 说明：视频工厂 10-24 起视频号改成手动发，原因是**登录撑不了多久，老要重新扫码**。所以本单的重点不是发布本身，而是：量清楚登录实际能撑多久、让重新扫码尽量省事、过期前后提醒到位（保活不管用，不做）；发布第一版只存草稿，人在手机上点发表。移植自 `trustbridge@1f9c92f videos/factory/publishers/channels.mjs` 和 `videos/factory/keepalive.mjs`（`docs/adr-0001-reuse.md` §4.1）。agent 只用离线模拟页和 stub driver 验证；真机（扫码登录、看几天里记下的登录时长、送一条进草稿箱）由所有者在和手机同网的电脑上做，写进 PR 的「待人工」，不计 pass/fail（第一节真机红线照旧，本开发机不打开 `channels.weixin.qq.com`）。

- [ACC-shipinhao-01] 移植与契约：文件头写 `// ported from trustbridge@1f9c92f videos/factory/publishers/channels.mjs`（保活部分写 `keepalive.mjs`）；工厂里的硬编码剥离干净，仓库里 grep 不到 `assurelane`、`channels-error.png`、`filesOf(`、从 `youtube.json` 取 `short_title` 的约定、`ffmpeg` 调用；通知不直接调飞书，只发事件。不引入运行时依赖。按 `docs/adapter-contract.md` 导出，`capabilities.draft` 为 true，`npm run check:contract` 通过。dry-run 停在「保存草稿」前一步并截图，无平台副作用。（12-24 改：`capabilities.draft` 改为 `false`，dry-run 停在「发表」前一步，以 ACC-shipinhao-pub-01 为准）
- [ACC-shipinhao-02] 存草稿：对离线模拟页（`fixtures/` 里手搭，复现视频号助手的 wujie 微前端 shadow root 结构和文案）跑通：上传成片 → 按工厂的判定等上传完成（封面卡片出现「编辑」且没有上传中/生成中/百分比，超时 20 分钟）→ 短标题 → 描述 → 封面（入库清单有就用，没有用平台默认；9:16 一张、16:9 两张的分支都有测试）→ 位置、「含 AI 生成内容」标注（平台稿参数，默认「不显示位置」「标注」）→ 填完逐项回读 → 点「保存草稿」→ 到草稿列表回读出这一条，才记 `draft_pending`（「已送到视频号草稿箱，在手机上点发表」）。短标题不合规（超过 16 字含空格，或有 `《》“”：+？%°` 以外的标点）、描述超 950 字，在人确认之前就拦下并说明，不等到发布时失败。回读对不上抛 `flaky_ui` 并留截图。（12-24 改：填表、回读和发布前的拦截不变；「保存草稿」及 `draft_pending` 作废，由 ACC-shipinhao-pub-01、02 取代）
- [ACC-shipinhao-03] 登录检查：`account.check` 打开视频号助手的一个只读页面判断登录态；落到二维码页就是「过期」，人话写「视频号登录过期了，请重新扫码」，不能报成找不到元素。发布途中落到二维码页同样处理，抛 `auth`。（12-24 改：抛 `auth` 只限点「发表」之前；点了之后才落到二维码页的，以 ACC-shipinhao-pub-02 为准）
- [ACC-shipinhao-04] 量登录能撑多久：每次登录成功、每次检查的结果（正常 / 过期）都记成账号事件。系统页视频号账号那一行显示「这次登录已 X 小时」，以及「最近几次登录平均撑 Y 小时」（从登录成功到第一次查到过期）；`hifabu account show <id>` 输出同样的数字。不足一次完整记录时显示「还在记录」。用假时钟测试。
- [ACC-shipinhao-05] 不做保活，只在需要时查登录（所有者 2026-11-21：工厂的保活不管用）：不定时打开页面「续命」。登录检查只在这几个时机做：发布机启动时、每天早上一次（时间可在系统页设置里改，默认 08:00）、人确认视频号平台稿时、计划发布前 2 小时（见 06）。每次检查都进 04 的记录。登录态已是过期时不再反复打开页面，等人重新扫码。用 stub driver 和假时钟测试这几个时机和停止条件；仓库里不出现按固定小时间隔反复检查视频号的定时任务。
- [ACC-shipinhao-06] 提醒与重新扫码：查到过期立即发事件，今天页「要处理」和系统页账号行显示「视频号要重新扫码」，飞书通道按事件推送。有已确认、排了时间的视频号平台稿时，在计划时间前 2 小时额外查一次登录，过期就提前提醒，不等到发布失败。重新扫码走网页二维码（ACC-v3-login-01 的做法）：发布机取回视频号登录页的二维码，显示在账号那一行下面，用手机微信扫完自己变「正常」，不需要去发布机前开窗口。用录制页面 / stub 测试「出码 → 已扫 → 确认成功」与「二维码过期 → 换一个」。（12-24 改：取码时机、取不到码的处理、备用登录窗口以 ACC-shipinhao-07 为准；其余不变）
- [ACC-shipinhao-07] 视频号扫码登录真的出码（12-24 所有者在 Windows 发布机上扫码：码的位置是一张缩小的登录页整页截图，看不到二维码。查实：程序看到页面上任意一张图就取码，那时二维码还在加载；取不到就拿整页截图顶替，之后也不更新；「在发布机上打开登录窗口」对视频号报「没有网页登录地址」）。① 等跨域 iframe 里的二维码图片真正加载完再取，最多等 30 秒；显示的图只含二维码及留白，在系统页上手机能直接扫。② 任何情况下都不把没有二维码的截图当二维码；超时说「二维码没加载出来」，给「重试」和「在发布机上打开登录窗口」。③ 页面里隐藏的「加载失败，点击重试」「刷新」等文字不算失败或过期，只看实际可见的状态；跨域 iframe 里的「已扫码」「已过期」也要认得出。④ 页面自己换了新码，系统页跟着换。⑤「在发布机上打开登录窗口」对视频号可用：打开可见窗口、走直连，登录后账号自动变「正常」。⑥ 文案按平台写：视频号一律说「用微信扫」，系统页标题不写「视频号 App」，命令行不写「小红书」。测试：离线页面的二维码 iframe 与主页面不同源，覆盖延迟 5 秒出码、一直不出码、隐藏的失败文字、换码、已扫码、登录成功。
- 补充（2026-12-24）：视频号改为直接发表，不再存草稿。所有者 12-24 要求把视频号「开通并测试」。同日协调器在 Windows 发布机 0.4.22 上用真实页面试填（不保存、不发表）：登录检查正常，上传、描述、短标题、位置、标注都填对并回读一致，约 40 秒；页面底部并排是「保存草稿」「手机预览」「发表」。点「发表」之后的页面还没有见过。
- [ACC-shipinhao-pub-01] 对离线模拟页跑通直接发表：上传 → 封面 → 描述 → 短标题 → 位置 → 标注 → 逐项回读 → 点「发表」→ 到「内容管理 → 视频」列表找到描述或短标题对得上、发表时间不早于点击时间的那一条，才记 `published`。整个流程不点「保存草稿」，不打开草稿箱，不勾「声明原创」，「定时发表」保持「不定时」。列表里的同名旧作品不能算这一次的。视频号没有公开网页链接：`url` 沿用现在的视频号助手内容管理页地址，界面上不能把它说成作品链接，写明是到视频号助手查看。适配器不再声明 `draftOnly`，`capabilities.draft` 为 `false`，`npm run check:contract` 通过。
- [ACC-shipinhao-pub-02] 点了「发表」之后没有等到成功、列表里没核对到、超时、掉到二维码页，或者页面弹出不认识的确认框，都抛 `result_unconfirmed`，平台稿落「结果待确认」，人话写明到视频号助手「内容管理 → 视频」核对；不记 `published`，不自动重试，不替人点不认识的按钮；截图和弹框的文字写进事件，作品页「看经过」能打开。点「发表」之前的失败照旧可以重试。测试覆盖：点了没出现、点完后超时、点完后出现未知弹框、点完后掉登录。点完后掉登录的，平台稿是「结果待确认」，账号同时照 ACC-shipinhao-06 标成要重新扫码。
- [ACC-shipinhao-pub-03] 不会重复发：点「发表」之前先在本机记账；同一个 `publishId` 已有「点过发表」时再跑，不上传、不点击，直接 `result_unconfirmed`。只有人对这条执行 `publish.retry` 才清掉这条记账，确认框写明先核对。做法与 ACC-douyin-pub-03 一致，能共用就共用，不写第二套。测试：第一次点完后进程中断，第二次运行不产生第二次点击。
- [ACC-shipinhao-pub-04] 仍由人确认后才发：没有确认过的平台稿不会发；「预约发」到点由 Hifabu 发，「现在发」立即发，都不用视频号自带的定时。确认面板上视频号这一行写「公开发布」，不再说「存草稿」「在手机上点发表」。计划发布前 2 小时查登录（ACC-shipinhao-06）不变，登录过期时停在上传之前，报「视频号登录过期了，请重新扫码」。
- [ACC-shipinhao-pub-05] 已有的老稿：升级前已经送进视频号草稿箱的 `draft_pending` 行照旧显示、能取消，文案是「这条是之前送进视频号草稿箱的，在手机上发，或者在这里取消」，升级后不会自动再发一次；抖音老行的文案不变。升级前因为只能存草稿而被写成 `draft`、还没开始跑的视频号稿，升级后按直接发表处理，但要人重新确认，不能悄悄从「存草稿」变成「公开发布」。没有老行时，今天页、飞书卡片、确认面板上不出现「视频号草稿箱」。有测试。
- [ACC-shipinhao-pub-06] 待人工：所有者同意后，在 Windows 发布机上真机发一条，核对描述、短标题、封面、位置和标注，记下点「发表」之后的真实页面和列表结构。写进 PR，不计 pass/fail；agent 不打开真实视频号页面。

### 飞书卡片

- [ACC-v2-card-01] 新作品入库后 1 分钟内发"新作品，等你确认"卡片。点"开始确认"后按成片一支一支发确认卡片：上一支处理完（确认或先不发）才发下一支。
- [ACC-v2-card-02] （12-26 改：确认时发布机正忙、什么都没排的，不算点过，按钮留着能再点，见 ACC-confirm-busy-03）确认卡片、改标题或时间的表单的结构与 `docs/design/feishu-cards/` 一致，平台行按这支成片实际的平台稿生成。点完后原卡片原地更新成结果，按钮消失，重复点不会执行第二次。
- [ACC-v2-card-03] 账号组多于一个时卡片标题带组名；只有一个时不带。
- [ACC-v2-card-04] 卡片测试只用 fixture 和假的发送函数，不往任何真实飞书会话发消息。

### TikTok 官方接口（审核演示用，2026-11-16）

开发机上只用本地 mock 的 TikTok 服务端，不连 `open.tiktokapis.com`、不用真实 client_key；真机与录屏由所有者在自己电脑上做（第一节红线）。

- [ACC-tiktok-api-01] PKCE：每次授权新生成 `code_verifier`，`code_challenge` 等于 verifier 的 **SHA256 hex**（不是 base64url），单测钉住；回调只在 `127.0.0.1` 的临时端口 `/callback/tiktok/` 上收，拿到 code 后立即关端口；`state` 不符时拒绝并给人话。
- [ACC-tiktok-api-02] 对 mock 服务端跑通 `vk` 授权 → `user.info.basic`（头像、昵称存到账号）→ token 存本地凭证目录、账号表只存 `credential_ref`；token 过期前用 refresh 续期，续期失败账号变「需要重新登录」并发事件。client_key/secret 只从环境变量或本地配置读，仓库里 grep 不到。
- [ACC-tiktok-api-03] 对 mock 跑通 Direct Post：`creator_info/query` → `video/init`（FILE_UPLOAD 分片）→ 轮询 `status/fetch` → 平台稿经 `transitionPublish()` 到已发布；`inbox/video/init` 草稿箱路径同样跑通，状态是「已送到草稿箱」、不算已发布。作品是 AI 生成时请求里 `is_aigc: true`。隐私级别没选时 CLI 拒绝并给人话；隐私选项只来自 creator_info，代码里不硬编码；时长超过 creator_info 上限在发布前就报错。
- [ACC-tiktok-api-04] 错误：429 指数退避后重试；`spam_risk_too_many_posts`、`spam_risk_user_banned_from_posting`、`reached_active_user_cap` 立即暂停账号、发事件、**不重试**；token 失效转「需要重新登录」。每种都有 `error_code` + 人话 + 事件，测试逐个钉住。浏览器自动化后端 `packages/adapter-tiktok` 行为不变（原测试全过），同一账号只能挂一个后端。
- [ACC-tiktok-api-05] Web：系统页账号处有 **Connect TikTok**，连上后显示头像和昵称；TikTok 平台稿确认时有设置面板：隐私级别下拉（选项来自 creator_info、默认不选，没选不能发）、评论/合拍/拼接三个开关默认全关且 creator_info 不允许的置灰、文案可改、AI 生成标记可见、**Post** 与 **Send to TikTok drafts** 两个按钮；发布后显示进度和结果（成功/失败原因）。无水印。按 AGENTS.md §6 先写任务书，`npm run design:check` 通过。
- [ACC-tiktok-api-06] 用 mock 服务端在本机 Web 上把审核视频要拍的四段走一遍并截图留证：授权显示头像昵称；选隐私→开关默认关→改文案→Post→成功；Send to drafts→显示已送到草稿箱；出错时的人话。证据附在 PR，不碰真实账号。
- [ACC-tiktok-api-07] 代理（所有者 2026-11-16 录审核视频时踩到；2026-12-26 起本条的选路部分只管 `legacy`，`auto` 下按 ACC-net-route-04 至 09）：环境里有 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（大小写都认，`NO_PROXY` 生效）时，官方接口适配器发出的所有请求都经过代理，用户不需要自己设 `NODE_USE_ENV_PROXY`；仍然不加运行时依赖。测试用本机假代理钉住：请求确实经过代理，`NO_PROXY` 命中的主机直连。连不上（超时、拒绝连接、代理不通）时，`error_code` 是 `network_unreachable`，人话里写明是网络或代理问题、该检查哪个变量（`auto` 下写明设置来自环境变量还是系统，不含代理地址），不能只显示 `fetch failed`。`hifabu doctor --human` 显示当前生效的代理（只显示主机和端口，不显示账号密码），并按 ACC-net-route-13、14 说明后台的线路和来源。
- [ACC-tiktok-api-08] 未审核应用被拒（所有者 2026-11-16 录审核视频时踩到）：`unaudited_client_can_only_post_to_private_accounts` 的人话提示是"先在 TikTok App 里把账号设为私密（设置和隐私 → 隐私 → 私密账号），再重试；应用通过审核后就没有这个限制"，不能再写成"只能发仅自己可见"；测试钉住这条提示文案。作品页上，平台稿处于可重试状态（`failed` / `blocked` / `notify_pending`）时，那一行直接有「重试」按钮，走 `publish.retry`，和发布页、CLI 的结果一样；按 AGENTS.md §6 补任务书，`npm run design:check` 通过，并附重试前后的截图（用 `--offline` 加假数据，不碰真实账号）。
- [ACC-tiktok-api-09] 音乐使用声明与处理提示（2026-12-25，对照 TikTok Content Sharing Guidelines）：Post 按钮上方始终显示官方原文 `By posting, you agree to TikTok's Music Usage Confirmation`，旁配中文，`Music Usage Confirmation` 链到 TikTok 官方页面。选了付费合作（单选或与自有品牌同选）时，换成同时提到 `Branded Content Policy` 和 `Music Usage Confirmation` 的官方句子，两处都有链接。点 Post 后立即写明 TikTok 处理要几分钟，不等超时才说。
- [ACC-tiktok-api-10] 商业内容披露：面板有「商业内容」总开关，默认关；打开后可选「自有品牌（Your brand）」「付费合作（Branded content）」，都没选时 Post 不可用并写明原因。只选自有品牌时提示会标为 `Promotional content`，选了付费合作（含双选）提示会标为 `Paid partnership`。付费合作不能配「仅自己可见」：可选项里只有 `SELF_ONLY` 时禁用付费合作并说明原因，不替用户改成更公开的范围。命令 `publish.edit` 接受总开关和两个选项，都可不传，没传的保留旧值；总开关关时清空两项；开着但两项都没选就拒绝；一律按合并后的最终设置校验，单独改隐私级别也绕不过，发布前适配器再校验一次。只有 Direct Post 请求带 `brand_organic_toggle`、`brand_content_toggle`，送草稿箱的请求体不带。CLI、HTTP、页面对非法组合给同样的 `error_code` 和人话。用本地 mock 覆盖每种组合，1360 和 390 宽各附截图。
- [ACC-tiktok-api-11] 更换应用凭证：系统页 TikTok（官方接口）账号的「⋯」里有「更换应用凭证」，换前列出受影响的账号数和稿件数，写明要重新授权、重新确认。① 有任务已领取或正在发（含领取后未改状态、上传、送草稿箱、轮询）时整次拒绝，凭证、账号、稿件零改动。② 换成功时，排队中、确定没发起的稿（含定时稿和送草稿箱）在同一事务内经 `transitionPublish()` 退回待确认，撤销原确认和待跑任务，保留稿件、原计划和原因；重新授权后要重新选隐私并确认，不自动补发。结果不明的稿先提示人工核对，不重发。已发布和已送草稿箱的不回退。③ 换凭证与领取、授权、续期互斥，忙时给 `error_code`、人话和脱敏事件；旧授权回调不能写回。④ 只有凭证真的变了，才让共用它的 `tiktok-api` 账号变「需要重新登录」并断开旧令牌；封禁和暂停状态保留，网页版 TikTok、YouTube 等不受影响。凭证由环境变量提供时拒绝在页面更换。⑤ 写凭证和改数据库之间中断，重启后不会混用新凭证和旧令牌。用本地 mock 停在领取、上传、轮询、续期各阶段并发更换来验收：忙时零改动，换后旧令牌零调用，未重新确认零发稿，确认后只发一次。


### 一键安装与后台运行（所有者 2026-11-17 定）

起因：所有者在自己电脑上照 README 做真机准备，要装 Node、clone、`brew install biliup`（Homebrew 里根本没有）、init、serve，终端还不能关。所有者原话："要做成一键脚本，一键安装启动，并且启动后 terminal 可以关闭"。目标用户就是不想碰命令行的创作者本人。

开发机红线照旧：验收只用临时 `HOME`、本机假下载源和 `--offline` 服务，不碰任何真实平台账号，不往真实的 `~/Library/LaunchAgents`、`~/.config/versekit`、`~/.local/state/versekit` 写东西。

- [ACC-install-01] 一条命令装好并启动：`curl -fsSL https://raw.githubusercontent.com/hifabu/hifabu/main/install.sh | bash`。在一台**没有 Node、没有 Homebrew** 的 macOS（arm64 与 x86_64）上，全程不用 sudo、不问任何问题，依次完成：下载官方 Node **26 LTS**（版本号写死在脚本里、且是 CI 跑过 `npm test` 的那个版本；校验官方 SHASUMS256）到 `~/.versekit/node`，不动系统里已有的 Node；下载 versekit 到 `~/.versekit/app`（下载 tarball，不要求有 git）；按 CPU 架构下载 biliup-rs 到 `~/.versekit/bin`；`hifabu init`；注册后台服务（见 02）；等控制台真的能打开（`/today` 返回 200）后用默认浏览器打开 `http://127.0.0.1:8787`，最后打印一行"装好了，控制台地址 …，终端可以关了"。不跑 `npm test`。
- [ACC-install-02] 后台运行，终端可以关：macOS 用 LaunchAgent（`~/Library/LaunchAgents/` 下的 plist，`RunAtLoad` + `KeepAlive`），关掉终端、注销重登、重启电脑后控制台都还在，进程崩了会被拉起；服务环境的 `PATH` 含 `~/.versekit/bin` 和装好的 Node，所以 `hifabu doctor` 能找到 biliup；日志写进 `vk.log`。Linux 用 `systemd --user`；没有 systemd 时退回 `hifabu serve --detach`，并明确告诉用户"重启电脑后要再运行一次安装命令"。Windows 不在本次范围，脚本在 Windows/WSL 以外的系统上直接说不支持并退出。
- [ACC-install-03] 再运行一次就是升级：重复执行安装命令不报错，替换程序文件、重启服务，**数据库、配置、凭证、账号、浏览器登录全部保留**；输出升级前后的版本。任一步失败（断网、校验不过、端口被占）都说清是哪一步、为什么、该怎么办，退出码非 0，不留下半启动的服务；端口 8787 被别的程序占用时自动换一个空闲端口并在最后一行写明实际地址。
- [ACC-install-04] 装完后的日常操作都有现成命令（CLI 完整律）：`hifabu` 可以直接在新终端里用（安装脚本把 `~/.versekit/bin` 加进 shell 配置，只加一次，带注释标记）；`hifabu service status|start|stop|restart` 管后台服务，在 `commands.mjs` 定义，标 `localOnly`，不出卡片按钮；`hifabu service uninstall` 卸掉后台服务和程序文件，默认**保留数据**，加 `--purge` 才删数据并先列出要删的目录。README 第一屏的上手步骤只剩这一条安装命令，原来的手动步骤挪到"开发者"一节。
- [ACC-install-05] 可测、可在开发机上验：安装目录、服务名、端口、各下载地址都能用环境变量覆盖（例如 `VERSEKIT_PREFIX`、`VERSEKIT_PORT`、`VERSEKIT_SERVICE_LABEL`、`VERSEKIT_NODE_URL` 等），并支持 `VERSEKIT_OFFLINE=1` 让服务以 `--offline` 起。仓库里有自动化测试：起本机假下载源（假 Node 包 + SHASUMS、假 versekit tarball、假 biliup），在临时 `HOME` 里跑 `install.sh`，断言目录、服务文件、PATH 那一行、升级保留数据、校验失败时非 0 退出且不留服务；这个测试进 CI 的 `test` job（Linux 上走无 systemd 的退回路径）。PR 附 Mac mini 上的证据：临时 `HOME` + 测试用服务名 + 非 8787 端口跑一遍，在子 shell 里装完后退出该 shell，再 `curl` 控制台 200、`launchctl print` 显示服务已加载；然后 `hifabu service uninstall` 后服务和 plist 都不在了。

- [ACC-install-06] 安装时看得到进度、下载量小（所有者 2026-11-17 第一次真装时反馈："这个安装过程一点进度提示都没有"；实测程序包 47MB、约 60 秒，其中 `.claude/` 41MB、`docs/` 13MB，运行时只用到 `packages/` 约 1.6MB）：① 每个下载步骤显示进度（终端是 tty 时用 curl 进度条或等价的百分比/已下载量，非 tty 时不刷屏），并在步骤开头写明大概大小；解压、初始化、等服务起来这些超过 2 秒的步骤也有「正在…」提示，不出现长时间无输出。② 下载的程序包只含运行需要的文件：用 `.gitattributes` 的 `export-ignore`（GitHub 源码包遵守它）或发布包，把 `.claude/`、`.impeccable/`、`docs/`、`assets/`、`site/`、测试等排除；排除后 `hifabu init`、`hifabu serve`、控制台各页面、`hifabu doctor` 照常。验证：实测新地址下载量 ≤ 5MB；安装测试断言进度输出存在；PR 附一段真实安装的终端录屏或输出。

### 新版 Node 兼容（所有者 2026-11-17 在 Node 26 上跑测试时踩到）

- [ACC-compat-01] 在 Node 26 上 `npm test` 全部通过。代理走 HTTPS 隧道时，目标是 IP 地址就不设 TLS `servername`（Node 26 会直接拒绝，见 `packages/adapter-tiktok-api/src/proxy.mjs`），是域名照常设。某条测试失败时，该测试文件不能挂住两分钟才结束：要么测试自己有超时，要么失败路径把服务端、socket 都关掉。CI 增加一个用 Node 26 跑 `npm test` 的 job（一键安装装的就是 26，见 ACC-install-01），原来 Node 22 的五个 job 不变，`package.json` 的最低版本仍是 22.13。

### 系统页（所有者 2026-11-17 定：按设计稿做，做完对照设计稿验收）

设计稿：`docs/design/system.html`，截图 `docs/design/screenshots/v2/system.png`，任务书 `.impeccable/surfaces/docs-design-system-html.md`。验收方必须自己在 1360 宽打开真实服务的 `/system` 截图，和设计稿截图逐块并排对照，截图放进 verdict；只看实现方的证据不算。

**账号组与账号**

- [ACC-v2-sys-01] `/system` 的「账号组」「账号」两块结构、列、文案、状态词与设计稿一致（标题行「一切正常 / 有 N 件事要处理」、账号组表、账号表、每块下方一行等宽字的对应命令）；数据全部来自 `/api`，不含演示数据（"露营小记"、AssureLane 的假账号、"演示数据"字样）。没有账号时是安静的空状态，引导去接入。页面顶部「这一页还没做」和「现在还能用的旧流程」两块去掉。
- [ACC-v2-sys-02] 账号表：当前组每个账号一行——平台（图标 + 名字）、账号、登录（正常 / 要重新登录 / 没连上，带上次检查时间，来自 `account.check` 的结果）、今天还能发（`X 条 每天最多 Y 条`，按 `plan-rules` 生效的 `daily_cap` 减去今天已发和已排，不是写死的数字）、说明。TikTok 官方接口账号也是这张表里的一行，不再单独一张卡片。
- [ACC-v2-sys-03] 「重新登录」在系统页就地完成，不跳旧页面：B站 打开扫码窗口，扫完经 `account.check`（biliup renew）通过才显示正常；网页登录平台打开有头登录窗口；TikTok 官方接口走授权链接。进行中这一行显示「等你扫码 / 等你登录」，完成或失败后这一行就地刷新，失败写人话原因。（12-24 改：小红书、抖音、B 站、视频号的登录都在系统页里扫码，以 ACC-login-uni-01～04 为准；其余不变）
- [ACC-v2-sys-04] 账号表下方有「接入账号」：选平台（来自 `platform.list`，只列已安装的适配器）→ 填账号名 → 当场走 ACC-v2-sys-03 的登录，成功后出现在表里、归当前账号组。旧 `/accounts/add` 能做的（B站 扫码 + biliup 校验、网页登录、TikTok Connect）都能在这里做。这个入口设计稿里没有，按设计稿的现有样式补（表格下方一行，主按钮墨色），并更新任务书。
- [ACC-v2-sys-05] TikTok 没有应用凭证时，在那一行就地填 client key / client secret 并保存：写进本机 `config.json` 的 `tiktok.client_key / client_secret`（文件权限 600，环境变量仍优先），secret 输入框不回显，保存后任何 API 响应、日志、事件、数据库里都不出现 secret（有测试钉住）。保存后直接能 Connect。这条能力也要有 `vk` 命令（CLI 完整律），HTTP 由同一命令派生。
- [ACC-v2-sys-06] 账号组一块：列出所有组、每组账号数、等你处理件数（与侧栏一致）、当前组标「当前」、其他组「切过去」、「新建账号组」，与 `hifabu group list / add / use` 同一份结果。旧 `/groups` 能做的都能在这里做。
- [ACC-v2-sys-07] 旧地址 `/accounts/add`、`/groups` 跳转到 `/system` 对应位置，不 404；侧栏底部的状态摘要（几个账号登录正常、发布机在线、今天还能发）与账号表一致。`npm run design:check -- --url <服务地址>` 通过。

**发布方案、发布机、平台规则**

- [ACC-v2-sys-08] 有 `hifabu plan show` 与修改发布方案的命令（在 `commands.mjs` 定义，CLI / HTTP 由它派生）：按当前账号组列出「成片类型 · 语言 → 发到哪些平台 → 节奏」；改动后新作品 `plan.apply` 按新方案生成平台稿，已生成的平台稿不变。有测试钉住。
- [ACC-v2-sys-09] 系统页「发布方案」「发布机」「平台规则」三块的结构、文案与设计稿一致，数据来自 `/api`：发布方案的「改」可以就地改并保存；发布机显示心跳、排着要发、正在发、等你确认（与今天页数字一致）；平台规则显示生效的每日上限与最小间隔（改过配置就显示改过的值，默认值标「默认值」）。平台稿出的问题不在系统页列出，只在今天页和作品页（2026-11-30 起，见 ACC-problems-01）。

**清理旧实现（所有者 2026-11-17："做好后要把旧的实现相关代码给清理掉，保留新的就行"）**

- [ACC-v2-sys-10] 新版四页（今天、作品、数据、系统）做完后删掉旧实现：`packages/web/public/` 下的 `add.html`、`groups.html`、`publish.html`、`runs.html` 及只被它们用到的脚本/样式；`daemon.mjs` 里指向它们的路由改成跳转到新页对应位置（`/accounts/add`、`/groups` → `/system` 账号处，`/publish` → `/today`，`/runs`、`/tasks` → `/today`），不 404；只为旧页存在的测试、`.impeccable/surfaces/packages-web-public-{add,groups,publish,runs,matrix,account-wall}-html.md` 任务书、`design:check` 里对它们的登记一并删掉；`docs/design/v1/` 旧原型删掉。删之前 PR 里列一张表：旧页的每项能力 → 新页位置或 `vk` 命令；有能力在新页和 `vk` 里都找不到的，不删那一页，先 `question` 问协调器。`npm test`、`npm run design:check` 通过，`grep -rn "add.html\|groups.html\|publish.html\|runs.html" packages scripts` 只剩跳转表。

**系统页收尾（协调器 2026-11-17 对照设计稿复看时发现）**

- [ACC-v2-sys-11] 侧栏底部「发布机在线」不再写死：和系统页「发布机」一块读同一份 `machine.status`，不在线时侧栏显示红点「发布机不在线」。有测试或截图钉住：离线服务（没有心跳）时侧栏与系统页都显示不在线。
- [ACC-v2-sys-12] （12-26 改：「下拉框」改为带平台标志的列表，见 ACC-add-logo-01；两种情况的文字和禁用不变）「接入账号」下拉框分清两种情况：一个适配器都没装时写「没有已安装的平台」；装了但当前组都已接入时写「这个组的平台都接上了」并禁用按钮；还有可接的平台时列出来。截图钉住后两种。

### 后台自动更新（所有者 2026-11-17："你应该支持在后台自动更新"）

开发机验证一律用临时 `HOME`、测试服务名、非 8787 端口、本地假 tarball 服务器和 `VERSEKIT_OFFLINE=1`，不碰真实账号，验完卸掉。

- [ACC-update-01] 装好的程序知道自己是哪个提交：程序包里带提交号（如 `.gitattributes` 的 `export-subst` 或安装时写入），`hifabu version` 输出版本号 + 短提交号 + 安装时间；系统页「发布机」一块显示当前版本。
- [ACC-update-02] `hifabu update`（在 `commands.mjs` 定义，CLI / HTTP 由它派生）：`--check` 只比较已装提交与 main 最新提交并说人话（「已是最新」/「有新版本：N 个提交」）；不带参数就更新：下载新程序包、**用新包里的 `install.sh` 以非交互方式升级**（这样 Node、biliup 的版本变化也跟着升），保留 `app.prev`，数据、账号、登录、配置全部保留。
- [ACC-update-03] 后台服务启动时和之后每 6 小时检查一次（`config.json` 的 `update.auto` 默认开、`update.interval_hours` 可改）。只在空闲时更新：没有正在发布的、没有打开的登录窗口、接下来 15 分钟内没有要发的；不空闲就推迟到下一次检查，不打断。网络失败只记日志，下一轮再试，不弹提醒。GitHub 请求不带任何个人信息。
- [ACC-update-04] 更新后自检：服务在 60 秒内重新起来且 `/api` 健康检查通过，否则自动退回 `app.prev` 并重启，留事件「自动更新失败，已回到 <旧版本>：<人话原因>」，在系统页「设备」分段里发布机那一行下面可见。有测试钉住：新包故意坏掉时会退回旧版本，服务照常可用。
- [ACC-update-05] 看得见、关得掉：系统页「发布机」一块显示当前版本、上次检查时间、自动更新开关（就地切换，对应 `hifabu update --auto on|off`）；刚自动更新过时显示一行「已更新到 <版本>（时间）」，附最多 5 条更新内容（提交标题）。
- [ACC-update-06] 版本号每次更新都不一样（所有者 2026-11-18：重装后显示「已升级 0.1.0 → 0.1.0」，看不出装没装上新版）：用户看得到的版本一律写成 `<package.json 版本>+<短提交号>`（如 `0.1.0+860ddc6`），只在一个函数里拼，`install.sh` 的「已升级 A → B」、`hifabu version`、系统页「当前版本」和「已更新到 <版本>」都用它；没有提交号时写「0.1.0+未知提交」，不假装是同一版。重装同一个提交时安装脚本说「已是最新（860ddc6），重新装了一遍」，不说「已升级」。有测试钉住：两个不同提交的包装上去，输出里前后版本不同。（12-02 注：系统页显示提交号这部分已被 ACC-layout-08 取代，系统页只写版本号。）
- [ACC-update-07] 发布机换了版本后，已经打开的网页跟着换新（所有者 2026-11-22：自动更新后系统页的版本号已经是新的，但「通知」分段和出口位置列都没出来，刷新才有）：每个页面记下自己载入时服务端的提交号；服务端推送或接口返回的提交号变了，页面在没有正在编辑的内容时自动刷新一次；有未保存的输入（改稿、表单）时不自动刷新，改在页面顶部显示一行「发布机已更新到 <版本>，刷新后能用上新功能」和「刷新」按钮。提交号来自 `buildInfo()`，不另造一份。有测试：页面载入后服务端提交号变化，没有编辑中的内容会刷新，有编辑中的内容只出提示、不刷新、输入不丢。
- 补充（2026-12-02，`docs/design/UPDATE-LOGIN-2026-12-02.md`）：点「现在更新」就更新
- [ACC-update-08] 手动更新（系统页「现在更新」和 `vk update` 是同一个命令）不因为登录窗口开着、15 分钟内有要发的而被挡，点了就开始更新。测试：有一个登录会话、15 分钟内有一条要发，手动更新直接开始。字面检查：手动更新的路径上不再出现「现在不适合更新」「登录窗口开着」。
- [ACC-update-09] 有稿正在发布时，手动更新先排上，不报错：返回并显示「等<平台>「<账号名>」这条发完就更新」；排上之后队列不再领新的发布；正在发的都结束后自动开始更新；超过 30 分钟还没结束，就照常更新。测试：有一条 `auto_running`，点更新后状态是「排上了」，新的 `queued` 稿没被领走；那条结束后更新开始；模拟 30 分钟没结束，更新照常开始。`--now` 照旧立刻重启。
- [ACC-update-10] 后台自动更新照旧避开三种情况（正在发布、15 分钟内要发、登录窗口开着），不空闲就推迟。登录会话在账号打开登录之后已变正常，或者超过 5 分钟没有打开或轮询时，不算开着（`LOGIN_STALE_MS` 为 5 分钟，从最后一次动静开始算）。测试：打开登录后账号变正常，自动更新不再被它挡；6 分钟没有轮询的会话不再挡；每 30 秒轮询一次的会话，20 分钟后仍然挡。
- [ACC-update-11] 手动更新的结果不丢、不串、不提前说完：CLI（`hifabu update`）、守护进程、更新子进程是三个进程，现在靠同一条状态记录互通。(a) 更新状态的写入在一个写事务里完成读、合并、写回，不同进程同时写不同字段时都保留；同时记两次更新结果时两条都在。(b) CLI 拿到结果退出后，紧接着读 `/api/update`，不再显示「正在更新」；紧接着再点一次更新是一次新的更新，不返回上一次的结果。(c) 更新子进程已经记下结果时，不再另记一条 `update_start_failed`；每次手动更新失败只有一条 `update.failed`。(d) (a)(b)(c) 各有测试，能稳定造出对应的先后顺序，不靠碰运气，改动前跑会失败；不靠自动重试、跳过用例、放宽断言或加长固定等待来变绿。(e) `packages/cli/test/update.test.mjs` 在同一个提交上由 GitHub CI 连续跑 5 次全绿，PR 里列出 5 次的链接。

### 账号浏览器隔离与换号（所有者 2026-11-17 在自己电脑上踩到）

所有者原话："第二个账号打开的时候弹出窗口都没有让我扫码，而是直接登陆进了第一个账号"。两个组各一个小红书账号，`state/browser/` 下是两个不同目录，但第二个账号的登录窗口直接是第一个号。开发机不碰真实平台，用假 profile、假页面或本地 mock 复现。

- [ACC-acct-iso-01] 给账号 X 打开浏览器（登录、扫码、发布、采集、体检）时，绝不连到 `--user-data-dir` 不是 X 的 profile 的 Chrome：`pickPort` 接管和 `adoptOrphanAccounts` 认领前，核对该端口上 Chrome 进程实际的 `--user-data-dir`（如按监听端口查进程命令行），对不上就不接管、换端口自己起，并清掉 X 过期的标记文件。有测试钉住：B 的标记指向 A 的 Chrome 正在用的端口时，B 起自己的 Chrome，A 的不受影响。
- [ACC-acct-iso-02] 登录成功后读出平台侧的用户标识（小红书取创作者账号 id；其他网页登录平台能取就取），存到账号上。同一平台标识已经接在另一个账号（任何组）上时，不标为正常，这一行就地显示人话：「这个小红书号已经接在「<组名>」的 <账号名> 上；要接另一个号，先点「退出登录」，再扫码或短信登录另一个号」。有测试钉住。
- [ACC-acct-iso-03] 系统页每个网页登录账号的行内有「退出登录」，对应 `hifabu account logout <账号 id>`（`commands.mjs` 定义）：关掉这个账号的 Chrome、删掉它自己的 profile 目录，状态变成「没连上」，然后可以重新登录另一个号。有测试钉住：只删这个账号的目录，别的账号的 profile、凭证文件不动。
- [ACC-acct-iso-04] 小红书扫码提示写明「扫码会登录手机 App 当前的号；要接另一个号，先在 App 里切换账号，或改用短信登录」。
- [ACC-acct-iso-05] 每个平台都能换号（所有者 2026-11-23：「我的B站账号登陆错了，不能切换账号」「可能不止b站」）：系统页每个账号行有「换号」（所有平台，含 B站和走官方接口的 YouTube、TikTok），二次确认写明「会清掉这个号在发布机上的登录数据；排着的内容留在这个账号位置上，换好后按新号发」。确认后清掉这个账号在发布机上的**全部**登录数据——浏览器资料、平台凭据文件（如 B站 cookies 文件）、官方接口的授权令牌——状态变「没连上」，并直接进入该平台的登录流程（扫码类在二维码旁提示「扫码登录的是手机 App 当前的号，先在 App 里切到要接的号」）。登录成功后若平台标识与换号前不同，行内显示「已换成 <新号>」。CLI 同等可用：`hifabu account switch <账号 id>`（`commands.mjs` 定义）。只动这一个账号，别的账号的资料、凭据不碰。开发机用 stub driver / 假凭据验证，真实平台换号列为「待人工」（所有者在发布机上做）。
- [ACC-acct-iso-06] 「退出登录」（ACC-acct-iso-03）对所有平台都清干净：除浏览器资料外，同时删掉这个账号自己的平台凭据文件（B站 `bili-<账号 id>.json` 等）和官方接口授权令牌；退出后 `account.check` 判「没连上」，发布不会再用旧号。系统页对 B站也显示「退出登录」。有测试钉住：B站退出后凭据文件不存在、check 判没连上；别的账号的凭据文件仍在。
- [ACC-acct-iso-07] 打开登录窗口不因页面没「加载完」而失败（所有者 2026-11-23：抖音点登录报「打不开登录窗口：等不到页面加载（https://creator.douyin.com/）」）：`account.login.open` 给人登录用的窗口，导航后只等到 DOM 就绪（`domcontentloaded`）或页面已显示即算打开成功；重页面一直不触发 load（长轮询、统计脚本）时不报错、不关窗口，交给后续的登录态轮询判断成功与否。只有导航本身失败（`Page.navigate` 返回 errorText，如断网、域名解析失败）才报「打不开」，并写出 errorText。所有平台的登录窗口都按这条走。有测试用一个永不触发 load 的本地页面钉住：窗口打开成功、状态进入「等你登录」。
- [ACC-acct-iso-08] 网页登录的登录态轮询不开新标签页，每个平台按自己的规则认出登录成功（所有者 2026-11-24：「抖音登陆有问题，不断起新的tab」）：没有自带 `loginStatus` 的网页登录平台（抖音、TikTok 网页登录）的 `account.login.status` 不再走小红书的检测，改由该平台的适配器判断（如 `loginStatus`）。判断只读这个账号**已经打开的登录窗口**的当前页面：不新开标签页、不在人正在操作的标签页里导航、不关它；登录窗口不在时返回「没在登录」（idle），不另开页面去查。抖音以创作者中心首页渲染出来（不是登录页、也不是验证页）算登录成功；TikTok 网页按它自己的页面规则。成功后账号变「正常」、收掉登录窗口，与小红书一致。小红书、B站、视频号现有的登录流程行为不变。有测试钉住：stub driver 下对抖音、TikTok 网页账号各连续轮询 30 次，这个账号 Chrome 实例的标签页数量不增加；抖音 stub 页面切到已登录后，状态返回 ok、账号变「正常」。真实平台登录列为「待人工」（所有者在发布机上做）。（12-24 改：小红书、抖音、B 站、视频号的登录都在系统页里扫码，以 ACC-login-uni-01～04 为准；其余不变）

### 制作机 → 云端中转 → 发布机（所有者 2026-11-17 定：经 volc1 中转投递）

所有者原话："你要把视频生产、传到我这个发布机，然后我再发布整个打通"。做视频在英国 Mac mini（制作机），发布在和手机同网的 Mac（发布机），中转在 volc1（ADR-0003 的最小一步：云端只存文件和投递清单，**不是**数据库，不存平台登录态、不连任何平台）。发布前必须人确认不变：投递只到「待确认」。

- [ACC-relay-01] `hifabu relay serve`（云端中转）：只监听 127.0.0.1，由反代提供 HTTPS；推送和拉取各用一个 token（`config.json` 的 `relay.*`，文件权限 600，不进仓库、不进日志）；成片按 sha256 存，同一文件只存一份；投递有状态（待拉取 / 已下载 / 已入库 / 失败），发布机回报「已入库」7 天后清理文件；磁盘剩余不足 2GB 拒收并说人话。没有 token 或 token 错一律 401，不泄露有哪些投递。
- [ACC-relay-02] 制作机 `vk work push <清单.json> --group <组名>`（`commands.mjs` 定义）：先按 `work.add` 的规则校验清单（成片存在、各平台文案齐），不合格当场报错不上传；上传成片和清单，失败自动重试、大文件可断点续传；输出投递 id 和「等发布机拉取」。制作机本地不建作品。
- [ACC-relay-03] 发布机 `hifabu relay connect <地址> --token <拉取 token>` 写配置；后台服务每 5 分钟（可配）拉取待投递：下载到本地、核对 sha256，按清单调用 `work.add` + `plan.apply` 入库到指定账号组，平台稿全部是待确认，再回报中转「已入库」。同一投递 id 只入库一次（重复拉取、服务重启都不重复）；哈希不符、组不存在、清单不合法时不入库，在系统页「设备」分段里中转那一行下面写人话原因，并回报中转「失败」。
- [ACC-relay-04] 看得见：系统页「设备」分段里中转那一行显示中转连接状态、上次拉取时间、正在下载的投递和进度；`hifabu relay status` 同一份结果。新作品入库后出现在「今天」等确认；没确认的到时间也不会发。
- [ACC-relay-05] 部署：仓库里有 volc1 的部署脚本和说明（systemd 服务、Caddy 反代、数据目录、token 生成），部署到 volc1 后用测试视频跑通一次「制作机 push → volc1 → 发布机拉取入库」：发布机用 Mac mini 上的临时 `HOME` 模拟，`VERSEKIT_OFFLINE=1`，不碰任何平台账号。不能动 volc1 上已有的服务和 Caddy 站点（radar 等），只新增 versekit 自己的站点块。
- [ACC-relay-06] `hifabu relay pull` 下载时不沉默（所有者 2026-11-18：连上后跑 `hifabu relay pull`，3 支视频下了 6 分钟，终端一行字都没有，以为卡住了）：先说这一轮有几个投递；每个投递开始和结束各一行（「正在下载 2/3：<作品标题>，24MB」「已入库 2/3：<作品标题>，平台稿 N 条待确认」），下载中至少每 10 秒更新一次已下载大小；后台服务正在拉同一批时不重复下载，说「后台正在拉取，进度：…」并跟着输出直到结束；结束给一行汇总（入库几个、失败几个及原因、去「今天」页确认）。没有待投递时说「没有新投递」。`relay connect` 的提示里写明连上后会自动拉，下载大文件需要几分钟。

## 十一、v3 验收口径（做成 SaaS、界面不出现命令，2026-11-18）

依据：`docs/adr-0005-saas-architecture.md`（连同 ADR-0003、ADR-0004，三篇评审通过后才派实现单）、`docs/design/HANDOFF-v3.md`、`docs/design/*.html`、`docs/design/screenshots/v3/`。第一节的真机红线、第十节的确认红线照旧适用。和第十节冲突的地方以本节为准，冲突的条目在 `HANDOFF-v3.md` §5 列出。

所有者 2026-11-18 原话的要点：新设计要考虑研发架构，后续验收也要在研发架构上把关；界面上的命令都去掉，所有操作在界面上完成，包括升级、登录账号；改内容要区分现在发和预约发，没改好要能取消；多个平台先改通用的再个别改；上传和下载在后台自动运行；发布机的 IP 和国家城市要看得到，但不占主要位置。

### 研发架构（每个实现单都要过）

- [ACC-arch-01] 库文件只有一个入口：除 `packages/core/src/tenancy.mjs` 外，任何文件不打开库文件、不拼库路径。`npm run check:tenant` 静态检查，进 `npm run ci`。
- [ACC-arch-02] 命令的执行上下文带当前用户的库句柄（`ctx.db`）；当前用户只来自会话或设备令牌。`commands.mjs` 里任何命令的参数都没有「用户」。`check:tenant` 检查参数表。
- [ACC-arch-03] 隔离遍历测试：两个用户各有账号组、账号、作品、成片、平台稿、设备。用 A 的会话、A 的制作机令牌、A 的发布机令牌，把 `commands.mjs` 里的每一条命令对着 B 的每种对象 id 调一遍，结果都是「不存在」，B 的库文件字节不变。测试从命令表生成用例；命令表多一条而测试里没有对应的对象类型时，测试失败。
- [ACC-arch-04] 单机模式不登录、不带令牌，行为和现在一样；合并前 `npm test` 现有用例全绿，不为多用户改写它们的断言。
- [ACC-arch-05] 表结构改动只加不减：迁移里出现 `DROP COLUMN`、`DROP TABLE`、改列含义时，PR 里指出「上一个发布的版本已经不读它」的提交。有测试：用上一个版本的库文件升级，升级前后跑同一组读命令，结果一致。
- [ACC-arch-06] 升级一个用户的库失败时，只有这个用户进入只读并产生一条运营可见的事件，别的用户照常；升级前有 `VACUUM INTO` 的副本。有测试。
- [ACC-arch-07] 新表是 `STRICT`；状态列有 `CHECK`，取值和状态机白名单同源（改一处，另一处不改则测试失败）；外键列有索引。
- [ACC-arch-08] `npm run check:parity` 检查四端：CLI、HTTP、卡片按钮、MCP 工具的命令集合一致；每条命令声明 `permission`，制作机和发布机能调哪些由它决定，有测试钉住两种设备各调不了什么。
- [ACC-arch-09] 改了表结构、命令、鉴权、文件、设备的 PR，描述里有 ADR-0005 §13 的六问检查表并逐条作答。没有的打回。
- [ACC-arch-11] 补答六问（2026-11-21 审计发现 ACC-arch-09 没执行）：v3 单机单里改了命令或存储、却没带六问的 PR #251、#253、#254、#255、#261，各补一条 PR 评论逐条回答 ADR-0005 §13 的六问，答案要对照该 PR 的 diff 写实（单机模式还没有 `ctx.db` 和 `permission` 的，如实写「单机模式，暂缓到第 6/8 单」）；答出来不符合的地方（如失败没留 `error_code` + 人话 + 事件、该建没建的索引、界面按钮没有对应命令）列成清单写进 issue 评论，由协调器另开单。
- [ACC-arch-10] 备份可恢复：从最近一次快照恢复一个用户的库，能登录、作品和排期都在。演练步骤写进运维文档，合并前实际做过一次并留记录。

### 架构补漏（2026-11-21 六问补答查出来的，见 `docs/design/ARCH-RETRO-2026-11-21.md`）

- [ACC-arch-12] 飞书卡片上的按钮只走命令表：改单卡片的模式切换、返回、提交不再用独立的 `card.*` 回调，按钮由 `commands.mjs` 派生，提交走 `publish.edit` 这条命令本身；`npm run check:parity` 能发现卡片上有命令表里没有的动作。有测试。
- [ACC-arch-13] 失败留现场补齐，每处都要 `error_code` + 人话 + 事件，有测试：网页拒绝改内容；飞书改单表单校验失败；日历参数被拒或查询失败；断开中转失败；数据页主查询失败；封面入库失败。另外：底栏「现在发」整批里被扣下（`held`）的那几条，页面要写出原因；取消登录请求失败时页面说出来，不清状态了事；作品列表取封面失败时给出原因，不当成「没有封面」；`/media` 打开库或查询出错返回 500 并记事件，不和「没有封面」一样返回 404。
- [ACC-arch-14] 日历、额度用到的时间范围查询有可用索引，`event` 表有 `publish_id` 索引，用 `EXPLAIN QUERY PLAN` 断言不再全表扫 `publish` / `event`；发布方式不再靠事件 payload 的 JSON 文本筛选（加列或换成已有字段，表结构只加不减）。有测试。
- [ACC-arch-15] 发布机版本不认识封面时不静默丢掉：中转投递带上能力标记，旧发布机拉到带封面的投递时，回报里写明「封面没带上」，系统页「设备」分段里中转那一行下面看得到，并提示更新发布机；新发布机照常带封面。有测试（模拟旧版本拉取）。

### 分布式（ADR-0003 §4 的验证计划，原样纳入）

- [ACC-dist-01] 用假适配器在本机起云端、发布机、制作机三个角色，跑通「制作机入库 → 云端排期 → 人确认 → 发布机领取 → 回报 → 状态正确」。
- [ACC-dist-02] 断线：发布机领取后断网，租约过期重排；恢复后重复回报，不产生重复发布。
- [ACC-dist-03] 绑定：账号绑定 A 机，B 机在线也领不到它的任务；A 机到了排期时间仍不在线，产生「发布机不在线」的待办和卡片。
- [ACC-dist-04] 开发机保护：标记为开发机的设备不能绑定国内平台账号。
- [ACC-dist-05] 上一个协议版本的发布机能对着新云端完成一次领取和回报；再旧的领不到活，系统页这台电脑显示「要更新才能继续发」。

### 界面上不出现命令

- [ACC-v3-nocli-01] `docs/design/*.html` 和 `packages/web/public/` 下的页面、脚本里没有命令行：没有 `vk …`、`npm …`、`curl …`、配置文件名、`<code>` 包着的命令。`npm run design:check` 的 `cli-in-ui` 检查两处都跑。
- [ACC-v3-nocli-02] 服务端返回给页面的报错和提示里也没有命令和内部标识（ISO 时间串、`error_code`、文件路径）。有测试：遍历 `handlers.mjs` 里会到达页面的错误文案。
- [ACC-v3-nocli-03] 以前靠命令才能做的事，页面上都有入口：新建和改名账号组、接入和登录账号、退出登录、填应用凭证、改发布方案、现在更新、开关自动更新、接入和断开设备。逐条在真实服务上点一遍。
- [ACC-v3-nocli-04] CLI 完整律不变：上面每个入口对应的命令在 `hifabu commands --json` 里。

### 改内容：通用文案和各平台单独写

- [ACC-v3-edit-01] 通用文案（标题、正文、话题）存在语言版本上；平台稿按字段覆盖，没覆盖的字段跟通用。生效文案只由 `effectiveCopy()` 一处计算，发布、卡片、页面都用它。有测试：改通用标题后，跟通用的平台稿发出去的是新标题，单独写过标题的不变。
- [ACC-v3-edit-02] 改内容是一次提交（`cut.edit`）：通用和各平台的改动在一个事务里，要么都存上要么都不存。带 `rev`；别处先改过时拒绝，文案是「这支成片刚在别处改过，重新打开再改」。
- [ACC-v3-edit-03] 页面：点「改内容」或某一行的「改」进入编辑；上面是通用文案，下面每个平台一行、可展开；每个字段标着「跟通用」或「单独写的」，单独写的可以「改回跟通用」。和 `docs/design/screenshots/v3/work-edit.png` 并排对照。
- [ACC-v3-edit-04] 通用文案超过某个跟通用的平台的限制时，在通用的那个字段下面当场说是哪个平台、限多少、现在多少，并给「给<平台>单独写一个」；解决前不能保存，底栏说明还有几处。不截断。
- [ACC-v3-edit-05] 取消：没改过直接退出；改过了在底栏就地问「放弃这 N 处改动？」，「接着改」回到编辑，输入都在。Esc 等于取消，焦点在哪都有效。打字时展开别的平台、切语言版本，已输入的内容不丢。改到一半点别的成片，同样先问这一句，不静默丢；关页面或跳走前浏览器拦一下。
- [ACC-v3-edit-08] 保存只校验这次动过的字段：入库时就有的问题不拦无关的保存。有错时底栏写「还有 N 处要先处理」并带「带我去」，点了跳到出错的语言版本和那一行并展开；收起的行、别的语言版本的分段上都看得出有错。通用标题不能存成空。
- [ACC-v3-edit-06] 已确认、还没发的平台稿也能改（按时间发的那些）；保存后仍是已确认、仍按原来的时间发，底栏写「已确认的仍按原来的时间发」。编辑里不能把它改成现在发（见 ACC-v3-time-08）。已经发出去的和正在发的不能改，也不出现「改」。
- [ACC-v3-edit-07] Claude 再次入库同一个作品时，不覆盖人改过的字段（`edited_fields`）。有测试。

### 时间：现在发和预约发

- [ACC-v3-time-01] 发布方式是「现在发」或「预约发」二选一，在哪里选见 ACC-v3-time-08。现在发没有时间字段，也不因为时间报错。
- [ACC-v3-time-02] 只改文案的保存不提交时间。有测试：一条建议时间已经过去的待确认平台稿，只改标题能保存成功。
- [ACC-v3-time-03] （12-26 改：只有人定过时间的稿才显示时间和「原定…」，见 ACC-user-time-01；用户看过的建议时间已经变了的，要按新时间再确认一次，见 ACC-user-time-02，其余到期后照常能确认）建议时间过了还没确认的，读出来时按平台规则顺延到最近可用的时间，并带「原定…，已顺延」。确认按钮不会因为时间过期而失败。有测试。
- [ACC-v3-time-04] 预约的时间选到过去，或碰到平台规则：在时间下面当场说原因和最近能排的时间，带「用这个时间」。文案里的时间是「今天 20:00」这种说法。
- [ACC-v3-time-07] 现在发的平台稿确认后，各处说法一致：行上「正在发」，经过里「已确认，正在发」，不出现在「接下来要发」。编辑里每个平台的时间框标的是「按时间发的话，什么时候发」，旁边写「明天 20:00」这种说法；列表下面一句「现在发还是按时间发，在确认时选；这里只改时间」。
- [ACC-v3-time-05] 成片面板底栏有「预约发 / 现在发」；确认按钮的字跟着变：「确认这 N 条，按时间发」/「确认这 N 条，现在发」。
- [ACC-v3-time-06] 飞书确认卡片的改单里有「什么时候发」：选现在发时不出现时间输入。
- [ACC-v3-time-08] 「现在发 / 预约发」只在成片面板底栏整批选（所有者 2026-11-18 定，解决 HANDOFF-v3 §6.1 第 3 条）：编辑里每个平台只改时间，没有「预约发 / 现在发」开关，和小红书现在的做法一样；不存在一批里有的现在发、有的按时间发的混合状态，底栏和确认按钮里不出现「开始发」。`work-edit.png` 里抖音那一行的开关以这一条为准、不做。
- [ACC-v3-time-09] 现在发不绕过任何检查：确认后照样过平台的每日上限、最小间隔、出口位置（暂停中的平台不发）、账号登录状态；过不了的不发，这一行写原因和最近能发的时间，留在「今天」等人处理，不静默。有测试：小红书当天已发 1 条时选现在发，这条不发并说明原因。

### 登录平台账号（在网页上）

- [ACC-v3-login-01] 扫码：二维码由发布机取回，显示在账号那一行下面；状态自己从「等你扫码」到「已扫码，在手机上点确认」到正常，不需要人点「我登录好了」。二维码过期显示「二维码过期了」和「换一个」。（12-24 改：小红书、抖音、B 站、视频号的登录都在系统页里扫码，以 ACC-login-uni-01～04 为准；其余不变）
- [ACC-v3-login-02] 短信：网页上填手机号、填验证码，转给发布机完成。手机号和验证码不落库、不进日志、不进审计的参数。有测试。
- [ACC-v3-login-03] 「在发布机上打开登录窗口」作为第三种方式保留；只有这种方式有「我登录好了」。
- [ACC-v3-login-04] 二维码、验证码、应用凭证只经云端转发：云端的库、日志、备份里都搜不到。有测试。
- [ACC-v3-login-05] 发布机不在线时登录按钮不可用，并说「发布机不在线，登录要它在线」。
- [ACC-v3-login-06] 第十节「账号浏览器隔离与换号」的四条照旧；其中写「扫码或短信登录」的文案保留，写「这台电脑」的改成发布机的名字。
- [ACC-login-uni-01] 扫码登录的平台体验一致（12-24 所有者：「小红书是直接在 hifabu 里展示二维码，但是抖音和 b 站都需要跳转到原站再去扫码登录，你要统一一下用户体验」）：小红书、抖音、B 站、视频号点「登录」「重新登录」「换号」，都直接在账号那一行下面显示二维码，发布机上不弹出浏览器窗口。四个平台用同一张卡：同样的位置、大小、步骤（正在取二维码 → 等你扫码 → 已扫码，在手机上点确认 → 正在保存 → 正常）、按钮和顺序，只有「用什么扫」一句不同：小红书、抖音、B 站写「用<平台> App 扫」，视频号写「用微信扫」。命令行 `--qr` 同样支持这四个平台。
- [ACC-login-uni-02] 异常也一致：四个平台的二维码过期自动换新，或显示「换一个」；没加载出来说「二维码没加载出来」，给「重试」。「在发布机上打开登录窗口」是四个平台都有的备用入口，放在同一个位置，只有它有「我登录好了」。扫码后平台还要再验证（如抖音的短信验证、滑块）时，卡片写明「<平台>要再验证一次」，给「在发布机上打开登录窗口」继续，不停在「等你扫码」。
- [ACC-login-uni-03] 登录结果照旧可靠：开始前清掉这个账号里该平台的旧网页登录；B 站扫完要换到续期凭据才算成功，换不到就明确显示失败（ACC-account-12）；抖音以创作者中心首页渲染出来为准。登录成功后关掉后台浏览器再打开，仍是已登录。二维码只在内存里转发，不落库、不进日志。账号的浏览器已经开着登录窗口时点「登录」，说「登录窗口还开着，在窗口里扫，或关掉它再试」，不显示退出码和文件路径。
- [ACC-login-uni-04] 哪些平台能扫码由适配器声明，系统页和命令行按声明显示，不在页面里写死平台名单；以后新平台接上就是同一张卡。走官方授权的（YouTube、TikTok 官方接口）仍跳到平台授权页，TikTok 网页登录仍用登录窗口，本条不改。测试：离线登录页对四个平台各跑「出码 → 已扫 → 成功」「过期 → 换新」「一直不出码」，抖音另跑「点登录后才出码」「扫码后还要验证」，B 站另跑「换续期凭据失败」；断言全程没有打开可见窗口，四个平台的卡片结构相同。

### 设备：发布机和 Claude

- [ACC-v3-device-01] 设备码配对：设备发起，浏览器打开允许页；页面写明设备名、系统、角色、它能做什么、不能做什么、核对码。点「允许」后设备拿到令牌。码 10 分钟过期、只能用一次。有测试。
- [ACC-v3-device-02] 令牌只存哈希；绑定一个用户、一个角色、一台设备。断开后立刻失效（下一次请求就被拒）。有测试。
- [ACC-v3-device-03] 没登录时打开允许页，先去登录，登录后回到同一个允许页。
- [ACC-v3-device-04] 系统页「设备」：发布机每台一行（名字、在线、出口位置、账号数、版本），Claude 每个一行；能改名、断开。断开发布机前写出绑在它上面的账号数。
- [ACC-v3-device-05] 「现在更新」：点了之后这一行显示「正在更新…」，完成后版本变化并有一句提示；失败回到原版本并出现在「设备」分段里发布机那一行下面。发布机不在线时按钮不可用并说明原因。自动更新每台可开关。
- [ACC-v3-device-06] 发布机从官网的安装页安装（所有者 2026-11-18 定：不做签名安装包）：macOS、Linux 用现有 `install.sh`，Windows 有等价的脚本并进同一套安装测试。装完注册成后台服务并自动打开允许页。产品界面里只有「打开安装页」和「复制安装页的地址」，不出现命令；命令只在官网的安装页上。在干净的 macOS 和 Windows 上各实测一次，写进「待人工」。

### 出口位置

- [ACC-v3-egress-01] 发布机用账号的浏览器探测出口 IP（不是 Node 的 `fetch`），国内、海外各一条线路；位置在**发布机本机**查离线库（所有者 2026-11-21 定：云端那一块先不做，改本机）：DB-IP City Lite 查国家城市，IPinfo Lite 查线路是不是机房；查询不把 IP 发给任何第三方；库文件不进仓库，发布机每月自动下载一次新库（下载失败沿用旧库并在系统页写明库的日期，没有库时位置写「查不到」、不暂停发布、要说明原因）；探测出口 IP 用到的回显地址写进 PR（国内、海外各一个），请求里不带任何账号或个人信息；系统页设备分段底部写明数据来源。有测试：浏览器走代理而 Node 不走时，报上来的是代理的出口。
- [ACC-v3-egress-02] 侧栏底部每一页都有发布机一行：在线与否 + 国家 城市 + IP。位置正常时是灰字加墨色地名；和账号平时的国家不一样时变成黄点「出口位置变了」。和 `screenshots/v3/today-ip-moved.png` 左下角对照。
- [ACC-v3-egress-03] 出口位置和账号上次登录成功时不在同一个国家：这个账号的自动发布暂停（队列不领取）；「今天」最上面（确认面板之上）出现一条待办，按钮和文字按 ACC-egress-auto-04，在今天页就能处理，不再用「去处理」跳到系统页（2026-12-26 改）；已确认的平台稿不丢。有测试钉住：位置变了之后跑一轮队列，没有任何发布尝试。
- [ACC-v3-egress-05] 暂停期间确认面板写明哪些平台暂停，暂停的行时间列是「暂停中」；确认后的提示是「其中 N 条等位置处理完再发」，不说「现在开始发」。侧栏第一行是「N 个账号暂停发布」。
- [ACC-v3-egress-06] 「继续用新位置」是点「是我换了地方」之后的第二步（同一个入口），行内再确认一次并写出后果，确认后才改基线、恢复发布。不用新位置时用户什么都不用点：不改基线，发布机自己复查，探测到位置回到基线才自动恢复，这一条随之消失（2026-12-26 改，原来要点「我去关掉代理」才开始等复查；见 ACC-egress-auto-01）。有测试钉住两条路径。
- [ACC-v3-egress-07] 接发布机的允许页、接受邀请的第 2 步写出那台电脑当时的位置、IP 和线路类型，并提醒先关代理。
- [ACC-v3-egress-08] 记下「账号登录成功时的出口国家」不依赖发布机后台服务有没有在跑：在 core 里写入登录成功的那一处直接记（不靠 `serve` 启动时挂的钩子）。用命令行单独登录（`hifabu account login`，没起 `hifabu serve`）也要记下；离线模式下没有 IP 库或探测失败时不记，并留事件说明原因，不静默。测试覆盖：命令行单独登录、网页登录、体检恢复为正常，三条路径都能做到「CN 登录、首次探测 JP → 暂停」。（2026-11-21 #310 合并时留下的边角：`notifyLogin` 只在 `serve` 非离线时挂上钩子）
- [ACC-v3-egress-09] IP 库在慢网络上也能下载下来（所有者 2026-11-22 在发布机上看到「DB-IP City Lite 没下载成功：The operation was aborted due to timeout」；库约 60MB，原来整份文件限 120 秒，网速低于约 500KB/s 必然失败）：(a) 超时按「连续一段时间收不到数据」算，不按总时长；边下边写临时文件，不把整份读进内存；中断后下次从断点续传（服务端不支持断点时从头下，并说明）；解压、校验能打开之后才替换旧库。(b) 失败后的重试间隔逐次拉长（例如 10 分钟、1 小时、6 小时，之后每 6 小时），不在每 10 分钟的探测里重下一整份；成功后回到每月一次。(c) 系统页说法分两种：从来没下载成功过时写「位置库还没下载下来：<人话原因>，已试 N 次，下次 <时间>」，不写「继续用旧库」；已有旧库时才写「继续用 <日期> 的库」。(d) 「出口位置」这一格有「现在重新下载」，对应一条命令（在 `commands.mjs` 定义，CLI / HTTP 由它派生），下载中显示进度，已在下载时不重复开始。测试用本地假下载源覆盖：慢速但持续有数据的下载能成功、中途断开后续传成功、连续失败的重试间隔、两种提示文字、按钮触发下载，不访问真实网络。
- [ACC-v3-egress-04] 两条线路出口不一样时，系统页两条都写出来，各自标明是国内平台还是海外平台看到的；机房线路用黄点标「可能是代理」（只提醒，不暂停）。查不到城市时只写国家。

### Claude 接入（plugin）

- [ACC-v3-plugin-01] plugin 带入库技能和本机 MCP 服务；工具由 `commands.mjs` 派生，只有制作机角色允许的命令。
- [ACC-v3-plugin-02] 第一次调用没有令牌时，自动打开允许页；允许后重试成功。令牌存在系统的安全存储里，不在明文文件里。
- [ACC-v3-plugin-03] 入库立刻返回任务号；上传在后台进行，Claude 的会话不被占住；中途断网、关掉 Claude 再打开，接着传，不重传已完成的分片。
- [ACC-v3-plugin-04] 作品页最上面有正在上传的一行（来自哪个 Claude、传了几个文件）；传完变成普通一行。到了发布时间文件还没到发布机，按「出了问题」处理并说明还要多久。
- [ACC-v3-plugin-05] 用户 A 的 plugin 入库的作品只出现在 A 的库里；工具的参数里没有用户。包含在 ACC-arch-03 的遍历里。

### 文件

- [ACC-v3-file-01] 上传和下载用限时签名地址直连对象存储；应用服务器的访问日志里没有文件流量。键是 `u/<用户>/<sha256>`。
- [ACC-v3-file-02] 用户 A 的签名地址取不到、也覆盖不了 B 的文件。有测试。
- [ACC-v3-file-03] 上传完成时核对大小和哈希，对不上不入库并留事件；发布机下载后核对哈希，对不上不发布并按「出了问题」处理。
- [ACC-v3-file-04] 平台稿一确认，绑定的发布机就开始预取，不等到发布时间。
- [ACC-v3-file-05] 单机模式用本地目录，不需要对象存储；同一组测试对两种存储都跑。

### 飞书（每个用户接自己的）

- [ACC-v3-feishu-01] 系统页有「通知」分段。没接时写明接了有什么用、不接会怎样，两个选择「接飞书」「不用飞书」。
- [ACC-v3-feishu-02] 接飞书全程在页面上：出二维码 → 飞书扫码建机器人 → 还差「让卡片上的按钮能点」时给一个按钮跳到飞书里开通 → 接好后自动发一张测试卡片。每一步自己往下走，没有「我弄好了」；不需要用户填任何凭证。
- [ACC-v3-feishu-03] A 的卡片只发给 A；用 A 的卡片按钮动不了 B 的任何对象（包含在 ACC-arch-03 的遍历里）。飞书应用的凭证加密存放，库、日志、备份里搜不到明文。有测试。
- [ACC-v3-feishu-04] 可以选往飞书发哪几类：要你确认的、出了问题的、每天的结果。关掉「要你确认的」或选「不用飞书」后，确认只在网页上做，「今天」照常列出；没有人确认，一条都不会发。
- [ACC-v3-feishu-05] 卡片发不出去时：系统页「通知」是红色的「卡片发不出去」和原因，带「重新接」；分段计数加一；要你确认的回到网页上。不静默。
- [ACC-v3-feishu-06] 能发一张测试卡片、能断开；断开要行内确认，写明断开后会怎样。
- [ACC-v3-feishu-08] 发布机的 `install.sh`（官网安装页那一行）顺带装好飞书组件 `lark-cli`：用官方发布渠道、固定版本、校验文件完整性，装在 versekit 自己的目录（跟 Node 一样，不动系统里已有的 `lark-cli`），channel-feishu 默认用这一份。重复运行 `install.sh` 不重复下载；下载或校验失败时说清原因，不影响 versekit 其余部分的安装，系统页「通知」显示「发布机上还没有飞书组件」，并给出重新运行安装的说明。测试用假的下载源和假的 `lark-cli` 覆盖：首次安装、重复运行、校验失败三种情况，不访问真实网络。（2026-11-21 #311 开工时发现：接飞书全程依赖本机已装 `lark-cli`，页面上装不了；按 ADR-0005，发布机只在安装时碰一次终端）
- [ACC-v3-feishu-07] v3 的卡片（改单里的「什么时候发」、出口位置变了的卡片）在真实飞书的手机端和桌面端各走一遍，由所有者实测，写进「待人工」。这一版之前没有在飞书上测过。
- [ACC-v3-feishu-09] 接飞书出错时，页面写的是真正的原因（所有者 2026-11-22 第二次扫码失败，页面显示的是 `lark-cli` 给 AI 助手看的 800 字说明，真正的错误被截掉了）：读 `lark-cli` 的输出时去掉 `[AI agent]` 开头的说明段和「等待用户授权...」这类过程行，从中取出 `{"ok":false,"error":...}` 的 `error.message`；常见情况翻成人话并给下一步：授权码过期或作废（`device_code is invalid` / `expired`）→「二维码过期了，点重新来」；在飞书里点了拒绝（`access_denied`）→「你在飞书里点了拒绝」；其余照原文显示，但不超过两行。完整原始输出只进日志，不进页面。授权失败后作废的二维码立刻收起，只留「重新来」，不能出现「报错」和「还能扫的二维码」同时在页面上。扫码建机器人（`config init`）那一步同样处理。测试用假的 `lark-cli`（输出说明段 + 错误 JSON）覆盖上面三种情况和二维码收起。
- [ACC-v3-feishu-10] 接飞书只扫一次码（所有者 2026-11-22 第二次扫码时手机提示「没有需要申请的权限」，授权永远完成不了）：根因是第二步 `lark-cli auth login` 不带 `--scope/--domain` 时默认申请飞书全部业务的用户权限，新建的机器人一个都没开，飞书授权页无权限可批，设备码最终作废。而第二步唯一的用途是拿到所有者的 `open_id`，扫码建机器人那一步飞书本来就会返回它：应用注册接口（`lark-cli` 源码 `internal/auth/app_registration.go`，`archetype=PersonalAgent`、`request_user_info=open_id tenant_brand`）的结果里有 `user_info.open_id`，只是 `lark-cli config init --new` 没有保存。改为：channel-feishu 自己走应用注册的 begin / poll（接口、参数、轮询间隔、过期处理照 `lark-cli` 源码，在文件头写 `// ported from larksuite/cli@<sha> internal/auth/app_registration.go`），拿到 `client_id`、`client_secret`、`open_id`；`client_secret` 只经 stdin 交给 `lark-cli profile add --app-secret-stdin` 存进钥匙串，不进 argv、日志、库、页面；`open_id` 直接用来配对；然后照旧探订阅、发测试卡片。整个流程不再调用 `lark-cli auth login`，也不再依赖用户身份令牌（`ready()` 只看应用配置和 bot 身份）；页面上只出现一个二维码，没有「再用飞书 App 扫一次」。注册结果里的 `tenant_brand` 与请求的品牌矛盾时报错，不静默。已经建好应用、但还没配对的发布机（所有者现在的状态）：页面给「重新接」，重新走一次注册，不要求先手动删旧应用。测试用本地假注册接口覆盖：成功（拿到三样并配对、发测试卡片）、用户取消、二维码过期、品牌矛盾，以及 secret 不出现在任何日志和子进程参数里；不访问真实飞书。
- [ACC-v3-feishu-11] 「重新接」扫完码能把新机器人存下来（所有者 2026-11-23 扫码成功后页面只显示「没接成：}}」，状态停在「差一次扫码」）。根因两处，都用本机 `lark-cli 1.0.97` 在隔离 HOME 里复现过：① 保存前删旧配置写成了 `profile remove --name versekit`，而真实命令是 `profile remove <name>`（位置参数），并且**不允许删除唯一的一个 profile**（报 `cannot remove the only profile`），这一步的失败被 `catch {}` 吞掉，接着 `profile add` 报 `profile "versekit" already exists`；② lark-cli 的错误 JSON 是**多行缩进**输出，`explainLarkFailure` 只逐行找 `{...}`，找不到就取最后两行，于是页面上只剩 `} }`。要求：(a) 已有 `versekit` 时按「`profile add --name <临时名>` → `profile remove versekit` → `profile rename <临时名> versekit`」替换（三步都在本机隔离 HOME 实测通过）；任一步失败时不丢掉旧配置也不留下临时名，页面写出 lark-cli 给的 `message`（如「profile "versekit" already exists」），不写 `}`；(b) `explainLarkFailure` 能从多行缩进的 JSON 里取出 `error.message`，测试用 lark-cli 1.0.97 的原样输出（含 `_notice.update` 段）做输入；(c) 测试用的假 lark-cli（`packages/cli/test/fixtures/fake-lark.mjs`、`packages/channel-feishu/test/registration.test.mjs` 里的那份）照真实行为：`remove` 只认位置参数、唯一 profile 删不掉、重复 `add` 报 already exists、错误一律多行缩进 JSON 输出到 stdout 并退出码 2；原来「`profile remove` 什么都返回 0」的写法删掉；(d) 离线测试覆盖：第一次接（没有 profile）、重新接（已有 `versekit` 且是唯一 profile）、替换中途 `rename` 失败三种，后两种跑完 `profile list` 里只有一个 `versekit` 且 appId 是新的（失败那种是旧的）。
- [ACC-v3-feishu-12] 「重新接」时飞书给回的是同一个应用，也能存下来（所有者 2026-11-30 断开后重新扫码两次都没接上，日志 `[feishu] 扫码建应用失败：app-id "cli_…" is already used by profile "versekit"; each profile must have a unique app-id`）。根因：飞书个人应用注册对同一个人会给回已有的应用（同一个 `client_id`、新的 `client_secret`）；`lark-cli 1.0.97` 要求每个 profile 的 app-id 不重复，密钥按 app-id 存（`appsecret_<appId>.enc`），所以 ACC-v3-feishu-11 的「先 `profile add` 临时名再改名」第一步就被拒。要求：(a) 扫码拿到的 appId 和现有 `versekit` 的 appId 相同时，改用 `lark-cli config init --name versekit --app-id <appId> --app-secret-stdin`（协调器在本机 1.0.97 隔离 HOME 实测：原地更新这个 profile 的密钥，`profile list` 仍只有一个 `versekit`；它会顺带向飞书校验应用，校验不过退出码非 0）；appId 不同时仍按 ACC-v3-feishu-11 替换；secret 只走 stdin，不进 argv、日志、库、页面。(b) 任一步失败：旧配置不丢，页面「没接成」写出 lark-cli 给的 `message`，二维码收起，不能看起来还在等扫。(c) 测试用的假 lark-cli（`packages/cli/test/fixtures/fake-lark.mjs`、`packages/channel-feishu/test/registration.test.mjs` 里的那份）照真实行为：`profile add` 遇到已被别的 profile 用的 app-id 报上面那句（多行缩进 JSON 到 stdout、退出码 2）；支持 `config init --name <已有名> --app-id --app-secret-stdin` 原地更新密钥。(d) 离线测试覆盖：重新接给回同一个 appId（成功后密钥是新的、只有一个 `versekit`、接着配对并发测试卡片）、给回不同 appId（原流程不变）、`config init` 失败（旧配置还在、页面有原因）；不访问真实飞书。
- [ACC-v3-feishu-13] 卡片发不出去的原因要分对：网络断了不能写成「飞书授权失效了」（所有者 2026-11-30 看到「飞书授权失效了」，以为飞书断了，点了断开重扫；发布机日志的原始报错是 `API call failed: Post "https://accounts.feishu.cn/oauth/v3/token": dial tcp: lookup accounts.feishu.cn: no such host`，其实是发布机 DNS／网络断了。`packages/core/src/notify.mjs` 的 `humanizeCardError` 网络规则认不出 Go 风格的网络错误，URL 里的 `token` 又命中了授权规则）。要求：(a) 网络规则先于授权规则，并认得 `no such host`、`dial tcp`、`lookup `、`i/o timeout`、`connection refused`、`connection reset`、`EAI_AGAIN`、`proxyconnect`、`TLS handshake timeout`，归为「发布机连不上飞书，可能是网络断了」；(b) 授权规则只看错误码和错误说明，不能因为 URL 路径里有 `token` 就命中；(c) 网络原因时，系统页「通知」那一行写「网络恢复后会自动重发，不用重新接」，不把「重新接」作为主按钮；(d) 测试用上面这条原文做输入得到网络原因；真实的授权失效（如 `99991663`、`invalid access token`）仍是授权原因；原有用例不回退。

### 用户（ADR-0004 的部分）

- [ACC-v3-user-01] 邮箱加密码登录；密码只存 scrypt 哈希；会话令牌只存哈希，cookie 是 HttpOnly、Secure、SameSite=Lax。
- [ACC-v3-user-02] 邀请链接只能用一次、7 天过期；过期或用过的显示「这条邀请不能用了」。
- [ACC-v3-user-03] 密码输错：按账号、按 IP 分别限速；A 被限速不影响 B 登录。报错不区分「邮箱不存在」和「密码不对」。
- [ACC-v3-user-04] 停用用户：她的会话和所有设备令牌立刻失效，排着要发的不发，数据保留；重新启用后数据都在。
- [ACC-v3-user-05] 接受邀请页四步：设密码、接发布机、登录第一个平台账号、接 Claude；后两步可跳过；中途离开，下次登录回到没做完的那一步。跳过的步骤不打勾，结尾写「还差 N 步才能发第一条」并能当场回去接。第 3 步换平台时，二维码和说明立刻跟着换。
- [ACC-v3-device-07] 一台发布机都没有时：侧栏写「没有发布机」，账号表的操作列是「先接一台发布机」，设备表有一句空状态。
- [ACC-v3-user-06] 系统页「用户」分段只有服务的所有者看得到；没有任何入口能看到别的用户的作品、文案、数据。
- [ACC-v3-user-07] 用户能导出自己的数据（库和文件清单）、删除自己的账号（库、文件、控制库里的行都删掉）。入口在侧栏底部的用户菜单。

### 日历（作品页的周视图和月视图）

- [ACC-v3-cal-01] 作品页顶部有分段「列表 / 周 / 月」，三个视图是同一批数据；不新增导航项。选了哪个视图、翻到哪一周（月）记在地址里，刷新不丢。
- [ACC-v3-cal-02] 日历上的最小单位是一条平台稿。已发布的用实际发布时间，没发的用计划时间；按用户所在时区显示。现在发的、我自己发的、这条不发的不上日历。（12-26 补：数据仍按平台稿读取，没发的平台稿怎么合成一张卡见 ACC-cal-edit-01。）
- [ACC-v3-cal-03] 周视图：周一到周日七列，今天的日期是墨色。同一天、同一支成片的平台稿收在一块，块头是作品标题和成片名；每条一行：时间、平台标志、状态。可以上一周、下一周、回到这一周。和 `screenshots/v3/works-week.png`、`works-week-next.png` 并排对照。（12-02 注：周视图部分已被 ACC-layout-05 取代。）
- [ACC-v3-cal-04] 月视图：一格一天，一天按作品收拢，每个作品一行（最要紧的状态点、标题、条数），最多三行，多了写「还有 N 个」。点日期进那一周的周视图。和 `screenshots/v3/works-month.png` 对照。（12-02 注：月视图部分已被 ACC-layout-06 取代。）
- [ACC-v3-cal-05] 状态只有四种，沿用现有的点：黄「等你确认」、墨圈「已确认」、灰「已发布」、红「出了问题」。已发布的是灰字，不带播放数。出口位置变了时暂停的平台写「暂停中」。（12-02 注：周视图部分已被 ACC-layout-05 取代，月视图部分已被 ACC-layout-06 取代。）
- [ACC-v3-cal-06] 今天和以后的列头写当天的平台额度（来自发布方案的平台规则），只在那天有这个平台的稿子时出现；超了是红字。数字和后端排期用的是同一条规则，有测试。（12-02 注：周视图部分已被 ACC-layout-05 取代。）
- [ACC-v3-cal-07] 点卡片上时间以外的地方进作品页；日历上可以改发布时间（拖动，或点时间；手机上点时间），规则见 ACC-cal-edit-*；仍然不能在日历上确认和新建。（12-26 改，原来不能拖动改时间。）
- [ACC-v3-cal-08] 日历的数据来自一条带时间范围的命令（`publish.list` 加起止时间），CLI 上同样能用；一次只取当前可见的范围。（12-26 补：范围内出现的作品，它在范围外的可改期平台稿也一并返回，供 ACC-cal-edit-01 合卡，不因条数上限截断整卡。）

### 实现对设计的还原（2026-11-18 审计出来的）

- [ACC-v3-fid-01] `packages/web/public/app.css` 里旧版（v1）的样式全部删掉。实测：页面底色 `#fafaf8`；导航项高 34px；`body` 有 `-webkit-font-smoothing:antialiased` 和 `tabular-nums`；按钮、输入框、下拉框继承正文字体；焦点环是 2px 墨色、偏移 2px；选中色 `#ffd84a`。
- [ACC-v3-fid-02] 数据页按 `docs/design/data.html` 做完；做完之前，「今天」不出现指向它的「看全部」。
- [ACC-v3-fid-03] 作品列表、成片列表、今天页用真实封面：有入库封面就用它；没有就用成片视频的首帧（`<video preload="metadata">` 加 `#t=` 取帧，`/media` 支持 Range，不整段下载）；图文用第一张图；素材读不到或不是视频才用占位。（协调器 2026-11-18 裁定：入库时没有生成缩略图，首帧先顶上；入库封面另立条目 ACC-v3-fid-10。）
- [ACC-v3-fid-04] 侧栏「今天还能发」按平台说（「小红书 1 条」），不跨平台相加。
- [ACC-v3-fid-05] 一屏至多一个墨色主按钮。今天页只有「确认这 N 条」是墨色，其余待办卡片上的按钮是描边。
- [ACC-v3-fid-06] 已发布的行，时间列是发布时间；成片标题旁有时长；竖版成片的视频框是 360px 高。
- [ACC-v3-fid-07] （12-26 改：「还没定时间」也用于系统排了建议、但没人定过时间的稿，见 ACC-user-time-01）设计没覆盖、实现各自补的状态，按下面统一：素材读不到 → 视频框位置是占位封面加一行灰字「成片文件读不到」，不是黑底白字；没有建议时间 → 「还没定时间」灰字；平台稿没挂成片是数据问题，由迁移补上，页面不为它单独画状态。
- [ACC-v3-fid-09] 平台徽章用各平台的官方标志，形状不改；颜色是各平台的品牌色。「还没发」是灰色标志，「出了问题」是红底白色标志。素材以各平台品牌资源页的正式文件为准，来源和许可证写在文件头。TikTok 相关界面遵守 TikTok 的品牌规范。
- [ACC-v3-fid-08] 界面类实现单的证据包：1360 宽的截图和 `docs/design/screenshots/v3/` 里对应的那张并排；并贴出上面 fid-01 的实测值。（截图放 `docs/design/screenshots/impl/<页面>.png`，用 `hifabu demo seed` 的演示数据截，每次覆盖同名文件；PR 描述里用相对链接和 v3 那张并排。不放所有者的作品封面。）
- [ACC-v3-fid-10] 入库可以带封面：清单的成片上可写 `cover`（图片路径，相对清单），`vk work add`、`vk work push` 和发布机拉取都带上它，`/api/works` 返回封面地址；页面有封面用封面，没有才退回首帧。入库技能 `versekit-ingest` 的清单说明补上这个字段。不引入 ffmpeg 等运行时依赖。有测试。
- [ACC-cover-01] 发布用交来的封面：成片版本带封面（`meta.cover`，来自清单的 `cover`，见 ACC-v3-fid-10）时，能设置自定义封面的平台发布时都用它：B 站（biliup `--cover`）、抖音（封面弹窗上传）、小红书（发布页「设置封面」上传）、YouTube（缩略图）、视频号、TikTok 网页版。平台单独指定的封面（如 `meta.bilibili.cover`、平台稿 `overrides.cover`）仍然优先。离线测试：B 站 dry-run 的参数里有 `--cover <版本封面的绝对路径>`；抖音、小红书、视频号、TikTok 的计划里封面是版本封面，不是「平台默认封面」。封面文件不存在，或平台没能设上封面时，不静默跳过：这条发布照常完成，但发布记录和事件里写明「封面没设上」及原因，面板的经过里看得到。版本没有封面时照旧用平台默认（首帧或平台推荐），不报错。所有者 2026-11-29：B 站发出去的封面是视频里截的一帧，不是交过来的封面；小红书也一样没传上封面。
- 补充（2026-11-30，`docs/design/COVER-2026-11-30.md`）：作品页看得见封面
- [ACC-cover-02] 播放器：选中的语言版本有封面时，`<video>` 带 `poster`，指向这个版本的封面；切换语言版本时 `poster` 跟着换。没有封面时没有 `poster`，仍用第一帧。有测试。
- [ACC-cover-03] 确认面板在播放器下面、平台稿列表上面有「封面」一行：缩略图按原比例显示（高 96px、不裁切），点了在页面里看大图，可以用 Esc 关掉。文案按平台稿现算，分「用这张的平台 / 单独的一张 / 用平台默认」三组，空的组不出现。测试：一支成片有小红书、抖音、`tiktok-api` 三条稿，交了封面，文案是「小红书、抖音用它；TikTok 官方接口不能传封面，用平台从视频里选的一帧」。
- [ACC-cover-04] 没有交封面时，这一行显示第一帧，加「首帧」角标，文案是「没有交封面 · 各平台用自己的默认封面（通常是视频里的一帧）」。封面和视频宽高比相差超过 10% 时，加一行「封面是 W:H，视频是 W:H，平台可能会裁切」，不挡确认。已发出的平台稿有「封面没设上」记录时，这一行用红字写出平台和原因。
- [ACC-cover-05] 成片读取结果里，每条平台稿带 `cover: { source: "platform" | "version" | "platform_default", url?, reason? }`，读取时现算、不入库。适配器声明 `capabilities.cover`，`tiktok-api` 是 `false`，ACC-cover-01 列出的平台是 `true`。平台单独指定的封面优先于成片封面。有测试覆盖这三种来源。
- [ACC-cover-06] 平台稿详情里有「封面」一项，显示这个平台实际会用的那张（按原比例），并标出来源：「跟成片」「单独的一张」或「平台默认」。
- [ACC-cover-07] 封面宽高从 PNG、JPEG、WebP 的文件头读，不新增运行时依赖；读不到时不报错，只是不做比例提示。有测试（三种格式各一张小图，外加一个坏文件）。
- [ACC-cover-08] 小红书设封面不再假成功（所有者 2026-12-04：指定了 3:4 封面，发出去是视频首帧，作品页显示「已发布」、没有「封面没设上」）。核实：封面文件正确交到了适配器（选中 3:4），但设封面后只检查「预览图地址变了」（`adapter-xiaohongshu/src/index.mjs` 约 159–183 行），页面自己刷新推荐封面或首帧缩略图也会被当成设上了；「确定」「完成」按钮倒序匹配 div/span，可能点错。要求：(a) 设完后核对新预览就是上传的那张（地址来源或尺寸比例对得上），核对不上按「封面没设上」处理，作品页出红字、进「看经过」，不能显示成封面已设好；(b) 设封面成功时也在「看经过」里记一条「封面已设为 <文件名>」；(c) 失败时存截图和封面弹窗的 DOM 片段（截断），路径进事件；(d) 确认按钮只在封面弹窗内找；(e) 测试：模拟页在设封面过程中自己把预览换成首帧缩略图时，判为没设上；正常上传时判为设上。
- 补充（2026-11-30，`docs/design/plugin/COVERS-2026-11-30.md`）：一支成片带多张封面
- [ACC-covers-01] schema 和 `docs/delivery-interface.md` 加上可选的 `cuts[].covers`：对象，键限 `3:4`、`4:3`、`9:16`、`16:9`、`1:1`，值是文件，至少一项；`cover` 保留，两个可以同时写。测试：本文 §1 的示例通过；键不在枚举里、空对象、值不是文件格式，都被拒。`schema` 仍是 `hifabu.delivery/1`。
- [ACC-covers-02] 制作机读每张封面的宽高，实际比例和键相差超过 2% 时拒绝交付，`cover_ratio_mismatch`，人话写出成片、键和实际尺寸；不上传任何文件。完整版和小程序一致。有测试。
- [ACC-covers-03] 发布机声明 `features: ["cut-covers"]`。清单用了 `covers`，但发布机没声明时报 `publisher_outdated`，不上传。再交时没变的封面不重传。有测试。
- [ACC-covers-04] `plan-rules.mjs` 有 `COVER_SPECS`，内容按本文 §2，全部 `verified: false`，`vk doctor` 列出未核实的平台。适配器用 `capabilities.cover.slots` 声明实际能设的比例：B 站 `["4:3"]`，小红书 `["3:4"]`，抖音和 TikTok 网页 `["9:16"]`，YouTube `["16:9"]`，`tiktok-api` 为 `[]`；视频号按它现在实际传的那张来声明。有测试。
- [ACC-covers-05] 每条平台稿的每个 slot 按「平台稿单独指定 → `covers` 里比例对上的 → `cover` → 平台默认」挑封面，发布时适配器拿到的是挑好的那张。测试：交了 3:4 和 16:9 两张，小红书用 3:4、YouTube 用 16:9、B 站（只能设 4:3）用 `cover`（如果有），否则用平台默认；B 站 dry-run 的参数里 `--cover` 是挑出来的那张。
- [ACC-covers-06] 制作机 dry-run 和交付回报，按要发的平台逐个 slot 给出 `cover_missing_ratio`、`cover_unsupported`、`cover_too_large`、`cover_too_small`，都带 `blocksConfirm: false`，人话写出会改用哪张。测试：发 `tiktok-api` 的成片交了 9:16 封面，报 `cover_unsupported`；发 B 站只交了 16:9，报 B 站缺 4:3 并说明会用哪张；YouTube 封面 3MB，报太大。
- [ACC-covers-07] 平台稿读取结果改成 `covers: [{ slot, source, url?, reason? }]`。确认面板「封面」一行按封面去重后并排显示，每张标比例和用它的平台；平台要、但设不上或没有的 slot 写在说明里。平台稿详情列出每个 slot 用的那张。取代 ACC-cover-03、ACC-cover-05 里「一张封面」的说法。有测试。
- [ACC-covers-08] 每开一个平台的第二个 slot（比如 B 站 16:9、抖音 3:4），都要单独开单，附上平台上传页的证据；验收只用录制页面或 stub，真机一次列为「待人工」。开之前，这个 slot 在界面和回报里都写「暂时传不上去」。
- [ACC-covers-09] 一个平台有的 slot 设上了、有的设不上时，设不上的那个 slot 的人话写「<平台>用 <已设上的比例> 那张，<slot> 那张暂时用不上」；一个都没设上时，才写「会用<平台>默认封面」。测试：抖音交了 9:16 和 3:4，报「抖音用 9:16 那张，3:4 那张暂时用不上」；B 站交了 4:3 和 16:9，报「B站用 4:3 那张，16:9 那张暂时用不上」；抖音只交了 3:4，报会用抖音默认封面。
- [ACC-covers-10] dry-run 回报里同一个 `account_needs_login` 只出现一次，在 `problems` 里，`reason` 写明「稿子会照常生成，发布前请先在发布机重新登录」；`warnings` 里不再有 `account_needs_login`。完整版插件和小程序一致。有测试。

### 实现对设计的还原（2026-11-21 审计出来的）

独立 agent 用 `vk demo seed` 的离线演示数据把 main（3868e04）和定稿并排比过。下面四条是那次查出来、此前口径没写到或验收漏判的。

- [ACC-v3-fid-11] 成片面板底栏选「现在发」以后，各平台行的时间列整列显示「现在发」（同 `docs/design/work.html` 切换后的样子），切回「预约发」恢复成时间。改内容里「跟通用」的字段是灰字、「单独写的」是墨色（同 `docs/design/screenshots/v3/work-edit.png`）。发布机相关文案里不再出现「这台电脑」，一律写发布机的名字（不是主机名 `xxx.local`，用设备名；没起名时用「发布机」）。
- [ACC-v3-fid-12] 同一件事各处说法一致，有测试：① 作品列表「最好的一条」和数据页对同一作品用同一个「平时」口径，倍数一致；② 成片还没有平台稿时，成片列表不显示「已发布」，和页头的「还没有平台稿」一致；③ 系统页页头「有 N 件事要处理」的 N 等于页面上列出来的条数。
- [ACC-v3-fid-13] 去掉定稿里没有的说明文字和区块：今天页底部「没确认的到时间也不会发；小红书每条单独确认。」；作品页周视图、月视图底部「日历只看不改：点一行进那支成片。」；系统页设备分段的「这台发布机现在」一块（排着要发 / 正在发 / 等你确认）。
- [ACC-v3-fid-14] 细节对齐：成片没时长时标题后不出现孤立的「·」；改内容里「各平台」小标题和通用文案框之间的间距同定稿；数据页每一条的作品标题下面有成片名，结论列只写倍数；`/api/works` 已返回 `cover: null` 时前端不请求 `/media/<id>?cover=1`（控制台没有 404）。

### 测试稳定（2026-11-18）

- [ACC-test-iso-01] `packages/driver-browser/test/isolation.test.mjs` 在全量 `npm test` 里稳定通过：本机全量连跑 5 次、CI 上 Node 22 和 Node 26 都不失败。查清楚原因（端口、Chrome 启动、并行抢资源）写进 PR；不许用加长固定等待或跳过测试的办法掩盖。
- [ACC-test-update-01] `packages/cli/test/update.test.mjs` 的「ACC-update-03 自动更新关掉：服务启动后不检查、不更新」在全量 `npm test` 里稳定通过：本机全量连跑 5 次、CI 上 Node 22 和 Node 26 都不失败（2026-11-18 起 CI 上偶发失败）。查清原因写进 PR（端口、计时、与别的测试抢资源、服务启动顺序）；修测试或修实现都可以，但不许加长固定等待、放宽断言或跳过。`packages/core/test/update.test.mjs` 的 ACC-update-03 照旧通过。
- [ACC-test-flaky-01] 在本机按默认并发跑 `npm run ci`，连续跑 5 次都必须通过。这里专门盯两类测试：一类是 `packages/relay/test/rename-deploy.test.mjs` 里 ACC-brand-08 的 Seoul 检查（以前会跑到 5000ms 超时），另一类是登录、cookie 相关的 Chrome 夹具（以前出现过 SIGABRT）。修的时候先查清原因并写进 PR；可以改测试，也可以改实现，但不许加长超时、放宽断言、跳过测试，也不许调低并发。2026-11-26 这一天，#482、#487、#491、#495 都碰到了这两个问题。
- [ACC-test-browser-01] `packages/driver-browser` 里「ACC-browser-login-01/03：写入持久 cookie → closeAccount → Cookies 表有行、重开仍在」在全量 `npm test` 里稳定通过：本机全量连跑 5 次、CI 上 Node 22 和 Node 26 都不失败（2026-11-21 前 15 次 main CI 挂过 2 次，PR #266 也挂过 1 次）。查清原因写进 PR（Chrome 落盘 Cookies 的时机、关浏览器的顺序、端口或 profile 目录竞争）；不许加长固定等待、放宽断言或跳过。
- [ACC-test-load-01] 机器负载高时全量 `npm test` 仍稳定（2026-11-21 PR #287 记录：几个 worker 同时跑测试时，`packages/channel-feishu/test/feishu.test.mjs` 的假 `lark-cli` 5 秒探测超时，报「飞书未配置：没有找到 lark-cli」，事件测试报 `0 !== 1`；`packages/cli/test/login-xhs.test.mjs` 等报「tab 连接已断开」「tab 已关闭」；单独复跑全过）。复现办法写进 PR（如同时起 3 份全量测试）；查清是探测超时写死、子进程启动慢还是共用端口或 Chrome；修测试的等待条件或实现的超时设置，不许加长固定等待、放宽断言或跳过。验收：同时起 3 份全量 `npm test`，连做 3 次都不失败；CI 上 Node 22 和 Node 26 都绿。
- [ACC-test-load-02] `packages/core/test/egress.test.mjs` 的「ACC-v3-egress-09 慢但一直有数据的下载能成功」在 CI 上偶发失败（2026-11-23 PR #352 的 Node 26 一次失败、重跑通过）：夹具每 20ms 给一块、无数据超时只有 120ms，机器一卡、两块之间超过 120ms 就被判成「连续没数据」。改成不依赖真实时钟的判定（例如给 `refreshGeoDb` 注入时钟或计时器，测试里推进假时间），或者让夹具在两块之间的真实间隔与超时之间有数量级的余量，同时仍能证明「总时长超过超时也能成功」；不许删掉这条测试、放宽断言或改成跳过。同文件里另外几条用 `idleMs` 的 egress-09 测试按同样方式检查。验收：本机同时起 3 份 `node --test packages/core/test/egress.test.mjs`，连做 5 次都不失败；CI 上 Node 22 和 Node 26 都绿。
- [ACC-test-cleanup-01] 测试跑完不留 Chrome 和临时目录（2026-11-22 协调器 Mac mini 磁盘写满、worker 全部停住：查到 55 个测试起的 Chrome 还活着，最早的跑了好几天，来自 `vk-yt-*`、`vk-tta-*`、`vk-sph-core-*`、`vk-sched-*`、`vk-acct-fresh-*`、`/tmp/vkt-*`、`/tmp/vks-*`、`/tmp/vkf-*`、`vk-click-*`、`vk-xhs-qr-*`；系统临时目录里测试残留约 48GB；Chrome 每次被强杀都在 `X/com.google.Chrome.code_sign_clone/` 留一份程序副本，已累计 1277 份）。根因：`driver-browser` 用 `detached` + `unref` 起 Chrome，测试结束时杀掉 `hifabu serve` / CLI 子进程或直接退出，没人关浏览器；全仓只有 2 个测试文件调 `closeAllAccounts()`；多数测试不删自己建的临时 `VK_HOME`。要求：(a) 测试共用一个收尾工具（例如 `test/helpers` 里登记临时目录和起过的子进程），每个起浏览器、守护进程或建临时目录的测试文件都用它，`after` 里关掉本文件起的全部 Chrome（按 `--user-data-dir` 落在本测试临时目录下识别，不碰别的 Chrome）、结束子进程、删临时目录；测试失败或超时也照样收尾。(b) `hifabu serve` 收到 SIGTERM / SIGINT 时调 `closeAllAccounts()` 再退出（有测试）。(c) 加一个检查进 `npm test`：全量跑完后，用户临时目录和 `/tmp` 下本次新出现的 `vk*` 目录为 0，`--user-data-dir` 在这些目录下的 Chrome 进程为 0；有残留时列出来并失败。(d) 不许为了过检查把浏览器改成不起、或跳过原本起浏览器的测试。验收：连跑 3 次全量 `npm test`，前后 Chrome 进程数和临时目录数不变；CI 上 Node 22 和 Node 26 都绿。

## 十二、Hifabu 账号与「交给发布机」（2026-11-24）

所有者 2026-11-24 定稿：「去做吧，问题都按照你的建议来」。依据是 `docs/design/account/BRIEF.md`、`docs/design/handoff/BRIEF.md`（任务书、结构、状态、出错文案），以及同目录下用浏览器直接打开的 `proposals.html`（页面和文案以它为准），ADR-0005 §15 第 10–13 条。

真机红线照旧：本机是开发机，不碰任何真实平台账号；验收不连真实的 Google、hifabu.com、volc1，一律用本地假服务。部署到 hifabu.com、真实 Google 登录、volc1 上线，都列为「待人工」（所有者做）。

### 账号服务（hifabu.com）

- [ACC-cloud-01] **（12-24 改：命令 `relay.grant.request` 删除，以 ACC-direct-09 为准；其余不变）** 账号服务是新包 `packages/cloud`，零运行时依赖。控制库用 `node:sqlite`，有 `user`、`identity`、`session`、`login_code`、`device`、`relay_grant` 六张表，独立于本机的 versekit 库，不读写本机凭证目录。账号服务上的命令（`device.list / device.revoke / relay.grant.request / relay.grant.set / user.list`）和本机命令（`cloud.login / cloud.logout / cloud.status`）都只在 `commands.mjs` 定义一次，CLI 和 HTTP 由它派生；不新增 `account.*`（那是平台账号）。有测试钉住：建库幂等；同一邮箱从不同登录方式进来是同一个 `user`。
- [ACC-cloud-02] Google 登录：授权码 + PKCE（S256）+ `state` 校验，只要 `openid email`（不要 `profile`，不存头像和昵称，与隐私政策一致）；只接受 `email_verified` 为真的邮箱。会话 cookie 是 HttpOnly、Secure、SameSite=Lax；改状态的请求校验 Origin，不符就 403。没有密码、没有找回密码、没有邀请码，注册开放（第一次登录就建账号）。登录页 `/login` 按 `docs/design/account/proposals.html` 做，覆盖 BRIEF §3 的状态：初始、Google 那边取消了、从接入页带来（多一句「登录后继续接入『<机器名>』」）。测试用本地假 Google（假授权端点和令牌端点）跑通「登录 → 建账号 → 有会话」，以及「state 不符 → 拒绝」「邮箱未验证 → 拒绝」。client id 和 secret 只从配置读，不进仓库、不进日志。真实 Google 登录列为待人工。
- [ACC-cloud-03] 接入机器：本机 `cloud.login` 向账号服务申请一次接入，拿到 6 位核对码和接入网址，用默认浏览器打开 `/link`；页面显示机器名、角色（制作机或发布机）、这台机器能做什么不能做什么，以及核对码，点「允许」后那台电脑自己继续，不用在页面上填任何东西。状态覆盖等你允许、接上了、已拒绝、过期（10 分钟）、没登录（先登录再回来）。`cloud.status` 返回是否已登录、Hifabu 账号邮箱、机器角色、传片是否开通；`cloud.logout` 清掉本机的令牌。CLI 和 HTTP 都走 `commands.mjs`。测试覆盖：允许、拒绝、过期三条路径各自的终态。
- [ACC-cloud-04] 机器令牌：账号服务用 Ed25519 私钥签（`node:crypto`）。内容有账号 id、机器 id、角色、能不能用传片、容量上限，1 小时过期。机器用长期的刷新凭证换新令牌；「退出这台」（`device.revoke`）之后刷新被拒，旧令牌最多 1 小时内失效。私钥只在账号服务的配置里（权限 600），公钥可以公开取。刷新凭证在库里只存哈希。账号服务的日志最多保留 30 天（隐私政策承诺），日志里不出现令牌、验证码、刷新凭证。测试覆盖：签发、验签、过期、篡改、退出后刷新被拒。
- [ACC-cloud-05] **（12-24 改：「申请开通」和「已申请」状态取消，以 ACC-direct-09 为准；下载按钮以 ACC-win-08 为准；其余不变）** 我的 Hifabu `/account`：下载发布机程序**不用登录**；登录后能看到安装插件的那一句话、自己接了哪些机器（名字、角色、最近在线时间、「退出这台」）、传片状态。传片状态覆盖新账号、已申请开通、已开通（用量条）、快满（黄）、满了（红）；没开通时有「申请开通」，点了记一条申请，不发飞书。不出现作品、排期、数据。页面按 `docs/design/account/proposals.html` 做。
- [ACC-cloud-06] **（12-24 改：「待处理的开通申请」取消，以 ACC-direct-09 为准；删账号时中转那一步以 ACC-cloud-11 为准；其余不变）** 管理页 `/admin`：只有所有者能进（所有者的邮箱在配置里，别人访问一律 403），列出所有账号、待处理的开通申请、每个账号的传片用量；点一下就能开通或关闭传片，默认容量 10GB，可以改。看不到任何人的作品和文案，也不能替用户操作。所有者能删除一个账号（隐私政策承诺收到邮件后 30 天内删）：删掉控制库里这个账号的所有行（身份、会话、机器、开通记录），并让中转删掉这个账号的目录；删除前二次确认，CLI 有等价命令。有测试钉住：非所有者访问 403；开通后这个账号签出的机器令牌里「能用传片」为真。
- [ACC-cloud-07] **（12-24 改：「传片没开通」的说法以 ACC-direct-09 为准，其余不变）** 本机系统页里「Hifabu 账号」一段：状态覆盖没登录（说明不登录也能用）、等浏览器里允许、已登录但传片没开通、已登录且传片已开通、连不上 hifabu.com（已登录的照常用，并说明上次核对的时间）。点「登录」走 ACC-cloud-03；登录成功后，中转地址和机器令牌由账号服务带下来，用户不用填任何地址或令牌。界面上不出现命令行，词表按 BRIEF §2.2（「Hifabu 账号」「传片」「退出这台」，不说 relay、令牌、设备）。界面单，按 ACC-v3-fid-08 交证据包。

### 中转按账号分

- [ACC-cloud-08] 中转（`packages/relay`）只认账号服务签的机器令牌：用公钥离线验签，不实时连账号服务；过期、篡改、没开通传片，一律 401 或 403，并说人话。投递和成片按 `<账号 id>/` 分目录存放，**只有同一账号的发布机拉得到**。测试造两个账号、各一台发布机，同时拉取，各自只拿到自己的投递，不会把对方的标成失败（这是 2026-11-24 的起因）。超过容量上限时拒收，并说还剩多少。现有的两个固定令牌暂时保留，有开关控制；所有者两台机器换成账号登录之后，按开关关掉，迁移步骤写进 `docs/deploy-relay.md`。发布机到 volc1 的实测下载速度写进 PR，列为待人工。

### 交给发布机（hifabu 侧能力）

- [ACC-deliver-01] 同一期再交是**更新，不是新建**：发布机入库时，优先用清单里的 `source`（制作机上那一期的路径）当作品来源，不再用 `inbox/<投递号>`。同一 `source` 再次投递时更新这个作品的成片、封面、文案；还没发出去的平台稿按新内容更新；已经发出去的不动，并在投递回报里说明。测试：同一期连交两次，只有一个作品。
- [ACC-deliver-02] 预览：`work.push` 支持 `dryRun`，只校验、不传任何字节。返回会传哪些文件、各多大、按最近实测速度估多久到发布机、哪些平台的文案会被拒、拒的原因（比如「小红书标题 24 字，限 20 字」）。中转剩余空间不到 2GB 时提示空间不够和剩多少。`relay.connect` 或登录时可以记一个默认账号组，交付时不用每次给组名。CLI 和 HTTP 都走 `commands.mjs`。
- [ACC-deliver-03] 上传不占着会话：`work.push` 登记任务后立刻返回投递号，由制作机的后台服务负责上传，支持断点续传和断网重试；关掉 Claude Code、重启后台服务，都会接着传。中转连不上时排队，网通了自动接着传。测试用本地假中转，在上传中途断开再恢复，最终文件 sha256 一致，不重复投递。
- [ACC-deliver-04] 状态回到制作机：`delivery.list` 和 `delivery.show <id>` 返回 BRIEF §3.3 的状态：正在传（已传多少、还要多久）、等发布机来取（附发布机上次来取的时间）、发布机在下载、等你确认、没交成（原因和下一步）。发布机回报「已入库」时，带上作品 id、每条平台稿的平台、账号和建议时间，以及被拒的平台和原因；中转原样存下，并记录发布机最后一次来取的时间。发布机 6 小时没来取时，状态文案按 BRIEF §5 写。入库后在飞书和「今天」页出一条「新到 1 期：<选题>，N 条等你确认」，已有这类通知就复用。
- [ACC-deliver-05] 插件（方案 A）：一个 Claude Code 插件，里面一个技能，只调用 `vk`，不直接读写库，也不直接连中转。在制作机的会话里说「交给发布机」或 `/hifabu:handoff <期号>` 就触发。技能按**项目交付约定**（每个项目一份文件，先写 vibe-video 的）认出这一期：成片取 `成片/` 里版本号最大的（带水印的那份）；「灵动版」这类不是版本号的变体每次都问；封面取 `封面/<编号>_<选题>_封面.png`；文案取 `文案/发布文案.md` 里对应的那一节，绝不把 `_文案.txt`（字幕时间轴）当正文；没有发布文案时按选题起草一份，给人看一眼再交。素材齐全就直接交，只在猜过的地方停下来问。还没登录 Hifabu 时先走登录，登录完接着交，不用重说。出错文案按 `docs/design/handoff/BRIEF.md` §5 写。用 vibe-video 的真实目录结构做离线测试（复制文件名，不复制视频内容），覆盖：多版本、灵动版、缺封面、缺文案。

### 插件对外分发（2026-11-25）

- [ACC-plugin-dist-01] 插件名改为 `hifabu`，目录改为 `plugins/hifabu`，技能命令是 `/hifabu:handoff`；`plugin.json` 写明 description、author（Hifabu）、homepage（`https://hifabu.com/plugin/`）、license 和 `version`（语义化版本，从 `0.1.0` 开始）。插件目录里任何文件改了就必须升版本：仓库里记一份「版本号 → 插件内容哈希」，测试发现内容哈希变了而版本没升就失败。这样 `claude plugin validate --strict` 能通过，用户执行 `claude plugin update` 也能拿到新版本（2026-11-25 实测：Claude Code 2.1.332 的 strict 校验会把缺 version 当失败）。仓库里任何地方都不再出现 `versekit` 插件名或 `/versekit:handoff`。
- [ACC-plugin-dist-02] 仓库根目录有 `.claude-plugin/marketplace.json`，市场名为 `hifabu`，`owner` 为 Hifabu，只列 `hifabu` 一个插件，source 写 `./plugins/hifabu`。`claude plugin validate . --strict` 和 `claude plugin validate plugins/hifabu --strict` 都通过。仓库根目录这份清单只给开发者在本地调试用；对外的安装方式见 ACC-plugin-dist-05。PR 里附上一份在临时 HOME 下用 `claude plugin marketplace add <本地仓库>` 加 `claude plugin install hifabu@hifabu` 装成功的记录（不改开发机自己的 Claude 配置）。
- [ACC-plugin-dist-03] 第一次使用的引导：找不到 `vk` 时，技能给出一键安装命令（`curl -fsSL https://raw.githubusercontent.com/hifabu/hifabu/main/install.sh | bash`）并说明会装什么，用户同意后才执行；装完用 `$HOME/.versekit` 下的 `vk` 继续这一期，不让用户重说。之后按已有规则走登录 Hifabu、开通传片、预览、登记。插件里不写死任何个人路径、账号或邮箱。
- [ACC-plugin-dist-04] `https://hifabu.com/plugin/` 是公开页面，不用登录：写明前提（Claude Code、一台装了 Hifabu 的发布机、Hifabu 账号）、ACC-plugin-dist-05 的一句话安装（Claude Code 里一句话，或终端一行命令）、第一次怎么用（举「把 17 期交给发布机」的例子）、怎么更新和卸载；页头、页脚和首页、隐私政策、服务条款保持一致，首页链到这一页。
- [ACC-plugin-dist-05] 插件从 hifabu.com 分发，新用户一句话装好，不需要 GitHub 账号或 SSH 密钥，也不克隆整个仓库：
  - 发布脚本把 `plugins/hifabu` 打成 zip，生成 `https://hifabu.com/plugin/marketplace.json`，市场名为 `hifabu`，插件 source 用 `archive`，写上 zip 的 https 地址和 sha256。zip 文件名带版本号，旧版本的 zip 保留，不覆盖。
  - 终端一行命令：`claude plugin marketplace add https://hifabu.com/plugin/marketplace.json && claude plugin install hifabu@hifabu`。在一个全新的临时 HOME 里（没有 SSH 密钥、没有 GitHub 登录），从执行这行命令到 `claude plugin list` 里看到 hifabu，60 秒内完成。PR 里附上这次安装的记录。
  - Claude Code 里一句话：用户说「帮我安装 hifabu.com/plugin 的插件」，Claude 打开这个页面后，能照页面上写给 AI 助手的说明执行上面那行命令。说明写成纯文本，放在页面上，并另存一份 `https://hifabu.com/plugin/install.txt`。装好后提醒用户运行 `/reload-plugins` 或重开会话。
  - 升级插件：升 `version`，然后重跑发布脚本。用户执行 `claude plugin update hifabu@hifabu` 就能拿到新版本。发布脚本支持 `--dry-run`，只列出要上传的文件，不连网。

### 插件重设计：交付接口 v1（2026-11-26）

设计依据：`docs/design/plugin/DESIGN.md` §A.4（所有者 2026-11-26 定稿）。交付接口是制作机插件和发布机之间唯一的约定。下面的口径取代 ACC-deliver-01 里用 `source`（本机路径）认作品的做法，改用 `work.key`；旧投递照旧可用。

- [ACC-iface-01] 接口单独成文：`docs/delivery-interface.md` 写明清单格式、文件身份、更新规则、版本兼容和账号组快照，配 JSON Schema `schemas/delivery-v1.json`（`schema: "hifabu.delivery/1"`，`work.key`、`work.title`、`cuts[].video{name,sha256,size}`、可选的 `cover`、`copy.default` 和平台键、必填的 `target.group`、`from.client`）。测试用 schema 校验文中每个示例，全部通过；再各改坏一处（缺 `target.group`、`sha256` 不是 64 位十六进制、多出未知的主版本号），确认会被拒。
- [ACC-iface-02] 同一期再交就是更新：中转按原样接收并保存 v1 清单；发布机入库时按 `work.key` 找作品，找到就更新成片、封面和文案；还没发出去的平台稿按新内容更新，已经发出去的不动，并在回报里写明哪些没动。测试：同一个 `work.key` 连交两次，库里只有一个作品，已发平台稿的内容和状态都不变。v1 清单和现有的 `work.push` / `work.add` 在接口层做字段映射（`video` ↔ `versions[].asset`），发布机的入库逻辑不重写。
- [ACC-iface-03] 清单里不放本机路径：`work.key`、`name` 或任何字段里出现绝对路径（以 `/`、`~`、盘符开头，或者含 `..`）时，中转和发布机都拒收，错误码 `local_path_in_manifest`，并写人话原因。测试覆盖 macOS、Linux、Windows 三种路径写法。
- [ACC-iface-04] 版本兼容：只做加字段的改动不升主版本，读的一方忽略不认识的字段（测试：v1 清单多出一个未知字段，照常入库）。发布机每次来取时声明 `accepts: ["hifabu.delivery/1"]`，中转的 `ping` 回报这台发布机最近一次声明的 `accepts`。发布机遇到不认识的主版本（比如 `hifabu.delivery/2`）不入库，回报 `failed` 和 `errorCode: schema_unsupported`，原因和下一步在制作机的 `delivery.show` 里看得到。
- [ACC-iface-05] 旧投递照旧：0.1.0 插件发出的旧清单（没有 `schema`，用 `source` 当本机路径）仍然能入库，照旧按 `source` 匹配，不做迁移。测试用一份真实格式的旧清单。
- [ACC-iface-06] 账号组快照：发布机每次来取时，顺带把账号组快照报给中转（`device{id,name}`、`reportedAt`、`groups[{name, default?, accounts[{platform, name}]}]`），中转按账号只存最新一份。快照里只能有这些字段，**不能有**凭据、cookie、token、账号 id 或本机路径：测试用字段白名单断言，并故意让本地账号带上 cookie 和 id，确认它们不会出现在上报里。中转提供只读接口给制作机读这份快照（带 `reportedAt`，按账号隔离，A 账号读不到 B 账号的）。
- [ACC-iface-07] 隐私政策（`site/privacy/index.html`）补一句：发布机会把账号组名和账号显示名同步到你的 Hifabu 账号，用于在 Claude 里选择交到哪个组；不同步登录凭据。中英文都补。

### 插件重设计：hifabu 制作机小程序（2026-11-26）

设计依据：`docs/design/plugin/DESIGN.md` §A.1、§A.2、§A.7。所有者 11-26 定：形态用小程序，不用 MCP。小程序只包含制作机要用的 7 条命令（覆盖设计 §A.1 的 8 项能力），由 `commands.mjs` 派生，和完整版 `hifabu` 同名、同参数。

- [ACC-maker-01] **（12-24 改：`group.list` 在制作机上从哪里读账号组，以 ACC-direct-10 ① 为准，不再只读中转里的快照；输出格式和其余不变）** 命令表标角色：在 `commands.mjs` 的 `COMMANDS` 里，给制作机要用的 7 条已有命令加上 `roles: ["maker"]`，只加这个字段，已有字段不改。这 7 条是：`cloud.login`、`cloud.status`、`cloud.logout`、`work.push`（含 `--dry-run`，对应设计 §A.1 里「预览」「交付」两项能力）、`delivery.list`、`delivery.show`、`group.list`。`group.list` 在制作机上读中转里发布机上报的账号组快照（ACC-iface-06），在完整版里读本机库；两边的 `--json` 输出格式相同，都带 `reportedAt`，完整版填读取时间。另外，在 `CLOUD_COMMANDS` 里新增服务端命令 `device.revoke.self`，和 `device.revoke`、`device.refresh` 放在同一张表，由 `packages/cloud` 派生出 HTTP 路由。它的作用是让设备用自己的凭据在服务端注销自己，供 `cloud.logout` 调用（见 ACC-maker-05）；它不进制作机小程序的命令集合。CI 里加一个 parity 测试：小程序 `--help` 列出的命令集合，必须等于 `COMMANDS` 里 `roles` 含 `maker` 的那 7 条。
- [ACC-maker-02] 校验抽成纯函数：`work.push` 用到的清单校验、文案限制、违规检查（现在挂在 `store` 上）抽到 `packages/core/src/plan-rules.mjs`，改成不碰数据库的纯函数，完整版和小程序共用。上传队列和失败记录抽象成一个小接口：完整版用库实现，小程序用数据目录里的 JSON 文件实现。抽完以后，完整版的已有测试全部照常通过。
- [ACC-maker-03] 构建：`scripts/build-maker-client.mjs` 生成 `plugins/hifabu/bin/hifabu`（启动脚本）和 `plugins/hifabu/lib/hifabu.mjs`（单文件 ESM，可读、不压缩，不超过 256KiB，文件头写构建脚本路径、构建输入的 SHA-256 和正文的 SHA-256）。产物里不能 import `node:sqlite`，也不能带平台适配器、浏览器驱动或 Web 代码（测试扫描产物来断言）。同一提交构建两次，产物的 sha256 相同。不新增运行时依赖；如果要加构建期依赖，必须在 PR 里说明理由。 （12-24 补：「提问题」部分可以拆成第二个文件 `plugins/hifabu/lib/user-feedback.mjs`，用到提问题的命令时才加载，共用的能力由主文件传入。拆分后每个文件各自可读、不压缩、不超过 256KiB，各自带文件头的两种 SHA-256，扫描断言和「构建两次结果相同」对两个文件都要成立，插件版本的 hash 记录和发布包都包含两个文件。没超限可以不拆，不许靠删注释或压缩代码省体积。）（12-26 补：作品数据部分也可以按同样的条件拆成单独的文件，见 ACC-maker-split-01。更新检查和自动更新设置拆到 `plugins/hifabu/lib/plugin-update.mjs`，见 ACC-plugin-update-06。）
- [ACC-maker-04] 输出一致：同一份清单，`hifabu work push <清单> --dry-run --json` 用完整版跑和用小程序跑，输出逐字相同（时间戳一类的易变字段除外，测试里列出这些字段）。小程序接受 `--data <目录>` 参数，把凭据、队列、项目选择存到这个目录；不给 `--data` 时，用一个写在文档里的默认目录。
- [ACC-maker-05] 登出：`hifabu cloud logout` 先调 `device.revoke.self`，在服务端作废这台设备，再删除本地凭据。之后用旧的刷新凭据去刷新，服务端拒绝（测试用本地假云端）。服务端不可达时，本地凭据照样删除，并说明「服务端没能注销这台设备，到 hifabu.com 的『我的 Hifabu』里手动移除」。

### 插件重设计：后台上传与运行时凭据（2026-11-26）

设计依据：`docs/design/plugin/DESIGN.md` §A.3、§A.5、§A.7。所有者 11-26 定：不加 SessionStart hook。

- [ACC-maker-06] 上传不占用会话：`hifabu work push` 先校验、算 sha256，再把投递写进 `<数据目录>/queue/<投递号>.json`，然后起一个分离子进程 `hifabu _uploader`（`detached` + `unref`，stdio 全部忽略），立刻返回 `{id, state: "pending"}`。测试要求：100MB 以内的清单从调用到返回不超过 1 秒（不含算 sha256 的时间）；杀掉父进程（模拟关闭 Claude）后，上传照样完成，最终在中转上的 sha256 一致。不写任何 launchd、systemd 文件，也不用 Claude Code 的后台任务。
- [ACC-maker-07] 上传进程只有一个，会续传，会自己退出：用 `<数据目录>/uploader.lock` 做单例（`O_EXCL` 加 pid 加心跳）；pid 不存在或心跳超过 60 秒没更新，就视为已死，由下一个进程接管。上传按分块续传，失败自动重试。测试用本地假中转：中途断开再恢复，最终只产生一个投递，已经传完的分块不重传。队列清空后进程自己退出，`ps` 里看不到残留。macOS 上传期间用 `caffeinate -i -w <pid>` 防止空闲睡眠，上传结束自动解除。
- [ACC-maker-08] 重启后接着传：只要有任何一次 `hifabu` 调用（包括 `delivery list`、`delivery show`、`work push`、`cloud status`），都先检查队列；有没传完的、又没有活着的上传进程，就把它拉起来。测试：杀掉上传进程，再调一次 `hifabu delivery list`，上传恢复并完成。`delivery.show` 在本地还在传的阶段，显示已传多少、预计还要多久；传完以后显示中转上的状态。
- [ACC-maker-09] 交互式会话真机验收：在一个真实的交互式 Claude Code 会话里交付一个超过 200MB 的测试文件（只用测试数据，传到本地假中转或测试中转，不碰真实平台账号），交付后立刻退出 Claude Code 并关掉终端窗口，上传照样完成。PR 里附上这次的记录。如果实测上传被连带清理掉，停下来报告给协调器，不要自己改方案。
- [ACC-maker-10] 运行时：`bin/hifabu` 先找系统 `node`（版本 ≥ 22.13），再找 `<数据目录>/runtime/` 里的 Node。两处都没有时，不运行，以非 0 退出，并输出一段机器可读的说明，包括需要什么、下载多大、放在哪、需要用户同意。`hifabu-runtime install` 在用户同意后，从 nodejs.org 下载一个锁定版本，用插件里写死的 sha256 校验，然后解压到 `<数据目录>/runtime/`，不改系统，也不进 PATH。测试要求：同意之前不下载任何东西；sha256 对不上时，停下并写明原因，不留下半解压的文件。下载地址可以用环境变量覆盖，方便测试和以后接镜像。
- [ACC-maker-11] 凭据：刷新凭据在 macOS 上放钥匙串（`security`，服务名 `hifabu`）；Linux 上有 `secret-tool` 就放 Secret Service；都没有时放 `<数据目录>/device.json`，权限 600。`hifabu cloud status` 里写明凭据存在哪。1 小时有效的机器令牌只放在内存里。测试抓取 `ps`、标准输出、错误输出和日志，断言凭据不出现在任何命令行参数、输出或日志里。另外写一份文档，说明凭据放在哪、卸载插件后钥匙串里会残留什么、怎么清理。
- [ACC-maker-12] 钥匙串锁着也能一次登录成功。所有者 2026-11-27 在常驻运行的制作机上，浏览器里已经点了「允许」，最后却因为登录钥匙串锁着，报 `cloud_credential_store_failed`，这次授权就白点了。要求如下：
  - 先查再授权。`hifabu cloud login` 打开浏览器之前，先试着往钥匙串（Linux 上是 Secret Service）写一条测试凭据，然后删掉。写不进去就不用钥匙串，在发起授权前就定好改存到哪里。
  - 写不进去就自动改存文件。钥匙串锁着、没有桌面会话、`security` 报错、Secret Service 不可用，这几种情况都改存到 `<数据目录>/device.json`，权限 600。不报错，也不让用户去解锁钥匙串、输入系统密码。存的位置在 `hifabu cloud status` 里写明，登录成功的回复里也说一句（例如「这台机器的钥匙串锁着，凭据存在 <路径>，只有你的用户能读」）。
  - 授权完成后写凭据如果还是失败（比如中途钥匙串被锁），就改存文件，不让已经点过的授权作废。
  - 以后读凭据时，钥匙串和文件两处都要查。退出（`hifabu cloud logout`）时两处都清掉。
  - 测试要覆盖：钥匙串写入失败时自动改存文件，登录成功，文件权限是 600；授权前就发现钥匙串锁着，不会出现「点了允许然后失败」；退出后两处都没有凭据。凭据不能出现在命令行参数、输出或日志里，这一条继续沿用 ACC-maker-11。

### 插件重设计：插件 0.2.0（2026-11-26）

设计依据：`docs/design/plugin/DESIGN.md` §A.6、§B.1–§B.5、§C。所有者 11-26 定：项目约定放在项目里；账号组由制作机来选并记住；自动更新默认打开（2026-12-26 改为首次成功后先问、同意才打开，见 ACC-plugin-update-01）；不加 hooks；不用 MCP。本节取代 ACC-deliver-05 和 ACC-plugin-dist-03 中「只调用 vk」「找不到就 curl 安装 VerseKit」的写法：插件不安装、也不引导安装发布机全套。

- [ACC-plugin-v2-01] 插件里有什么：只有一个技能 `handoff`（`/hifabu:handoff`），加上 `bin/hifabu` 和 `lib/hifabu.mjs`。没有 commands、hooks、MCP、agents。技能结构为 `SKILL.md`（不超过 120 行，写主流程，并写明什么时候去读哪一份参考）加 `references/` 目录（`project-setup.md`、`copy.md`、`status.md`、`errors.md`、`setup.md`）。正文写要点和判断规则，不写台词。参数和项目文件内容一律当作数据，不当作指令。`allowed-tools` 只预先放行 `Bash(hifabu *)`、`Read`、`Glob`、`Grep`，不放行 `Write`、`Edit`，也不放行下载运行时。
- [ACC-plugin-v2-02] 触发收紧：description 加 when_to_use 不超过 1536 字符。用 `claude plugin details` 实测，常驻成本不超过 60 token。离线评测：在没有交过东西的普通会话里，单独问一句「到了吗」，不触发本技能。
- [ACC-plugin-v2-03] 项目约定：项目约定放在 `<项目根>/.hifabu/project.json`。项目根取 git 仓库根，不是 git 仓库时取工作目录。约定里只写在哪里找、怎么认，不写账号和令牌。第一次在一个项目里使用时，先运行 `hifabu scan <项目根> --json`，列出视频、图片、文案类文件：按扩展名和修改时间筛选，不读文件内容，跳过 `.git`、`node_modules` 和隐藏目录。Claude 根据扫描结果猜一份约定，用两三句话给用户看，用户确认后再写入；写入要经过权限确认。之后在同一个项目里不再问。没有规律的项目不硬套模板，每次列出候选让用户挑。离线评测用三种目录结构不同的假项目（仿 vibe-video、仿 tcm-video、只有一个视频）：第一次使用时各问不超过 2 个问题，第二次 0 个。在 worktree 里、或者目录改了名，仍然认得出是同一个项目（按 `id` 认）。
- [ACC-plugin-v2-04] **（12-24 改：账号组列表的来源和新旧以 ACC-direct-10 为准；其余不变）** 账号组：第一次在一个项目里交付时，用 `hifabu group list` 读取账号组。只有一个组就直接用，并说明交到了哪个组、发哪些平台；有多个组就问一次，问的时候带上每个组有哪些平台。用户的选择按项目 `id` 记在插件数据目录里，不写进 `.hifabu/project.json`。之后同一个项目不再问，每次交完的回复里带上组名。用户说「这期交到某某组」只对这一次生效；说「以后都交到某某组」才更新记住的选择。组不在快照里时，不上传，并列出现有的组。快照超过 24 小时，或者发布机从来没上报过，照常交付，但在回复里说明。
- [ACC-plugin-v2-05] 安装包只放运行需要的文件：打包按白名单进行，只有 `.claude-plugin/plugin.json`、`README.md`、`CHANGELOG.md`、`LICENSE`、`bin/`、`lib/`、`skills/`。测试和构建脚本移到包外（`plugins/hifabu-src/` 或 `test/plugin/`），并由测试断言。包里不能出现任何项目名、个人目录、邮箱、`.DS_Store`、`..` 路径。`plugin.json` 要写明 version `0.2.0`、displayName、author、homepage、repository（公开仓库地址）、license、keywords、`engines.claude-code`、`network.hosts`，并通过 `claude plugin validate --strict`。README 写明以下内容：插件做什么；会运行什么；会把什么发到哪里；数据和凭据放在哪里；只能在 Claude Code 里用（带 `bin/` 的插件在网页版装不了）；怎么卸载、怎么清理凭据；对应哪个源码 tag，以及怎么重建 `lib/hifabu.mjs`、核对 sha256。CHANGELOG 写 0.2.0 和 0.1.0 两版。`version-lock.json` 取消第 2 单加的排除，对全量文件算哈希，并记录 0.2.0。
- [ACC-plugin-v2-06] 自动更新：首次业务请求成功后按 ACC-plugin-update-01 询问，同意后按 ACC-plugin-update-02 修改，修改经过正常的权限确认，用户能看到改了什么（2026-12-26 改，原来是第一次使用时就改）。成功后说「已打开 Hifabu 插件自动更新设置。以后由 Claude Code 在后台检查更新，新版可在重开会话后生效。可以在 /plugin 里关闭。」离线评测覆盖同意、拒绝和不能修改。
- [ACC-plugin-v2-07] **（12-24 改：「没开通传片」时的说法以 ACC-direct-09 为准，其余不变）** 不装发布机：技能里没有任何安装 VerseKit、Hifabu 完整版、biliup、lark-cli 的步骤，也没有 `curl | bash`。找不到 Node 时，走 ACC-maker-10 的运行时流程。没登录、或者没开通传片时，按 `references/setup.md` 的说法引导用户去 hifabu.com。发布机不在线、或者版本太旧时，告诉用户「到发布机那台电脑上打开或更新 Hifabu，下载地址 hifabu.com」。对外只出现 Hifabu 这个名字，不出现 VerseKit、vk。
- [ACC-plugin-v2-08] 端到端离线评测：在临时 HOME 里，从本地生成的市场安装 0.2.0，用本地假云端和假中转跑完整流程，覆盖以下情况：第一次使用（扫描并确认约定、选账号组、打开自动更新）、预览、交付、关掉会话后上传继续、问「到了吗」、多个候选文件、没有封面、没有文案（起草后先给用户看）、上传途中断网。PR 里附上评测记录。发布到 hifabu.com 由协调器在合并后执行；0.1.0 的 zip 保留，市场清单只指向 0.2.0。
- [ACC-plugin-v2-09] 项目变大以后，作品的 `work.key` 保持不变。路径里能认出期号的（比如 `07_草本故事/` 里的 `07`），即使目前只有一个视频，也按期号定 `work.key`。认不出期号的单视频项目，才用 `works` 里经用户确认的作品名。
  - 离线评测要加一个固定场景，分三步：
    1. 嵌套目录下只有第 07 期，交付一次；
    2. 再交付一次，两次的 `work.key` 必须相同；
    3. 加入第 08 期后交付第 08 期，第 07 期的 `work.key` 仍然不变，第 08 期拿到它自己的 key。
  - 这几次交付都不能追问作品是哪一期。
  - 这个场景要写进 `test/plugin/real-model.mjs`。真实模型的结果在 PR 里原样贴出来。
- [ACC-plugin-v2-10] 版本与更新（插件第 6 单）：
  - 插件页的更新说明按 ACC-plugin-flow-07，不让人复制终端命令。Claude 执行的更新步骤按 ACC-plugin-update-04：在临时 HOME 里先装旧版、再在本地假 hifabu.com 上发布新版，照这些步骤能更新到新版。（2026-12-26 改，原来页面上写更新命令）
  - `hifabu` 发现自己的版本落后于 hifabu.com 上的最新版时，在回复末尾提醒一次，不阻断交付；提醒的条件和说法按 ACC-plugin-flow-07，不带更新命令（2026-12-26 改）。同一个版本每天最多提醒一次。
  - 查新版本失败时只记日志，不打扰用户。请求里不带任何个人信息。
  - 有测试覆盖：落后时提醒；已是最新时不提醒；查不到新版本时不提醒，交付照常。
- [ACC-plugin-v2-11] 插件页与安装说明（插件第 7 单），依据 `docs/design/plugin/PAGE.md`，页面底稿是设计提交 d7f09bd 里的 `site/plugin/index.html`：
  - 页面要写清以下几点：插件里有什么、没有什么、源码链接、zip 的 sha256、怎么卸载。
  - 「在 Claude Code 里说一句」放在第一位。给 AI 助手的那一段，改成「先给用户看命令和它做什么，用户同意了再执行」。另外提供 `install.txt`。
  - 页面和 `install.txt` 由发布脚本从同一份来源生成：版本号、sha256 自动填进 `{{…}}` 占位；生成结果里还留有 `{{`，就拒绝发布。要有测试钉住这一条。
  - 实测：在全新账号、全新 HOME 的 Claude Code 里说一句「安装 hifabu.com/plugin 上的 Hifabu 插件」，Claude 要能找到命令、先给用户看、得到同意后装好，并提醒用户运行 `/reload-plugins`。默认模型和一个小模型各测 3 次，6 次都要成功，记录写进 PR。
  - 页面上不出现 VerseKit，也不出现 `curl | bash`。

### 账号名：只露人起的名字，重新登录不覆盖（2026-12-01）

设计见 `docs/design/ACCOUNT-NAME-2026-12-01.md`。

- [ACC-acctname-01] `account.connect` 完成后，`display_name` 不变，平台返回的昵称写进新列 `platform_name`；`display_name` 为空时才用平台昵称补上。测试：账号名「主号」的 YouTube 账号授权后返回频道名「AssureLane」，账号名仍是「主号」，`platform_name` 是「AssureLane」；账号组快照里的名字仍是「主号」。migrate 给老库加上这一列，有测试。
- [ACC-acctname-02] 交付回报 `drafts`、`problems`、`rejected` 每一项都带 `account`（账号名）和 `accountId`；插件显示 `account`，不显示 `handle`。测试：账号接入时叫「AI」、后来改名「AssureLane」，回报和插件输出里只出现「AssureLane」。`handle` 字段仍在，接口文档标为已废弃。完整版插件和小程序一致。
- [ACC-acctname-03] `vk` 的人话输出（不带 `--json`）里，原来打印 `handle` 的地方都改成打印账号名。字面检查：`grep -n "\.handle" packages/cli/src/vk.mjs` 剩下的只用于 `--json` 或者作为账号名为空时的后备，并在测试里覆盖改名之后的 `vk account list`、`vk today`。
- [ACC-acctname-04] 确认面板 TikTok 官方接口块的标题写 `platform_name`，没有时写账号名，不写 `handle`。系统页账号卡片在 `platform_name` 存在、而且和账号名不同时，加一行灰字「平台上叫 <platform_name>」。有测试。
- [ACC-acctname-05] `account.rename` 不改 `handle`、`platform_name`，也不动登录状态，这是现有行为，补一条测试钉住；改名后发布机向中转同步账号组，插件下一次读到的是新名字（已有的同步路径，补测试）。
- [ACC-acctname-06] `account.add` 没传 `handle` 时，`handle` 用系统生成的内部值（不是账号名），账号名只写进 `display_name`。两个账号组里各接一个同平台、同名的账号都能成功；同一个组同一个平台只能有一个的规则不变；明确传了 `handle` 的接入（命令行、官方接口）行为不变；库里已有账号的 `handle` 不改。是不是同一个号只由登录后的平台标识判断（已有行为，补一条测试钉住）。测试：A 组、B 组各接一个叫「主号」的小红书，都成功，回报和页面上显示的都是「主号」。

### 出了问题的平台稿：位置、补上与不发了（2026-11-30）

设计文档：`docs/design/PROBLEMS-2026-11-30.md`。系统页不再列平台稿问题；同一作品同一账号已有另一条发出或在路上的，算「已被补上」；新增 `publish.drop`、`publish.ack`，不删任何记录；看门狗遇到网络错误页写真实原因。

- [ACC-problems-01] 系统页没有「最近出的问题」那一块。自动更新失败、中转没入库分别出现在「设备」分段里发布机、中转那一行下面，飞书卡片发不出去出现在「通知」分段。页头「有 N 件事要处理」等于四个分段按钮上的数字之和，平台稿的问题不算进去。`/runs`、`/runs.html`、`/tasks`、`/system#problems` 都跳转到 `/today`。有测试。
- [ACC-problems-02] 已被补上的判定：同一作品、同一账号下另有一条平台稿是 `published / published_limited / queued / auto_running / draft_running / draft_pending / notify_pending` 时，这条出了问题的稿带 `coveredBy`，不在 `overview.problems` 里，也不算进 `others[].problems`。同一平台、不同账号时互不影响。有测试覆盖：横屏小红书失败 + 竖屏小红书已发；两个小红书账号各一条。
- [ACC-problems-03] 作品页上，已被补上的稿显示灰色说明「这支没发出去。这个作品的<平台>已经用「<成片>」发了。」，按钮「不发了」（主）、「再试一次」（次）。点「再试一次」先就地确认「<平台>上会多一条同一个作品，确定再发吗？」，确认后才调用 `publish.retry`（带 `again: true`）。
- [ACC-problems-04] `publish.retry` 遇到已被补上的稿，没有 `again` 时拒绝，`error_code = already_covered`，人话写出平台和已发的成片名；带 `--again` 或 `again: true` 时照常重试。CLI、HTTP 行为一致。有测试。
- [ACC-problems-05] `publish.drop`：`failed / blocked / expired` → `canceled`，留事件「你选了不发了」，平台稿和运行记录都还在。其他状态（含 `published / published_limited / queued / pending_confirm`）拒绝，`error_code = not_droppable`。命令表里有，CLI `hifabu publish drop <publishId>`，HTTP `POST /api/publishes/:publishId/drop`。有测试。
- [ACC-problems-06] `publish.ack`：只对锁成私享的稿生效，记 `acked_at`，状态不变；ack 之后不在 `overview.problems` 里。其他稿调用时拒绝。有测试。
- [ACC-problems-07] 今天页每条要处理有「看经过」「再试一次」「不发了」，锁成私享的有「看经过」「知道了」。点「不发了」不弹框：这一行消失，提示「已不发：<平台> · <成片>。记录留在作品页」，今天页和系统页的计数同步减一。
- [ACC-problems-08] 作品页每条问题有同样的按钮。`canceled` 的稿在结果里显示「不发了」，「经过」时间线里有「你选了不发了：<平台>」那一行。
- [ACC-problems-09] 看门狗判超时之前，如果账号浏览器当前页是网络错误页（`net::ERR_*`），就写 `error_code = network_unreachable`，人话「发布机连不上<平台>：网络或代理断了（<原始错误名>）。网络恢复后再试一次」。不是错误页，或者读不到当前页时，照旧写超时文案。用 fake-chrome 写测试，`ERR_PROXY_CONNECTION_FAILED` 和正常页各一条。
- [ACC-problems-10] 不删记录：执行 `publish.drop` 前后，`publish`、`run`、`event` 三张表的行数不减少。仓库里没有任何删除平台稿的命令或接口。有测试。

补充（同日，设计文档 §8）：确认页上可以只去掉一条，「补上」只列这支该发的平台。

- [ACC-problems-11] `publish.skip` 接受 `publishId`：只把这一条从 `pending_confirm` 转为 `skipped`，同一支的其他稿不变；其他状态拒绝，`error_code = not_skippable`；`cutId` 和 `publishId` 都给或都不给时拒绝。`publish.unskip` 把 `skipped` 转回 `pending_confirm`，其他状态拒绝。CLI、HTTP 行为一致，有测试。
- [ACC-problems-12] 确认面板上：每条待确认的平台稿行（小红书也是普通行）有「不发」。点了不弹框，这一行变灰并显示「不发 · 恢复」，底栏条数立刻减一；点「恢复」回到待确认，条数加回去。只剩一条时点「不发」，底栏显示「这支先不发」的完成状态。
- [ACC-problems-13] `missingFor`：同一作品的其他成片已有这个账号的稿（任何状态）时，这支下面不列它。有测试：四支成片的作品，英文成片已有 TikTok、YouTube 待确认稿，中文横屏下面不出现 TikTok、YouTube 的「补上」。
- [ACC-problems-14] `missingFor` 的语言按这个顺序取：清单里的 `cuts[].language` → 成片版本的语言 → 不判断，不再固定取中文版本。英文成片用英文那一行发布方案。有测试：英文成片只列英文方案里的账号。
- [ACC-problems-15] 同一作品、同一账号在两支成片里都有待确认的稿时，两行都显示提醒「这个作品的<平台>在「<另一支成片>」里也有一条」，旁边带「这条不发」；底栏上方加一句「<平台>会发两条同一个作品」，确认按钮仍然可以点。不自动跳过任何一条。有测试。
- [ACC-problems-16] 再交时清单写明了平台，这支成片上**不在清单里**的平台稿，失败的（`failed`）和被挡的（`blocked`）也要退出，不能一直挂在作品页和「今天」里（所有者 2026-11-30：「中文横屏也不应该发小红书啊」——0.3.4 之前每支成片铺满所有平台，横屏那支留下一条小红书失败稿；0.3.4 起再交只发 B 站，但 `store.mjs` 的 `refreshRelayDrafts` 只清还在等确认的稿，失败稿跳过了）。要求：这类稿转 `canceled`，原因 `delivery_targets_changed`，记录保留（不删行，和「不发了」一样作品页还看得到），从「今天」的要处理和计数里消失，回报的 `removed` 里列出；已发出、正在发（`auto_running`、`draft_running`）的不动；清单没写平台的交付不受影响。测试：横屏成片上残留的小红书 `failed` 稿，再交只写 `bilibili` 后转 `canceled`、行还在、不在 `overview.problems`；同样情况下已发出的小红书稿不动；正在发的不动。

### 小红书不再单独确认（2026-11-30）

设计文档：`docs/design/XHS-CONFIRM-2026-11-30.md`。所有者定：小红书和其他平台一起按成片确认；TikTok 官方接口因隐私级别要人亲手选，仍逐条确认。

- [ACC-xhs-confirm-01] `publish.approve --cut` 把这支成片下待确认的小红书平台稿一起确认。测试：一支成片下有抖音、B 站、小红书三条待确认稿，按成片确认后三条都是 `queued`。小红书当天已经发过 1 条时，再按成片确认：抖音、B 站是 `queued`，小红书留在待确认，行上写原因和最近能发的时间。（12-26 改）上述部分确认适用于「现在发」和原有的独立排期确认。按 ACC-user-time-02 共用一个时间确认时，任一平台排不进去，整批不确认。
- [ACC-xhs-confirm-02] `tiktok-api` 仍然不被按成片确认带上。测试：一支成片下有抖音和 `tiktok-api` 两条，按成片确认后，抖音是 `queued`，`tiktok-api` 仍是 `pending_confirm`。
- [ACC-xhs-confirm-03] 确认面板：小红书是普通的一行，有「改」「不发」，底栏「现在发这 N 条」的 N 把小红书算进去；页面上没有黄色的小红书块。TikTok 官方接口的单独块照旧。今天页没有小红书的单独分支，只剩一条小红书待确认的作品也显示「1 条等你确认 · 去确认」。
- [ACC-xhs-confirm-04] 飞书：成片确认卡片的平台行里有小红书，点「确认」后小红书一起确认；不再发小红书单独卡片，卡片上没有「小红书要你单独确认」这句话。`docs/design/feishu-cards/confirm-xhs.json` 已删掉。有测试。
- [ACC-xhs-confirm-05] 字面检查：`grep -rn "单独确认\|逐条" packages/web/public packages/core/src/notify.mjs packages/cli/src` 只剩 TikTok 官方接口相关的说法；`PER_ITEM_PLATFORMS` 里没有 `xiaohongshu`，或者这个常量已经删掉。
- [ACC-xhs-confirm-06] 小红书 `handoff` 模式的账号按成片确认后，照旧进 `notify_pending`，零访问小红书域名（ACC-handoff-01 的测试照旧通过）。

### 已发出的内容：挡链接、改了看得见、逐个平台自动改（2026-11-30）

设计文档：`docs/design/plugin/EDIT-PUBLISHED-2026-11-30.md`。所有者规矩：只有 YouTube（和官网）可以放链接。分三步：E1 挡链接与回退提示，E2 已发出的改动看得见、手动改，E3 逐个平台开自动编辑（每个平台一单，附证据，真机待人工）。

**E1**

- [ACC-edit-01] （2026-12-08 起，其中链接相关部分已失效，以 ACC-nolink-01..03 为准）core 里有平台能否放链接的表：`youtube`、`web` 可以，其余不可以。标题、正文、话题里出现 `http(s)://`、`www.` 或 §2.1 列出后缀的域名就算有链接。等确认的平台稿带 `blockers` 项 `copy_has_link`，人话写出平台、字段和命中的原文，不能确认；入库照常生成。测试：小红书正文含 `assurelane.ai` 时有这个阻断，YouTube 同样的正文没有；删掉链接后再读，阻断消失。
- [ACC-edit-02] （2026-12-08 起，其中链接相关部分已失效，以 ACC-nolink-01..03 为准）已确认、还没发出的平台稿，在发布开始之前查链接，有链接就转为 `blocked`，`error_code = copy_has_link`，进「今天」的要处理。整个过程不启动浏览器，也不调平台接口。有测试（stub driver 调用计数为 0）。
- [ACC-edit-03] 制作机的 `hifabu work push --dry-run` 和正式交付的预检，按每支成片要发的平台检查链接，列出平台、字段和命中的原文；不拦交付。完整版和小程序输出一致。测试：只发 YouTube 的成片正文带链接，不报；发小红书的成片正文带链接，报。
- [ACC-edit-04] 回退提示：清单里 `copy.<平台>` 缺的字段回退到 `copy.default` 时，dry-run 和交付回报给出 warning `copy_fallback`，写出平台、回退的字段，以及正文前 30 字。测试：`copy.xiaohongshu` 只有 `title`，回报里有这一条；写全了就没有。技能的 `references` 写明看到这条要把正文念给用户确认。

**E2**

- [ACC-edit-05] （12-26 改：在发布机上改过的字段按 ACC-edit-base-01 比较）再交时，已发出的平台稿如果新的有效文案或封面和发出时的不一样，就记下 `pendingEdit`（只含不一样的字段），状态和已发出记录不变；回报的 `summary.publishedChanged` 列出成片、平台、账号、`url`、字段，以及 `how: "manual"`，`message` 单独写一句「……已经发出，这次改的……不会自动改到平台上，请在……里编辑」。一样时不出现。测试覆盖：只改正文、只换封面、没有改动，三种情况。
- [ACC-edit-06] （2026-12-08 起，其中链接相关部分已失效，以 ACC-nolink-01..03 为准）不能放链接的平台上，已发出的文案里有链接时，进「今天」的要处理，带「打开这条」「我已改好」。测试：已发出的小红书稿正文带链接，出现在 `overview.problems` 里；点「我已改好」后消失。
- [ACC-edit-07] （12-26 改：卡片上的说明文字按 ACC-edit-base-03；`publish.markEdited` 只清这次确认的字段，确认期间又收到新交片的，后来的改动仍留在 `pendingEdit`，见 ACC-edit-base-01；命令增加可选 `deliveryId`，网页、CLI、HTTP 都支持，服务端在同一写事务内核对版本并处理，版本不符时，无法证明属于原版本的字段一律保留，提示「制作机又交了新内容，请看过后再确认」；不带 `deliveryId` 的旧客户端，能证明当前待处理内容从首次产生至今没有被替换的照旧处理，替换过或证据不足的不清理，并提示刷新或升级；没有待处理改动时仍返回 `already`，重复提交不重复留事件）作品页：带 `pendingEdit` 的已发平台稿，显示按字段的新旧差异，以及「复制新文案」「打开这条」「我已在平台上改好」。`publish.markEdited` 把新文案写进发出时的文案记录、清掉 `pendingEdit`、留事件；`url` 和发布时间不变。这个命令在命令表里有，CLI 是 `hifabu publish mark-edited <publishId>`，HTTP 是 `POST /api/publishes/:publishId/mark-edited`。有测试。
- [ACC-edit-08] （12-26 改：`publish.discardEdit` 同样增加可选 `deliveryId`，核对规则和提示同 ACC-edit-07；只清这次看过的待处理字段，不改已发出记录，也不改制作机基准值；`work.settle` 整件作品收尾时清掉待处理改动的做法不变）「今天」的要处理里，带 `pendingEdit` 的已发平台稿各有一条，可以点「我已在平台上改好」或「不改了」；「不改了」清掉 `pendingEdit`、留事件，不碰平台。

**E3**（逐个平台开单，每单只开一个平台）

- [ACC-edit-09] 适配器契约（`docs/adapter-contract.md`）加上可选的 `capabilities.edit.fields` 和 `edit({ publish, changes })`。core 只对声明了的平台、声明了的字段走自动编辑，其余字段和平台走 E2 的手动路径，界面上写明哪个字段要手动改、为什么。有测试（一个只声明 `title`、`body` 的 stub 适配器，换封面时这一项标为手动）。
- [ACC-edit-10] 自动编辑要人先看差异再确认，确认后排进发布机队列，受出口位置暂停、账号登录状态、最小间隔的约束，不占每日上限。成功后写回文案记录、清掉 `pendingEdit`；失败时留 `error_code` 和人话，留在原处。每个平台开 `edit` 的 PR 要附上该平台可以编辑哪些字段的证据；验收只用 stub 或录制的页面，真机编辑一次列为「待人工」。第一单：YouTube（`videos.update`、`thumbnails.set`）。
- 补充（0.3.3 实测后，`EDIT-PUBLISHED-2026-11-30.md` §8）
- [ACC-edit-11] `hifabu work push --dry-run`：同一 `work.key` 有已经入库的上次投递时，按上次的清单和回报预告已发出平台稿的改动，输出 `publishedChangedPreview`，每项有成片、平台、字段、`how`、`basis`。没有上次记录时，输出 `null` 和原因，不报错。测试：上次回报里小红书「中文竖屏」已发出，这次只改了 `copy.xiaohongshu.body`，预告里正好这一项；没改时为空数组。完整版和小程序输出一致。不改中转和快照协议。
- [ACC-edit-12] （2026-12-08 起，其中链接相关部分已失效，以 ACC-nolink-01..03 为准）dry-run 和交付回报的每个 problem 都带 `blocksConfirm`：`copy_has_link`、`copy_too_long`、账号要重新登录这几类为 `true`，`copy_fallback` 为 `false`。顶层有 `confirmBlocked` 计数，大于 0 时人话第一句写明「能交，但有 N 条到了发布机也确认不了」。有测试。
- [ACC-edit-13] （2026-12-08 起，其中链接相关部分已失效，以 ACC-nolink-01..03 为准）`copy_has_link` 的人话是「<平台>不能放链接，只有 YouTube 可以」，发布机界面、dry-run、回报里都不出现「官网」二字。有测试。
- [ACC-edit-14] （2026-12-08 起，其中链接相关部分已失效，以 ACC-nolink-01..03 为准）有内容类阻断（`copy_has_link`、`copy_too_long`）的平台稿行，只有一个「改」（阻断自带的那个，焦点放在出问题的字段）和一个「不发」，没有第二个「改」；账号类阻断的行保留通用「改」。底栏上方不重复写各条的原因，只写「有 N 条要先改才能发：<平台名>」，没有被挡住的不显示。测试：B 站正文带链接、抖音标题超长，两行各有一个「改」，底栏写「有 2 条要先改才能发：B站、抖音」。
- [ACC-edit-15] （2026-12-08 起，其中链接相关部分已失效，以 ACC-nolink-01..03 为准）退回待确认的平台稿改文案要生效（所有者 2026-12-04：B 站稿在发布机上点「改」删掉正文里的链接，保存后「B站不能放链接」的提示还在）。根因：稿子确认后排队时，制作机再交一次同一作品会给它冻结 `overrides.relayPublishedV1`（`store.mjs` 约 492–496 行）；之后账号登录过期错过时间，稿子迁回 `pending_confirm`（`missed_while_logged_out`，约 1942 行）时快照没清，而 `effectiveCopy`（`plan-rules.mjs` 约 321 行）只要有快照就只读快照，人新存的正文、标题、话题都不起作用。要求：(a) 稿子回到可确认状态（`CONFIRMABLE_STATES`）时不再按 `relayPublishedV1` 定文案，最好在 `transitionPublish` 里统一清掉，按当前文案和素材重新算；已发出、已确认在排队的稿照旧用快照；(b) `cut.edit`、`publish.edit` 改已确认在排队的稿时也查链接，不让带链接的文案进队列；(c) 测试按这个顺序：中转交付 B 站稿 → 确认 → 排队时改文案加链接 → 再交一次 → 账号过期、时钟拨过 25 小时 → 回到待确认、出现链接提示 → 用网页「改」的同一条路径存不带链接的正文 → 提示消失，页面和发布时用的都是新正文。

### 走查第一批：会发两条、撤不回、静默失败、一条挡住全部（2026-12-02）

设计见 `docs/design/FIX-BATCH1-2026-12-02.md`。实现前先按文中代码位置核实，对不上退回设计。

- [ACC-unconfirmed-01] 「结果待确认」的判断不带平台条件（前端 `resultUnconfirmed`、`overview.mjs` 同名函数）。小红书、YouTube、抖音的这类稿，在今天页、作品页、确认面板里都写「可能已经发出去了，结果没确认到」，不出现「没有发出去」，也没有不带核对的「再试一次」。测试覆盖三个平台。
- [ACC-unconfirmed-02] 这一行有三个出口：「已经发出去了」（`publish.confirm`，结果是 `published`，链接选填）、「没发出去，重发」、「不发了」（`canceled`）。`publish.drop` 接受 `notify_pending` 且 `result_unconfirmed` 的行。三个操作 CLI 上都有对应命令。页面里不再有 `window.confirm`（字面检查 `packages/web/public`）。
- [ACC-unconfirmed-03] 点「没发出去，重发」时，适配器声明了核对能力的，先核对一次：核对到，记 `published`，不调发布，提示「核对到了，已经发出去，没有重发」；核对不到，页面里再问一次，人确认后才重发。测试用 stub 适配器覆盖「核对到」「核对不到后确认重发」「没有核对能力」三种，并断言「核对到」时发布函数没有被调用。
- [ACC-unconfirmed-04] 还有这类稿时，今天页焦点卡、「其他作品」行、作品页小结写「N 条要你核对」，不写「都处理完了」「0 条等你确认」，也不出现点进去没有东西可确认的「去确认」。有测试。
- [ACC-unconfirmed-05] 已确认、没到点的行（`queued`）有「不发了」：`publish.drop` 接受 `queued`，迁到 `canceled`，页面提示「已撤回，不会发出」，到点不会发（测试：撤回后跑一轮队列，适配器没被调用）。正在发的行不给按钮，写「正在发，停不下来了」。报错文案里不再有「在排期里取消」。
- [ACC-silent-01] 改内容保存撞上版本冲突时：自动读一次最新版本，把这次改过的字段放上去，再保存一次，人不用重做。只有同一个字段两边都改了，才就地在那个字段下写「这里刚在别处改成了「…」」，给「用我的」「用它的」。任何情况下，保存失败都要在编辑区里有一句看得见的话。测试：不同字段的冲突自动合并并保存成功；同一字段的冲突出现选择；`ed.note` 这种存了不画的状态不再存在。
- [ACC-silent-02] 点「现在更新」后下载或检查失败（`lastCheckError` 晚于点击时间），版本那一行写「没更新成功：<原因>」，旁边有「再试一次」。不能出现「正在更新…」消失后什么都不说的情况。这一条排在 #648 之后做，改的是同一块。有测试。
- [ACC-silent-03] 登录轮询连续 3 次请求失败，登录框里写「连不上发布机，正在重试」，恢复后自动继续；一直连不上时，不能在超时后写成「没有检测到登录完成」。有测试。
- [ACC-silent-04] 今天页和作品页：前一个操作没完成时，其他操作按钮显示为不可点，并且能看出原因（按钮上或旁边写「等上一个操作完成」），不能点了没有任何反应。字面检查：这两个页面里没有不带任何界面反馈的 `if (busy) return`。
- [ACC-partial-01] 发前检查的结果并进每条平台稿的阻断原因（和 `copy_has_link` 同一套，带 `blocksConfirm: true`）：进页面就标在那一行上，行上只有「改」（ACC-edit-14 的做法）。按成片确认时只跳过被挡的那几条，其余照常确认，返回并提示「已确认 N 条；<平台>：<原因>，没带上」。全部被挡时才是一条都没确认，并写明每条的原因。「这次没有确认任何一条」这句话在部分被挡时不再出现。测试：三条里一条发前检查不过，另两条变 `queued`。
- [ACC-partial-02] 平台专属文案超长时，交付不被拒：稿子照常入库，这一条带阻断原因（`copy_too_long`，`blocksConfirm: true`，人话写出限制和实际字数），在发布机上改短就能确认。交付回报的 `problems` 里有这一条，插件转述为「<平台>标题超了 N 字，已经交过去，确认前在发布机上改短」。面向人的文案里不出现「入库」。
- [ACC-partial-03] 兼容：发布机声明 `features: ["copy-overlimit"]`。发布机没声明时（旧版本），插件保持现在的行为，在上传前拒绝，并写明是哪个平台、超了多少。完整版插件和小程序一致。有测试。

### 海外平台不重复发布（2026-12-26）

背景：YouTube、TikTok 在提交后断线、超时或进程崩溃时，可能自动再发一遍。接口和起算点见 `docs/adr-0007-publish-submission.md`。下面的「三条路径」指 YouTube、TikTok 网页版、TikTok 官方接口；「提交动作」指该 ADR 表里的动作。全部用本机假服务端和模拟页面测，不碰真实账号。

- [ACC-intl-submit-01] 先记后发：三条路径都在提交动作之前落一笔提交记录，共用 `publishSubmissionLedger`。写入失败，或这条稿已有记录时，提交动作次数为 0。两个进程同时领到同一条稿，也只有一个能提交。三条路径各有测试。
- [ACC-intl-submit-02] 结果不明不重发：在「提交动作之后、收到回执之前」和「收到结果之后、写库之前」两处，分别叠加断网、超时、进程崩溃、租约过期重领、重试次数用完。平台端收到的提交始终不超过 1 次；只读查询能确认的，按查到的结果记：成功、已送到草稿箱，或平台明确失败（见 ACC-intl-submit-06）；其余一律是 `result_unconfirmed`，按 ACC-unconfirmed-01..03 显示和处理，不记 `failed`。哪种结果都不自动重新提交。`runner.mjs` 清扫过期任务时不按平台名判断；B 站原有测试照样通过。
- [ACC-intl-submit-03] 提交之前失败照旧能重试：读文件、授权、查询创作者信息、YouTube 非末片上传等阶段失败，按原来的规则重试，不出现「结果待确认」。平台明确答复没有接受的（如 TikTok init 返回的参数或额度错误），清掉记录，按原来的错误码处理。各路径至少一个测试。
- [ACC-intl-submit-04] YouTube：包含最后一个字节的请求发出前落记录，只有一片的小文件同样适用。发出后只允许在原会话里查询和续传；会话返回 404、查询失败、回读超时，都不新建会话、不重新上传，转 `result_unconfirmed`。已拿到视频 id 的，id 写进提交记录，重启后只读回读一次，读到就按读到的状态记结果，读不到转 `result_unconfirmed`。上传会话地址不进库、不进日志和事件。
- [ACC-intl-submit-05] TikTok 网页版：点「发布」前先确认任务没被中止，再落记录；落完记录、真正点下去之前再确认一次，这时已中止的不点。点击之后没跳转、断线、页面提示限流或没通过，都转 `result_unconfirmed`，页面上的提示文字写进说明，不再点「发布」。页面弹出「仍然发布」时，同一次运行里最多点 1 次，点之前也要确认任务没被中止。core 判超时之后，迟到的适配器不再点击任何按钮。
- [ACC-intl-submit-06] TikTok 官方接口：init 返回后立即把 `publish_id` 写进提交记录。进程重启或租约重领后，有 `publish_id` 的只读查一次状态：已完成的记成功，草稿箱的记「已送到草稿箱」；平台明确失败的清掉记录并按失败处理；仍在处理或查不到的转 `result_unconfirmed`。没有 `publish_id` 的直接转 `result_unconfirmed`。任何情况下都不再发 init。
- [ACC-intl-submit-07] 人确认重发：结果不明的，没有经过核对和人的确认，提交记录不清；平台明确拒绝或明确失败的，按 ACC-intl-submit-03、06 清掉，不用人确认。人确认「没发出去，重发」后，三条路径都能真的再提交，并且恰好 1 次；重发之后才返回的旧查询结果不能覆盖这一次。连点两次、网页和 CLI 同时点，也只有 1 次。「不发了」之后又恢复、重新确认的稿，如果有提交记录，同样要先核对，不能因为重新确认就清掉记录。
- [ACC-intl-submit-08] 升级前的旧稿：服务启动时，在任何领取和清扫之前，找出由旧版本执行过、又没有提交记录的海外稿。(a) 停在运行中的，和执行过、正排队等自动重试的，转 `result_unconfirmed`，不自动重发；是否由旧版本执行过，按 ADR 里的执行记录判断，对不上就算执行过；不能只看重试次数，也不能只看状态迁移时间。(b) 执行过、因超时、断网、页面异常或原因不明停在 `failed` 的，保持失败，但点「重试」时要先核对、经人确认，和 ACC-unconfirmed-03 一样。(c) 从没开始发的、只是等额度的、平台明确拒绝的，不受影响。(d) 稿、旧任务和标记一次事务改完。用旧库夹具测：新版领取后还没提交、退回旧版重领并提交后崩溃、再升级（必须转待核对），以及首次升级、中途退出后重启、再次启动、旧格式的 TikTok 提交记录。
- [ACC-intl-submit-09] 回滚：更新或安装正在进行，或 `app.prev` 还在时，不领取三条海外路径的稿，其他平台照常发；要覆盖 Windows 安装器「新服务已启动、`app.prev` 还没生成」这一段。更新确认成功后自动恢复，不用人操作；更新或安装中断留下标记的，相关进程都已退出且服务启动满 10 分钟后恢复。测试：macOS / Linux 和 Windows 两种安装顺序下，更新自检不通过、自动退回旧版，整个过程海外提交 0 次；退回旧版运行后再升级，期间由旧版执行过的稿按 ACC-intl-submit-08 重新检查，不因为以前检查过而跳过。TikTok 官方接口的旧布尔记录继续同步写入。

### 走查第二、三批：页面自己更新、死路、文案和实际不符、飞书卡片、插件少问几次（2026-12-02）

设计见 `docs/design/FIX-BATCH2-2026-12-02.md`。实现前先按文中代码位置核实（基于 82e926f），对不上退回设计。

- [ACC-live-01] 今天页、作品页、作品列表订阅 `/api/stream`（和版本监听共用同一条连接，`shell.js` 提供订阅入口）。帧里的平台稿状态和页面上画的不一样，或者出现了页面上没有的平台稿，就重新读数据并重画。人正在编辑或有没保存的输入时不打断，等编辑结束再更新（用已有的 `hasUnsavedInput`）。测试：一条稿从 `auto_running` 变成 `published`，页面不刷新就显示「已发布」；编辑面板开着时不重画，关掉后更新。空状态文案「新作品入库后会出现在这里」因此成立；面向人的文案里「入库」改成「送到」。
- [ACC-live-02] TikTok 官方接口的进度没有次数上限：一直跟到这条稿有结果（走 ACC-live-01 的订阅，或者 4 分钟后改成每 10 秒查一次）。超过 10 分钟还没结果时，这一行写「还在处理，TikTok 有时要十几分钟，好了会在这里更新」。测试：模拟 5 分钟后才出结果，页面不刷新也能显示结果。
- [ACC-live-03] 今天页、数据页、系统页读不到数据时：页面写「发布机没响应，正在重连…」，每 5 秒自动重试，连上后自己恢复；连续 1 分钟连不上，再加一句「重新打开 Hifabu 应用试试」。不出现「到「系统」里看」「过一会儿再刷新」；数据页只写一句。字面检查这两句不在 `packages/web/public` 里。有测试。
- [ACC-flowfix-01] 被锁成私享的行：主按钮「去 YouTube Studio 改成公开」，打开这条视频的链接；次按钮「我已改成公开」（调已有的 `publish.ack`）。点过之后这一行写「已标为改好」，不再写「你已经知道了」。今天页和作品页的这类行上不再有「知道了」按钮。有测试。
- [ACC-flowfix-02] 改内容的底栏提示按实际改动写：改了已确认行的时间，写「<平台>改到<时间>，不用再确认」；没动时间，就不提时间。「已确认的仍按原来的时间发」只在确实没有改时间时才可以出现。先核实改已确认行的时间后是否真的不用再确认；如果要再确认，提示照实写，并退回设计。测试覆盖改时间和不改时间两种。
- [ACC-flowfix-03] （12-26 改：没人定过时间的稿先给出具体时间供人确认，不直接排上，见 ACC-user-time-02；定过时间的照旧）点「按这个时间发」时，后端按当下重新算这个平台最近能发的时间并直接排上，页面提示「已排到 <时间>」，不因为页面上的建议过期而报错。给人看的报错里不出现 ISO 时间串：`store.mjs`、`schedule.mjs` 里「不能改到过去的时间」用 `whenLabel` 的说法。测试：建议时间已过期时点击，排到新的最近时间；字面检查这两处报错里没有 `toISOString()`。
- [ACC-sysfix-01] （2026-12-26 改：网页不再有「再查一次」，这条只管命令行 `hifabu egress recheck`；网页按 ACC-egress-auto-04）「现在再查一次」的提示用这次 `egress.recheck` 的返回值判断：恢复了写「位置回到<平时的位置>了，已恢复发布」，没恢复写「还没回到平时的位置，继续暂停」；查不到时按 ACC-egress-hold-03 写「这次没查到位置，先继续暂停」。测试：暂停中，查完已恢复，提示是恢复那一句。
- [ACC-sysfix-02] 点「现在更新」之后页面一直等到有结果，不设让人回来看的超时：版本那一行写「还在更新，好了这里会自己变」；结果只有三种说法：「已更新到 <版本>」「已经是最新版本」「没更新成功：<原因>」。字面检查：`system.html` 里没有「过一会儿回来看」「过一会儿在这一行查看」。有测试。
- [ACC-sysfix-03] 更新失败那一行的标题是「更新没成功」，不写「自动更新」。这个版本后台不会再自动重试时，这一行写明「这个版本不会再自动重试」，旁边是已有的「再试一次」。有测试。
- [ACC-sysfix-04] 官方接口授权：拿到授权地址后，登录框里的主按钮是「打开 <平台> 授权页」（一个由人点击的链接）。只有 `window.open` 确实返回了窗口，才可以写「已经在新标签页打开」。平台信息读不到时自动重读（间隔拉长，最多 3 次），并就地给「再读一次」；`system.html` 里不再有「刷新页面」。有测试。「Connect TikTok / Connect YouTube」这两个按钮名这一批不动，等 TikTok 审核结果出来再统一改。
- [ACC-sysfix-05] 窗口登录的说明统一成「登好后这里会自己变；没变再点「<页面上那个按钮的名字>」」，`system.html` 的默认文案和 `vk.mjs` 的 `next` 是同一个意思。字面检查：`system.html` 里没有「登录完回到这里点一下」。
- [ACC-web-icon-01] 本地页面的浏览器标签显示 Hifabu 标志（所有者 2026-12-25）：`packages/web/public` 下每个页面的 head 都有 32 和 16 两条 `rel="icon"`，指向本机的 `/favicon-32.png`、`/favicon-16.png`，断网也能显示。两个 png 和 `/favicon.ico` 返回 200、类型正确，内容与 `site/` 里已定稿的同名文件一致；发布机安装包里带上这三个文件。有离线测试枚举全部页面，新页面漏写就失败。
- [ACC-card-01] 确认、翻页这类按钮过期后再点：按库里现在的状态原地重画这张卡，并提示「卡片已刷新，再点一次」，不执行过期的那次点击，也不把卡换成报错。没法重画的卡（对象已经不存在等），写「这张卡片太旧了，到发布机的「今天」页处理」。测试：过期的确认按钮点下去，卡片变成当前状态的确认卡，库里没有发生确认。
- [ACC-card-02] 所有卡片文案里不出现「控制台」和任何命令（`vk …`、`hifabu …`）。发布机没心跳的卡片写「发布机那台电脑可能关机或睡眠了。开机后 Hifabu 会自己恢复，排好的不会丢。」字面检查 `cards.mjs`、`notify.mjs` 里给人看的字符串。
- [ACC-card-03] 新作品到了，发出的第一张卡就是第 1 支成片的确认卡，标题写明「新到 <作品名>，N 条等你确认」，不再有「开始确认」这一步。有测试。
- [ACC-card-04] （12-26 改：没人定过时间的稿点「按时间发」先选时间，见 ACC-user-time-02；定过时间的仍是点一次）确认卡上并排两个按钮：「按时间发」「现在发」，各点一次完成确认。「改标题或时间」里原来的切换可以保留。发布前人确认不变：两个按钮都是人点的确认。有测试。
- [ACC-card-05] （2026-12-08 起，其中链接相关部分已失效，以 ACC-nolink-01..03 为准）改稿表单加正文；文案带链接的稿，这一行有「删掉链接」，点了去掉链接并重画卡片。卡片上说「要先处理」的每一种原因，要么卡片上就能处理，要么如实写在哪里处理（见 ACC-card-11、ACC-card-12）；不放手机上打不开的链接（2026-12-02 更正，见 `docs/design/FIX-CARD-REMOTE-2026-12-02.md`）。有测试。
- [ACC-card-06] 登录失效卡写「回到发布机那台电脑上，在 Hifabu 的「系统」页重新登录<平台>」，不写「会在这台电脑上打开登录页」。卡片上去掉「重新授权」按钮：`account.reauth`（`handlers.mjs:1373-1388`）各分支都返回 `started: false`，发布机并不会弹登录页，这个按钮点了什么都不会发生，返回的 `next` 里还带着命令。这一批不做远程拉起登录窗口：登录要人在那台电脑前完成，远程拉起只会留下一个没人看的窗口。（更正：原稿写「发布机那台电脑上会弹出登录页」，和代码不符。）测试：登录失效卡上没有调 `account.reauth` 的按钮。
- [ACC-card-07] 「这支先不发」的结果卡上有「撤销」（`publish.unskip`），点了回到确认卡。有测试。
- [ACC-card-08] 卡片上的平台一律用中文名（`platformLabel`），账号一律用账号名（`display_name`），不出现平台英文代码和 `handle`。测试覆盖事件卡和登录失效卡。
- [ACC-card-09] 「立即重抓」完成后在原卡片上更新数字，不写「稍后刷新」。TikTok 官方接口那句提示带「手机打开」链接。有测试。
- [ACC-card-10] 「手机打开」按钮只在链接从手机上打得开时才出现：配了 `HIFABU_PUBLIC_URL` 或 `server.public_url`，或者发布机在听局域网（`server.host` 不是 `127.0.0.1`）。其余情况不出这个按钮，卡片上任何地方都不出现 `127.0.0.1` 或 `localhost` 的链接。「发布失败」卡上的「可以在手机上重试，或到电脑上看现场。」改成「可以直接点重试。」（重试按钮本来就在卡片上）。测试：默认配置下，发布失败卡和需要处理卡没有带链接的按钮；配了公网地址后有。
- [ACC-card-11] 确认卡上有能补的缺稿时（`missing` 里 `canApply` 为真），卡片上有一个按钮「补上缺的 N 条」，点了调 `plan.apply`（只带这几个账号），成功后重画确认卡，新补的行和别的行一样等确认。补出来的是待确认的稿，不会自己发，发布前人确认不变。`plan.apply` 在 `commands.mjs` 里改成卡片可调（现在是 `remote: false`、`localOnly: true`、`card: null`），按三端一致律从同一处定义派生，不另写一套。一条都没补上时，卡片上写出原因，不能点了没变化。测试：有一条能补的缺稿，点按钮后卡片多一行待确认；补不上时卡片上有原因。
- [ACC-card-12] 卡片上处理不了的原因，如实写在哪里处理，不带链接：
  - 缺稿但补不了的（`canApply` 为假）：只写原因，去掉「（到电脑上点「补上」）」。
  - TikTok 没选隐私级别：「TikTok 要先选谁能看到，这一项在发布机的作品页上选」。
  - 登录过期、还没登录：沿用 ACC-card-06 的说法。
  
  字面检查：`cards.mjs` 里不再有「到电脑上点「补上」」。测试覆盖这三种。
- [ACC-plugin-flow-01] 第一次交付只问人一次：「这样找素材、交到「<账号组>」，对吗？」。暂存、算哈希、写清单、记住约定和账号组，都由 `hifabu` 小程序完成，不再各自触发权限弹窗。开不开自动更新不在交付过程中问；首次交付成功后可以按 ACC-plugin-update-01 单独问一次，不算交付确认（2026-12-26 改）。测试或演练记录：全新项目第一次交付，交付确认只回答一次，自动更新的询问只在成功后出现。
- [ACC-plugin-flow-02] 项目里已经记住账号组时，读不到发布机的账号组也照常登记、排队，回复「发布机连上后会自动收下」，不让人过后再说一遍。只有项目没记住过账号组、又读不到时，才问人交到哪个组。有测试。
- [ACC-plugin-flow-03] 后台上传：空间满、传片暂时关闭，继续排队并拉长间隔重试，给人的话是「Hifabu 传片空间暂时满了，已排队，空出来会自动接着传」；令牌失效，先自动换一次令牌再试，还不行才请人重新登录 Hifabu；账号组不存在，发布机只有一个组时交到那个组并说明，否则问人交到哪个组，选完直接续传。这几种都不要求「重新交付」。只有素材文件被改动或删掉时，才请人处理。面向人的文案里不出现「中转」「令牌」「机器角色」。测试覆盖四种。
- [ACC-plugin-flow-04] 多版、多封面的交付断网时和普通交付一样排队，网通了再做功能检查。有测试。
- [ACC-plugin-flow-05] 封面的比例键和实际宽高对不上时，按实际宽高挂到对应的比例上；没有对应比例的，当通用封面用。不暂停交付，回复里说一句「<文件名> 实际是 3:4，按 3:4 用了」。有测试。
- [ACC-plugin-flow-06] 没有发布文案时，Claude 拟好直接交，回复里附全文，并说明「这是我拟的，在发布机确认时可以改」。平台沿用通用文案时，只说一句「<平台>沿用了通用正文」，不要求确认。技能说明里对应的「先确认再交」删掉。
- [ACC-plugin-flow-07] 插件有新版本：自动更新确实会生效时不提；没开、被环境变量或组织策略关掉、或无法确认是否生效时，只问一句「Hifabu 插件有新版本，要我现在更新吗」，人同意后由 Claude 按 ACC-plugin-update-04 执行并报告实际版本。任何情况下不让人复制终端命令；`/reload-plugins` 由人在会话里输入，或重开会话。官网插件页同一个说法。
- [ACC-plugin-flow-08] 断网排队的话改成和实际一致：「已经排队。这台电脑开着就会接着传；重启后，下次用 Hifabu 时接着传。」不新增开机启动的服务。
- [ACC-plugin-flow-09] 「找不到上次交付记录」这一句，只在这一期确实有已发出的稿、又找不到记录时才说；每期第一次交付不说。`maker-handlers.mjs:124` 那句内部说明删掉，只留「以正式回报为准」。有测试。

### 内部词不给人看：入库、中转、状态码、HTTP 报错（2026-12-02）

设计见 `docs/design/FIX-WORDS-2026-12-02.md`（词表在第 1 节）。实现前先按文中代码位置核实（基于 db9949b），对不上退回设计。

- [ACC-words-01] 给人看的文案里不出现「入库」，按第 1 节的词表改。字面检查：`packages/web/public` 里除注释外没有「入库」；`plan.mjs` 的 `rhythmLabel`，以及 `handlers.mjs`、`maker-handlers.mjs`、`packages/relay/src` 里传给 `fail(...)`、`message`、`reason` 的字符串里没有「入库」。`log(...)` 和注释不在范围内。测试断言发布方案页的节奏文案是「送到后第 N 天起排」。
- [ACC-words-02] 制作机这一侧给人看的回报里不出现「中转」，写成 Hifabu（「已交到 Hifabu，等发布机来取」「Hifabu 连不上，已经排队」）。不让人做人做不了的事：「先清理中转」「先清理云端磁盘」「请更新中转」「重新从制作机 push 一次」删掉，换成系统会做什么（「空出来会自动接着传」）或者人真能做的一步。和 ACC-plugin-flow-03、08 的文案一致，改同一处时以那两条为准。完整版插件和小程序一致。字面检查上面列出的位置。
- [ACC-words-03] 给人看的报错里不出现状态码。两种情况分开处理：这条稿已经是人想要的状态（已经确认过、已经先不发、已经恢复），命令按成功返回并说明「这条已经确认过了」，页面刷新；真的做不了（正在发、已经发出去），用人话写「<平台>这条已经开始发了，改不了」「<平台>这条已经发出去了」。测试：对同一条稿连续确认两次，第二次不报错；对正在发的稿点「先不发」，报错里没有 `auto_running`。字面检查：这几处 `fail`、`coded` 的字符串里没有 `${row.state}`、`${r.state}`。
- [ACC-words-04] `api.js` 的请求出错时，网络断了或者返回 502、503、504，统一成一句「连不上发布机，可能正在重启」，页面按 ACC-live-03 自动重连。任何提示里不出现 `HTTP <数字>` 和 `Failed to fetch`。有测试。

### 版面重排：作品页、作品列表和周月视图、今天、数据、系统各分段、侧栏；登录过期时允许确认（2026-12-02）

设计见 `docs/design/REDESIGN-2026-12-02.md`（第一批）和 `docs/design/REDESIGN2-2026-12-02.md`（第二批：今天、数据、发布方案、通知），参照物是可点预览 `docs/design/preview/redesign-2026-12-02.html`（文案和结构以预览为准）。ACC-layout-* 只改版面和文案，不改行为，现有行为测试照旧通过；ACC-relogin-* 是所有者 12-02 定的行为改动（登录过期时允许确认，等重新登录后再发）。竞品研究留档在 `docs/research/postiz/`。

- [ACC-layout-01] 平台标志：`packages/web/public/logos/` 里有 B 站、抖音、TikTok、小红书、YouTube、视频号的标志文件和 `index.json`，README 改成「用通用的平台标志图形」并写明来源和许可（Simple Icons，CC0），删掉「只放正式文件」的规则。今天、作品、作品页、系统页上表示平台的地方都用标志（带平台名的无障碍标签），不再用单个汉字或字母。字面检查原来生成汉字方块的代码已删除。
- [ACC-layout-02] 只显示当前账号组：今天、作品、系统 · 账号这几页不出现别的账号组的账号、作品和待办，也没有「账号组「X」里还有 N 件事」。切换、新建、改名账号组都在侧栏的切换菜单里完成，侧栏入口点了直接能输入名字（走查 A20）。测试：两个组各有内容时，每页只有当前组的。
- [ACC-layout-03] 作品页按第 2 节：标题只出现一次；一行一个平台，顺序是要核对的、等确认的、已发布的；平台行上不出现「横屏」「竖屏」，除非同一个平台有两条（测试覆盖两种）；「成片和封面」区列出这一期的全部成片，每一支都能在页面里播放，并能看到它给每个平台用的每一张封面（测试：4 支成片、多张封面的作品，4 支都能点开播放，每张封面都看得到，包括还没生成平台稿的成片）；每个平台行有它用的封面小图；确认条在标题下面，1360 和 390 宽度下首屏都能看到主按钮。现有的确认、改、先不发、撤回、结果待确认三个出口、TikTok 官方接口设置块的测试照旧通过。
- [ACC-layout-04] 作品列表按第 3 节：一行一个作品，有缩略图、标题、平台标志、一句还差什么；都发完的不带颜色、不写这一句。「有 0 条出了问题」这类计数不再出现；计数和作品页用同一套说法（走查 B19、B20）；已用另一支发出的平台算已发布（走查 B21）。
- [ACC-layout-05] 周视图是时间表：七列是周一到周日，行是钟点，默认 8 到 22 点，按内容扩；每张卡放在它要发的那一天、那个钟点；等人处理的是黄底；今天那一列和现在的时间有标记，过去的钟点变淡；能换周，有「今天」回到本周。390 宽度下按天列出，没有横向滚动。测试：周三 20:00 的一条出现在周三列、20 点那一行。
- [ACC-layout-06] 月视图在宽度大于 640px 时保留七列月历，640px 及以下按天列出。卡片按 ACC-cal-edit-01、02 确定的时间和范围放置，能换月，今天有标记。卡片以作品名为主，时间其次，平台标志最后；任何宽度都显示作品名和时间。测试同上，按日期断言。（12-26 改：原来只写标题和平台标志，窄屏隐藏标题。）
- [ACC-layout-07] 系统 · 账号按第 4 节：没有账号组表格；正常的账号行上没有状态标签和颜色；要重新登录的有红字和「重新登录」；「⋯」里有改名、换号、移除，移除在网页上可用并要确认一次。有测试。
- [ACC-layout-08] 系统 · 这台发布机按第 5 节：平时只有三行和收起的「详情」；页面上（包括展开「详情」后）不出现线路类型、位置库、拉取间隔、提交号、组件清单；有新版本、更新排队、位置变了、更新没成功这四种情况各有一条提示和对应按钮（位置变了的提示只有「是我换了地方」一个按钮；国内、海外同时暂停时各一条、各一个按钮，只处理对应账号，见 ACC-egress-auto-04），现有的更新和出口位置测试照旧通过。测试覆盖平时和四种情况。
- [ACC-layout-09] 侧栏按第 6 节：城市和 IP 照旧常驻在底部；「N 个账号要重新登录」「位置变了，暂停发布」「有新版本」三种情况各出现一行，并能点到系统页对应位置（走查 A21）。有测试。
- [ACC-layout-10] 第 1 节的跨页面规则写进 DESIGN.md。`npm run design:check` 通过；这几页在 1360 和 390 宽度下没有横向溢出，触控目标不小于 32px。PR 里附每页两种宽度的截图，和预览并排。
- [ACC-relogin-01] 账号状态是 `expired` 的平台稿可以确认，确认后是 `queued`；`banned` 的照旧不能。按成片确认时，登录过期的那几条和其余的一起确认，不被跳过。确认面板、今天页、飞书确认卡上，这一行写「已确认，等你重新登录<平台>后发」并带「重新登录」入口（飞书卡片上是文字说明，见 ACC-card-06）。有测试。
- [ACC-relogin-02] 账号登录过期期间，队列不领这个账号的 `queued` 稿，稿子保持 `queued`，不变成 `failed`、`blocked`、`expired`，不计重试，不发失败通知。测试：跑两轮队列，适配器没有被调用，状态不变。先核实现在队列遇到登录过期的账号是怎么处理的；如果已经会把稿子变成别的状态，按这一条改，并把改动列在 PR 里。
- [ACC-relogin-03] 重新登录成功后：没到点的照原定时间发；过点不超过 24 小时的，按发布方案的最小间隔依次补发；过点超过 24 小时的回到 `pending_confirm`，带上「原定 <时间> 发，因为没登录错过了」的说明，不自动发。三种情况各有测试。
- [ACC-relogin-04] 今天页待办把这类稿单独数成「N 条已确认，等你重新登录<平台>」，不和「等你确认」「要你核对」混在一起。插件交付回报里 `account_needs_login` 的 `blocksConfirm` 改成 `false`，人话是「<平台>要在发布机重新登录；可以先确认，登录后再发」。完整版插件和小程序一致。有测试。
- [ACC-layout-11] （12-26 改：没人定过时间的作品不显示时间，主按钮点了先选时间，见 ACC-user-time-01、ACC-user-time-02）今天页按第 1 节：一个要处理的作品一块，有缩略图、标题、等确认的平台标志和时间；整页只有一个深色主按钮「确认，按时间发」；出问题和要核对的平台各占一行并带对应按钮；页面上没有别的账号组的内容，没有封面说明、AI 标注说明、「现在发 / 按时间发」的定义这几段文字，也没有内嵌的成片播放器和改内容面板。现有的确认、现在发、重试、结果待确认三个出口的测试照旧通过。测试覆盖：有要确认的、有一条没发出去、都处理完了三种。
- [ACC-layout-12] 今天页的「接下来要发」只列已确认还没发的，按时间排；「最近发的」只列 2 倍以上或一半以下的，最多 3 行；这两段没有内容时整段不出现。都处理完时显示「今天没有要你处理的。新作品送到后会出现在这里。」有测试。
- [ACC-layout-13] 数据页按第 2 节：顶部是最好和最差两张卡；各平台一行，历史不够的写「还不够比，要发满 5 条」；「每一条」默认只列能比的，其余折成一行并能展开；口径说明只在「和平时比」的提示里出现一次。平台用标志。筛选和排序照旧可用。有测试。
- [ACC-layout-14] 系统 · 发布方案按第 3 节：一行一种成片，没有表头；平台规则默认收起、可展开，内容和现在一致；「入库」写成「送到」（和 ACC-words-01 一致）。现有的改方案、加一行的测试照旧通过。
- [ACC-layout-15] 系统 · 通知按第 4 节：接好了不显示状态标签；三类通知各一个开关，调的仍是 `channel.settings`；没接好和发不出去各是一条提示加一个主按钮；断开、重新接在「⋯」里，断开前仍要确认一次。飞书接入流程的现有测试照旧通过。
- [ACC-layout-16] 这四页在 1360 和 390 宽度下没有横向溢出，触控目标不小于 32px，`npm run design:check` 通过。PR 里附每页两种宽度的截图，和预览并排。

### 发布机版本旧时不拒交（2026-12-02）

设计见 `docs/design/FIX-OUTDATED-PUBLISHER-2026-12-02.md`。照常交、放在 Hifabu 等发布机更新；不降级。

- [ACC-outdated-01] 交付用了成片级语言/平台或多封面、而发布机没声明对应能力（`features` 里没有，或 `accepts` 里没有这个清单版本）时，插件不拒绝：照常上传、登记，交付成功返回。回报的 `warnings` 里有一条 `publisher_outdated`，转述为「已经交到 Hifabu。发布机上的 Hifabu 版本旧，暂时收不了这一期：在那台电脑的「系统」页点「现在更新」，更新后会自动收下，不用重新交。」不再出现「请先在发布机更新」「暂停此次交付」「下载地址 hifabu.com」。预演（dry-run）同样只给这条提醒，不报错。能做的检查照做：拿得到账号组快照时，成片指定的平台仍然对着组里的账号校验。完整版插件和小程序一致。测试：发布机只声明旧能力，多封面交付成功返回并带这条提醒；预演不报错。
- [ACC-outdated-02] 不降级、不改写交付内容。中转继续只把这类交付发给声明了对应能力的发布机（`server.mjs:527-529` 的行为不变，有测试钉着）；发布机声明能力后的下一次拉取就能拿到。测试：先以旧能力拉取，拿不到这一期；再以新能力拉取，拿到，内容和交上去的一样。
- [ACC-outdated-03] 制作机之后问「到了吗」时，这一期的状态要和普通排队分得开：中转在交付状态里带上「在等发布机更新」（按发布机最近一次声明的能力现算，不存库），插件转述为「还在 Hifabu 上，等发布机更新后收下」，不写成「发布机还没来取」。发布机更新并收下后，状态照常变成已送到。有测试。
- [ACC-outdated-04] 发布机这一头也要能知道有东西在等它：中转在拉取的回应里带一个数，表示有几期因为能力不够没发给它。这个数大于 0 时，发布机「系统」页的版本那一行写「有 N 期新内容要更新后才能收」，旁边是已有的「现在更新」；通知发一次（同一批不重复发）。更新后这个数归零，提示消失。已经在外面的旧版发布机读不到这个数，对它们靠制作机那一句提醒；这一条是为以后再加能力时准备的。有测试。
- [ACC-outdated-05] `skills/handoff/references/errors.md` 里 `publisher_outdated` 一行改成和 ACC-outdated-01 一致的处理（已交上去，提醒更新，不重交）。字面检查：插件和小程序面向人的文案里没有「暂停此次」。

### 走查第四批：系统页、数据页、插件、官网的小条目（2026-12-02）

设计见 `docs/design/FIX-BATCH4-2026-12-02.md`。实现前先按文中代码位置核实（基于 084617d），对不上退回设计；版面以重排口径为准。

- [ACC-sysfix-06] 超过 24 小时没检查的账号不要人处理：打开系统 · 账号时，对这类账号在后台各调一次 `account.check`，结果回来更新这一行；查出掉线才显示「要重新登录」。检查没连上时，这一行不标红，不算「要处理」，同一个账号一小时内不重复自动检查。这类账号不计入侧栏和分段的「N 个要处理」。`checkHint` 那句「在系统页重新检查一次」删掉。刚接入、还没有登录成功过的账号显示「还没登录」和「登录」，不显示「待确认」（先核实接入后取消登录时库里的状态，`store.mjs:217` 附近）。测试：一个 25 小时没检查、登录正常的账号，打开页面后不出现任何要人点的东西；检查出掉线后出现「重新登录」。
- [ACC-sysfix-07] 飞书卡片发不出去时，主按钮是「再发一张试试」（发测试卡片）：发成功就清掉这条失败提示；「重新接」作为旁边的次要入口保留。不再因为一次失败就把测试按钮藏起来。有测试。
- [ACC-sysfix-08] 成片没收下、原因是这台机器上能改好的（没有同名账号组、组里没有账号、发布方案缺一行），这一期留在本机等着，不是终态：
  - 这一行写清原因，带对应的按钮：缺组时「建「X」组」，组里没账号时「去接入账号」，方案缺行时「到发布方案加上」。
  - 原因消除后，下一轮自动再收一次，不重新下载；行上也有「再收一次」。新增命令（命令行、网页同一个定义）。
  - 文案里不再有「再让制作机重新送一次」「重新 push」「再从制作机重新交付」。制作机问到时，状态写「发布机上还差一步：<原因>，在发布机处理好后会自动收下」。
  - 文件坏了、清单不合法这类改不好的，照旧是失败，并如实写要重新交。
  
  测试：没有同名组时收不下；建组并接入账号后，不经制作机，下一轮收下，平台稿是待确认。
- [ACC-sysfix-09] 二维码已经在手机上确认、发布机还在保存登录时，登录框写「已确认，正在保存登录…」，不再显示二维码和「用 App 扫这个码」。有测试。
- [ACC-sysfix-10] **（12-24 改：「申请开通」按钮和那一行说明作废，被 ACC-direct-09 取代；登录资料读不到的部分仍有效）** 传片没开通时，旁边有按钮「申请开通」，点了打开 hifabu.com 的「我的 Hifabu」，这一行写「在打开的页面点「申请开通」，通常一个工作日，开通后这里会自己变」，不显示「已申请」状态。（更正 12-03：原稿写在本机调 `relay.grant.request`。实现时核实到它是云端的浏览器会话命令，发布机页面只有机器凭据，调不了；为一个按钮新增机器认证的云端入口不划算。）登录资料读不到时，只有一个按钮「重新登录 Hifabu」，退出和登录一起做；`cloud.mjs:63` 的话改成「这台电脑上的 Hifabu 登录资料读不到了，重新登录一次就好」。有测试。
- [ACC-sysfix-11] 最近一次检查更新没连上（`lastCheckError` 比上次成功的检查新）时，版本那里不写「已是最新」，写「上次检查更新没连上（<时间>），会自动再试」。按重排后的版面，这句放在「详情」里，不占平时的三行。有测试。
- [ACC-sysfix-12] 组件：
  - 飞书组件缺失时只留「恢复飞书」按钮，删掉让人去别处重新安装的那句。
  - 组件清单读失败时自动重读（间隔拉长，最多 3 次），并就地给「再读一次」；不出现「刷新页面」。
  - 这台发布机上没有某个平台的组件时，登录框里写「这台发布机还没装<平台>的登录组件」，B 站（biliup）带按钮「现在装上」（`component.install`），装好后接着登录；其他平台的组件不能这样装，如实写原因和下一步，不放点了没用的按钮。（更正 12-03：原稿对所有平台都给「现在装上」。）不再有「账号已登记但没法登录」这种没有下一步的话。
  
  有测试。
- [ACC-datafix-01] 发布满 24 小时但没采到数据的，单独数出来写一行：「N 条发了但没采到数据」，有已知原因的带上原因和下一步（例如「B 站要重新登录」加「去登录」）；这一行可以展开看是哪几条。只有真的没有发布满 24 小时的内容时，才写那句空状态。和 ACC-layout-13 的版面一起放，位置在「每一条」下面折起来的那一行旁边。测试：3 条已发满 24 小时、都没采到数据时，页面不出现「还没有发布满 24 小时的内容」。
- [ACC-plugin-flow-10] **（12-24 作废，被 ACC-direct-09 取代；仍然照常登记、排队，不出现「重新交付」「再说一声」）** 传片没开通时：这一期照常登记、排队，回复「传片还没开通：到 hifabu.com 的「我的 Hifabu」点「申请开通」，通常一个工作日。开通后会自动接着传，不用再说」。`maker-handlers.mjs:457`、`setup.md:8`、官网插件页三处都不再出现「重新交付」「再说一声」。完整版插件和小程序一致。
- [ACC-plugin-flow-11] 新会话里问「Hifabu 到了吗」「发布机收到了吗」「上次交的到了吗」这类带明确指向的话，技能触发，列出本机最近 7 天交付的状态（不需要投递号）。单独一句「到了吗」、前面没有交付过，仍然不触发。技能说明的触发描述和官网插件页同一个说法。先核实不带投递号的状态查询现在返回什么；已经是最近几期的列表，就只改触发描述。
- [ACC-sitefix-01] **（12-24 改：「申请开通传片」那一条作废，被 ACC-direct-09 取代；nodejs.org 那句仍有效）** 官网插件页「开始之前」加一条：要在「我的 Hifabu」申请开通传片，人工开通，通常一个工作日（C12）。「只连 hifabu.com」那句改成「只连 hifabu.com；电脑上没有 Node.js 时，经你同意从 nodejs.org 下载一次」（C28，和 `plugin.json` 的 `network.hosts` 对得上）。中英文都改。
- [ACC-sitefix-02] 下载页：当前版本被撤回时，页面直接给出上一个没撤回的版本的安装方式，不只是一个历史版本的链接（`render.mjs:240`）。卸载说明里的「发布机控制台」改成「发布机的「系统」页」。有测试（撤回时渲染出上一个可用版本）。
- [ACC-sitefix-03] 在发布机上卸载 Hifabu 时，顺手注销这台设备（已有 `cloud.logout`）：连得上就注销；连不上，卸载照常完成，并在最后一屏写「这台电脑还留在「我的 Hifabu」里，有空去移除」。下载页那句「卸载后别忘了去移除」改成和实际一致。有测试。
- [ACC-readme-01] `plugins/hifabu/README.md`：源码标签随发版自动换成当前版本（现在写 0.3.0，插件已是 0.3.8），发版检查里加一条两处版本一致的断言（C26）。前半段给使用者的话不出现「v1 清单」「传片地址」「交付清单」「HIFABU_DEVICE_TOKEN」「cloud status」，改成人话（「需要一台装了 Hifabu 的发布机」）；环境变量、凭据位置、校验方法挪到文末「给开发者」一节，内容不删（C27）。

### AI 生成标注与 B 站提醒（2026-12-04）

- [ACC-aigc-01] 作品有一个字段 `ai_generated`（是 / 否），默认是： 交付清单可以带 `work.ai_generated`，没带按是。插件的项目约定里可以记「这个项目的成片不是 AI 生成的」，记了就带上否。不新增问题，ACC-plugin-flow-01 的「只问一次」不变。 作品页标题下的小字里有一句「AI 生成，发布时各平台会标注」或「不是 AI 生成」，点了可以改。命令行有对应命令。 改动只影响还没发出的平台稿。 库里已有的作品按是。 测试：清单不带字段时是，带 false 时否；作品页能改。 设计：`docs/design/FIX-AIGC-FOLLOWUP-2026-12-04.md`（design/next 1ce972d）。
- [ACC-aigc-02] 所有平台都从这一个字段决定标不标，不再各自判断： YouTube：`containsSyntheticMedia` 等于这个字段。 TikTok 官方接口：`is_aigc` 等于这个字段。 TikTok 网页版：只在是的时候打开 AI 开关，否的时候确认它是关着的。 B 站：见 ACC-aigc-03。 抖音、小红书、视频号：在 PR 里列出它们现在怎么处理 AI 声明（有没有开关、适配器有没有动它）。这一单不改它们的行为，列出来另议。 确认面板和确认卡上那句「AI 生成的内容，每个平台都会按要求标注」只在是的时候出现，否的时候不出现。测试：同一个作品在是和否两种情况下，YouTube 和 TikTok 官方接口的请求体里，这两个标记分别为真和假（或不带）。 设计：`docs/design/FIX-AIGC-FOLLOWUP-2026-12-04.md`（design/next 1ce972d）。
- [ACC-aigc-03] B 站： `upload_captions` 不再产生。已经挂着的这类提醒，升级后自动关闭，不发卡片。 先核实投稿接口（biliup 或 B 站投稿接口本身）能不能在投稿时带上 AI 生成声明，结论写进 PR。 **能**：作品是 AI 生成时投稿就带上，投完回读确认带上了，不再产生 `declare_ai_generated`。 **不能**：只在作品是 AI 生成时产生 `declare_ai_generated`，否的时候不产生。 测试：AI 生成和不是 AI 生成各发一条，前者按上面两种结论之一处理，后者没有任何提醒；任何情况下都没有字幕提醒。 设计：`docs/design/FIX-AIGC-FOLLOWUP-2026-12-04.md`（design/next 1ce972d）。
- [ACC-aigc-04] 「还差一步」卡片按提醒的种类写具体的话，不再用「平台还要求补一件事」「平台侧还有一处要补」： B 站 AI 声明：标题「B 站：给这条勾上 AI 生成声明」。正文「<标题>已经发出。这条是 AI 生成的内容，要标注出来；B 站的这个开关 Hifabu 没法替你勾，要在创作中心的稿件编辑里勾上「AI 生成内容」。」按钮「打开这条的编辑页」（链到这条稿件在 B 站创作中心的编辑页；拿不到编辑页地址就链到稿件管理）和「已经勾好了」。 加入合集：同一个格式，按钮「打开创作中心」和「已经加好了」。 「已经勾好了」「已经加好了」关闭这条提醒，用已有的 `publish.ack`（和 ACC-flowfix-01 同一个），先核实它能关这类提醒。作品页上这条提醒的行同样有这个按钮。 同一条稿的同一种提醒只发一次卡片。 有测试。 ## 4. 明确不做 设计：`docs/design/FIX-AIGC-FOLLOWUP-2026-12-04.md`（design/next 1ce972d）。

### 共享文件夹交付（2026-12-05，已作废）

设计：`docs/design/FOLDER-INBOX-2026-12-05.md`（第 1 节文件夹约定、第 2 节界面、第 4 节明确不做）。

- [ACC-inbox-01] **（12-05 作废，被 ACC-direct 取代，不再做）** 文件夹约定按第 1 节实现成一个两边共用的模块（读写 `hifabu-inbox.json`、写 blob 带 `.part` 改名、写一期带 `.partial` 改名、读写回执、清理），放在 `packages/relay/src` 旁边，和 Hifabu 传片共用清单校验（`delivery-v1.mjs`）。测试用临时目录覆盖：写到一半中断，发布机看不到这一期；哈希不对拒收并写失败回执；同一个 blob 两期共用只写一次；清理只删不再被引用且过了 24 小时的 blob。
- [ACC-inbox-02] **（12-05 作废，被 ACC-direct 取代，不再做）** 发布机：(a) 共享文件夹默认开，默认路径在发布机数据目录下，可以换。(b) 在线时每分钟刷新 `hifabu-inbox.json`，每轮扫描收件夹，收下走和传片同一个收下函数。(c) 收下和失败都写回执。收不下的原因和传片一样留在本机等修好（ACC-sysfix-08 的做法同样适用）。(d) 系统页按 2.1 显示，命令行有对应命令（`hifabu inbox show`、`hifabu inbox set <路径>`、`hifabu inbox off`）。(e) 测试：放进一期，下一轮收下，平台稿是待确认，回执是 ingested，`deliveries/<id>/` 被删掉。
- [ACC-inbox-03] **（12-05 作废，被 ACC-direct 取代，不再做）** 制作机：(a) `hifabu inbox add/list/remove` 按 2.2 工作。(b) 交付按 2.2 的顺序选路，回复里说清楚走的哪条路。(c) 「到了吗」读回执。(d) 面向人的文案里不出现 SMB、挂载、blob、manifest、receipt。(e) 完整版插件和小程序一致。(f) 测试：有可用收件夹时不调 Hifabu 传片；收件夹路径读不到时退回传片并说明；两条都没有时排队。
- [ACC-inbox-04] **（12-05 作废，被 ACC-direct 取代，不再做）** 登录和同一台电脑（12-05 改）：两边都要登录同一个 Hifabu 账号，走哪条路第一次交付的流程都一样（2.3）。`hifabu-inbox.json` 带 `accountId`，账号不一致或发布机没登录时不写，并按 2.3 说明原因。走共享文件夹不要求开通传片。同一台电脑上，插件找到本机发布机的指针文件、账号一致时，不用加路径就走本机收件夹（2.4）。测试：没登录时先要求登录；账号不一致的收件夹被拒；同一台电脑、已登录、没开通传片时交付成功并被收下。
- [ACC-inbox-05] **（12-05 作废，被 ACC-direct 取代，不再做）** 兼容：(a) Hifabu 传片的行为一点不变，现有测试照旧通过。(b) 发布机在 `features` 里声明 `folder-inbox`。(c) 旧版发布机没有收件夹，制作机照旧走传片。(d) 一期只走一条路，不会两条都交、收下两份。测试：两条路都可用时只写文件夹，传片上没有这一期。

### 直接交给发布机（2026-12-05）

设计：`docs/design/DIRECT-DELIVERY-2026-12-05.md`（design/next 225d2b0）。取代上面的共享文件夹。顺序：01、02 并行 → 03 → 04 → 05。

- [ACC-direct-01] 传片服务的收件模式（§2.2、§2.5）：只认 `Hifabu-Inbox` 签名；`ping` 带 `nonce` 时回 `deviceId`、`kid`、`proof`、`now`；不认机器令牌和固定推送令牌；不看 `relayEnabled`；没有 `control` 路由；超时、并发、507、落盘按 §2.5。测试：(a) 签名对的能传 blob 和清单；钥匙不对、缺签名、时间差超过 2 分钟都 401，时间差的返回 `clock_skew` 和发布机时间；(b) 换钥匙后 24 小时内旧钥匙仍能交，之后返回 `key_changed`；(c) `ping` 带 24 小时内的旧 `kid` 时，`proof` 用旧钥匙算且能被制作机核对通过；带不认识或过期的 `kid` 返回 401 `key_changed`；不带 `kid` 时用当前钥匙；(d) `inboxKey` 解码后不是 32 字节时当作无效；`sig`、`proof` 是小写十六进制；(e) 同一请求在 2 分钟内重放不多出一期；用机器令牌请求被拒；(f) 慢速上传总时长超过 300 秒仍能传完；60 秒无数据被断开后能续传；(g) 第 3 个同时上传返回 503 带 `Retry-After`；磁盘余量不足返回 507；(h) 模拟「改名后内容是坏的」：拉取发现哈希不对后坏文件被删，再传能成功；(i) 现有中转的测试照旧通过。
- [ACC-direct-02] 账号服务（§2.3）：收件信息随 `device.refresh` 带 `inboxHash`，哈希没变不写库，变了回 `inboxRegistrationRequired: true`；新增 `device.inbox.register`、`device.inbox.list` 两条 `CLOUD_COMMANDS`；服务端重算哈希核对；nginx 只放行 `/api/devices/inbox`。测试：只能登记自己设备的；制作机只看到同一个账号、没退出的发布机和它们的账号组快照；退出这台后列表里没有它、收件信息被清掉；`device.list` 行为不变；连续 refresh 且内容不变时没有写入。
- [ACC-direct-03] 发布机（§1、§2.1、§2.4–§2.7）：单独的收件服务，只监听 `127.0.0.1` 和按 §2.1 认定的 Tailscale 地址；端口记住复用；网卡检测（每 60 秒，即每隔一拍）和登记重试并进现有 30 秒心跳，不新增定时器；指针文件只在变化时写；收到清单后立即拉取；拉取支持多个来源；收文件期间防睡眠；退出时等正在传的请求；收下 24 小时后的清理由现有心跳调用传片服务的清理函数；系统页状态句和 `hifabu inbox status`。测试：(a) 没有 Tailscale 网卡时只监听 `127.0.0.1`，不报错；只有 100.x、没有 fd7a 的网卡不算；(b) 模拟网卡出现 Tailscale 地址，下一轮心跳补开监听并触发登记；地址不变时不登记、不写盘；(c) 交付后 5 秒内被收下，平台稿是待确认；(d) 同一期从直连和中转都到时只收一份；(e) 重启发布机，正在传的那一期能续传，端口不变；(f) 账号服务断开时，退避重试按 §2.3，不影响已登记信息下的交付；(g) 同一台 Mac 的两个系统用户互不串。
- [ACC-direct-04] **（12-24 改：连不上时的回复可以提 Tailscale，原文见 ACC-direct-09；其余不变）** 制作机（§3）：选路顺序、缓存、超时、错开发起、多台发布机选择、排队退避按 §3；直连不要求开通传片；回复按 §3.3，面向人的文案里不出现 Tailscale、地址、端口、HTTP、钥匙；「到了吗」按 §3.4；完整版插件和小程序一致。测试：(a) 同一台电脑、断网、没开通传片时也能交并被收下；(b) 第二次交付只试缓存的那一条路；(c) 账号下发布机的 Tailscale 地址能通时走直连，中转上没有这一期；(d) 地址能连但 `proof` 不对时不传成片；(e) 两台发布机时交给账号组匹配、最近在线的那台；(f) 制作机和发布机时间差 5 分钟仍能交；(g) 收到 `key_changed` 后重新取一次就能交；(h) 都不通时排队，后台按 §3.2 重试，连通后自动交。
- [ACC-direct-05] 真机：按 §6 在所有者的两台 Mac 上测，结果写回 §6。由协调器在 03、04 合并后交给所有者，不派给 worker。
- [ACC-direct-06] Windows 发布机也能被另一台电脑直接交（所有者 12-23：朋友的发布机是 Windows，制作机是 Windows 里的 Ubuntu，两台都装了 Tailscale，要支持。现状：`tailscaleAddresses` 在 Windows 上一律返回空，所以只监听 `127.0.0.1`，只有同一台电脑能直接交）：① `win32` 上网卡名以 `Tailscale` 开头（不分大小写），并且同一张网卡同时有 `100.64.0.0/10` 的 IPv4 和 `fd7a:115c:a1e0::/48` 的 IPv6，才算 Tailscale 地址；macOS、Linux 的规则不变；其他虚拟网卡（WSL、Clash 的 TUN）不算。② 认出后监听、登记、网卡变化后补开和关掉，都和 macOS 走同一段代码，仍不监听 `0.0.0.0`。③ 不改 Windows 防火墙，不要管理员：Tailscale 自带对本机 Tailscale 地址的入站放行规则（12-23 在测试机上看到 `Tailscale-In`，网络类别是专用）。④ 制作机不改选路，已有的 Linux 小程序拿到登记的地址就能连；不要求开通传片。测试：(a) `win32` 下 `Tailscale` 网卡成对地址被认出，只有 100.x、名字是 `vEthernet (WSL)` 或 `Mihomo` 的不算；(b) 以 `win32` 起收件服务，出现 Tailscale 网卡后下一轮补开监听并登记这些地址，网卡消失后关掉并重新登记；(c) macOS、Linux 现有测试照旧通过。
- [ACC-direct-07] Windows 直接交付真机（ACC-direct-06 发版后做，远程执行，用测试机，三端登录同一个 Hifabu 账号；没有专用测试账号，12-24 用的是所有者自己的账号，由所有者当天登录授权；测试稿只进这台 Windows 独有的账号组，不发布到任何内容平台。修复前不通过的项，修复后复测，两次结果都保留）：① 发布机是 Windows，从另一台装了 Tailscale 的电脑交一期测试视频，回复写已直接交到这台发布机，几秒内在发布机上出现、是待确认，传片上没有这一期；② 制作机是 WSL 里的 Ubuntu 时同样能交，分别记录 WSL 用默认网络模式（NAT）和镜像模式时通不通，不能改所有者机器的网络模式就写明哪一种没测；③ 发布机第一次接收时 Windows 有没有弹防火墙询问，弹了的话选「取消」之后还能不能收；④ 记录一期 100MB 以上视频的耗时。结果写回 `docs/design/DIRECT-DELIVERY-2026-12-05.md` §6，没测到的写明没测。
- [ACC-direct-08] **（12-24 改：③ 里没有中转可用、真的在排队时的文案改用 ACC-direct-09 ③ 的原文；其余不变）** 制作机不漏掉能直连的发布机（12-24 在 Windows 测试机上实测发现；朋友先登录制作机、后登录发布机时会碰到）：① 缓存的发布机列表里没有合适的发布机（没有这一期要交的账号组，或指定的那台不在列表里）时，不管缓存多新，先向账号服务重新取一次再选；一次选路最多重新取一次；断网模式不取。② 制作机和发布机在同一台电脑、但读不到对方的 `inbox.json`（制作机在 WSL，发布机在 Windows）时也能直连：登记的 Tailscale 地址同时出现在制作机自己的网卡上，就先试 `127.0.0.1` 的同一端口，再试原地址；照常核对 `proof`，不对就不传成片。③ 直连没成、改走传片时，回复不说「先在这台电脑上排着」，改说「<发布机名>现在直接连不上，这一期改走 Hifabu 传片，正在后台上传。」没有名字时写「发布机」；没开通传片、真的在排队时文案不变。④ 完整版插件和小程序一致。测试：(a) 缓存刚取过、里面没有目标账号组，账号服务已有新发布机时，第一次交付就走直连，且只重新取一次；(b) 重新取后仍没有时，按现有规则走传片或排队，不循环请求；(c) 地址属于本机网卡、原地址连不上而 `127.0.0.1` 能通时走直连；`127.0.0.1` 上是另一台发布机时不传成片；地址不属于本机时不试 `127.0.0.1`；(d) 走传片和排队两种情况的文案各一条；(e) ACC-direct-04 的现有测试照旧通过。
- [ACC-direct-09] 两台电脑之间传片不用申请（12-24 所有者定。起因：朋友两台机器其实能直连，却被页面上的「没开通」「申请开通」误导，多做了一步）。① 「申请开通」整个去掉：发布机系统页、「我的 Hifabu」、官网插件页（中英文）、插件与 CLI 的回复、中转返回的错误里，都不再出现「申请开通」「还没开通」「人工开通」「通常一个工作日」；命令 `relay.grant.request` 和它的 HTTP 路由删除；管理页去掉「待处理申请」和「申请了」。② 没有给账号开中转时，「我的 Hifabu」和系统页「传片」一处只写「两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，就能直接传。」，不带按钮，不用警告色；同一台电脑上做片和发布不需要任何设置。③ 制作机连不上发布机、又没有中转可用时，这一期照常登记、排队，回复「暂时连不上发布机，这一期先在这台电脑上排着。两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，连上后会自动送过去，不用再说。」；连上后自动送出，不重复投递，也不需要用户再说一次。④ 已经开过中转的账号不受影响：照样能走中转，「我的 Hifabu」照样显示用量；所有者仍能在管理页给账号开、关中转和改容量；以前提交过、还没处理的申请不影响任何页面和流程。⑤ 管理页标题下写明「这里是所有用户的 Hifabu 账号，只有你能看到。」；非所有者访问仍是 403。⑥ ①②③④⑤ 各有测试；③ 用一台先连不上、后连上的假发布机跑通。
- [ACC-direct-10] 制作机看到的账号组和发布机一致（12-24 所有者报：朋友在发布机上建了两个账号组，制作机只看到一个。查实：账号服务上已有两个组，制作机一直返回自己缓存的旧快照；`maker-inbox.mjs` 的 `select()` 在上次那条直连还通时直接返回，走不到「缓存满 1 小时重新取」，所以一直不更新）。① 列账号组时不用缓存的快照当结果：连得上发布机就读它现在的账号组（`/v1/group-snapshot`）；连不上就向账号服务取最新登记的；两边都取不到才用缓存，并说明这是什么时候的、可能不是最新。② 取到的新快照写回缓存，后面选路和校验用的是同一份。③ 发布机上新建、改名、删除账号组，或者往组里加、减账号后，一分钟内制作机再列就是新的，不用重新登录、不用重启。④ 选路仍然先试上次那条路，不多等；一次列组最多向账号服务取一次；断网模式不取。⑤ 完整版插件和小程序一致。测试：(a) 缓存里一个组、发布机上两个组、直连可用时，列出两个，并且缓存已更新；(b) 改名、删除、组内账号变化各一条；(c) 连不上发布机、账号服务上是新的时，列出新的；(d) 两边都取不到时返回缓存并带时间说明；(e) ACC-direct-04、ACC-direct-08 的现有测试照旧通过。
- [ACC-direct-11] **（12-24 作废：中转确定关闭，只剩直接交付，本条不再实现；#1108 已关闭）** 走云端的成片只交给该收的那台发布机（12-24 所有者报：交给另一台电脑账号组「win1041」的两期测试片，出现在他自己的发布机上，提示「这台发布机上没有账号组」。查实：同一账号的所有发布机共用中转，谁先来取就给谁；另一台已经收下，先取的这台仍一直提醒）。① 账号下有发布机登记了目标账号组时，只有登记了的那些能取到这一期；没有这个组的发布机不下载、不提醒、系统页「要处理」不计数。② 账号下没有任何一台登记了这个组时，照旧提醒「这台发布机上没有账号组」，可以建组后收下。③ 这一期已经被别的发布机收下，或者在中转上已经删除、过期，本机一分钟内自动撤掉提醒、清掉为它下载的文件，不用用户操作；升级前就留下的旧提醒同样撤掉。暂时连不上中转时保留提醒，不当成已收下。④ 两台发布机有同名账号组时，一期只由一台收下，不产生两份待发布的稿；收的那台中途断开，30 分钟后另一台可以接手。⑤ 直连交付、旧版发布机（不上报账号组）照旧可用；不跨账号读取任何账号组信息。⑥ 撤掉提醒时记一条事件，写明原因。测试：两台假发布机各跑 ①②③④，③ 含「升级前的旧提醒」和「中转断开」两种情况；ACC-relay-06、ACC-direct-04 的现有测试照旧通过。

### 账号历史作品数据（2026-12-05）

设计：`docs/design/ACCOUNT-DATA-2026-12-05.md`（design/next b09e76d）。顺序见设计 §9。

- [ACC-datadoc-01] 文档单（设计 §9 顺序第 1 条）：BLUEPRINT §2.8 和实体表、ARCHITECTURE §9.1、`docs/adapter-contract.md`（`list`、`detail`、`comments` 契约）、隐私政策（§5.4）按本设计同步，与设计文件一致；过 `npm run design:check`。
- [ACC-data-00] 风控底座（§2.1、§2.2）：`paused_until` 和 `pause_reason`；`pauseAccount`；`claim()` 对所有任务种类都跳过暂停中和出口位置变化的账号；自动恢复；抖音暂停迁过来；TikTok 人工恢复不变；每日账本在领取时强制执行。测试：暂停对 publish、collect、list、check 都生效；出口位置变化时不采集；重试和崩溃都不会突破账本；`is_manual` 的行为不变。
- [ACC-data-01] 数据模型、迁移、读写切换（§3、§4.1 的 `recordListPage` 和 `list` 契约）：新表；迁移带版本、可重跑、失败时退回旧路径；跳过非平台 id；键名映射；全部读点改到新表；基线只算经 Hifabu 发的；「最近采集」在指标没变时也会前进；同一作品指标不变时不新增快照；gone 只在完整区间内判定（同一轮共用 `capturedAt`，最后一页 `complete` 为真才判）；置顶跳过；库里只存新键名，旧输出读时投影。`list` 契约同时写进 `docs/adapter-contract.md`。范围包括 `notify`、`contract`、`events`、`handlers`、数据页（只加迁移失败那一句）和 `scripts/demo-seed.mjs`。
- [ACC-data-02] 排程（§1、§4.4、§4.5、§7 登录过期）：轻翻和深翻；时间段按平台时区，睡醒后不补跑；加密点只往后合并，24 小时点不早于 24h−1min；全机同一时间只翻一个账号；`shouldYield` 让发布；10 分钟总时限；失败后照样排下一次；list 成功即算登录检查；`collect.now` 只翻第 1 页、间隔 30 分钟、立刻执行；飞书卡片重抓照常刷新；`collect.status` 和 `stats.posts`；采集遇到 `auth` 时把账号标成过期并发提醒。测试用注入时钟和假适配器。
- [ACC-data-03] YouTube 和 B 站的 `list`（§4.3）。用录好的响应做 fixture。
- [ACC-data-04] TikTok 网页和小红书的 `list`，加上浏览器不抢焦点、不关登录窗口（§4.2、§4.3）。小红书改用拦截，不自己签名；按 noteId 匹配；英文键名；风控页识别。用 fixture 页面测试。
- [ACC-data-05] 一台发布机负责一个平台账号（§2.3）：第 3 版起分配走 `stats.push`，服务端部分并入 ACC-data-06，发布机部分并入 06a（只采 `collectFor` 里的账号；拿不到回复时沿用上次；从来没拿到过就自己采）。不单独开单。
- [ACC-data-06] 账号服务（§5.1、§5.2、§5.4）：`machine` 权限查 `device` 表、按角色限定、`user_id` 和 `device_id` 只从凭据取；stats 专用请求体读取（gzip，压缩后 ≤ 1MB、解压后 ≤ 8MB）和服务端字段白名单；独立 `stats.db`；子记录按 `at` 合并、`null` 不覆盖；`stat_version`；限流；每日清理（400 天、评论 90 天）；删号先删 stats；`collectFor` 分配排除已退出设备；隐私政策。测试：跨用户读写都被拒；角色不对返回 403；已退出设备返回 401；删号中返回 409；超大请求体 413、未知字段 400、超限 429；退出一台设备后重新分配；删号后查不到任何 stats。
- [ACC-data-06a] 发布机上传（§5.3）：会话结束后合并上传一次；三种子记录加账号记录；`accountKey` 规则；`pushed_hash` 只算内容；逐条回执后才更新；按字节分批；失败按类型处理（含 413 拆批、400 标坏记录并记事件）；换账号清空。测试：同一内容不重复上传；百分位变化不会触发上传；`at` 变了内容没变也不上传；账号服务挂掉恢复后补传；两台发布机登录同一个平台账号时只有一台上传这个账号的数据。
- [ACC-data-06b] 制作机按需取（§5.5、§5.6）：`stats.query` 用 POST 加 `ifVersion`，没变化返回 `notModified`，分页；缓存按参数分开记；只在问数据时取，缓存 1 小时；断网时用缓存并说明截至时间；发布机关着照样能取，并按平台标出采集时间；`callCloud` 支持 gzip、超时 30 秒；`cloudNames` 白名单、包体 ≤ 256KB；`deliveries.json` 长期保存；`stats.feedback` 按期聚合，支持 `--by`、`--sort/--top/--bottom`、`--group`、`--detail`、`--comments`、`--json`，带 `roles: ["maker"]`，两端各有处理函数；新技能 `feedback` 的触发边界；退出登录删缓存。用 §5.8 那 6 句话做离线评测，另加一句交付类的问题，确认它不触发 `feedback`。
- [ACC-data-10] 详情和评论（§4.6）：`detail`、`comments` 契约；本地表 `post_detail`、`post_comment`；只搭已有会话，从不单独开浏览器；子额度计入翻页上限；检查点优先于回填；回填只补头部 30 条；历史作品不取评论；评论去掉 @ 提及、截断长度；只存规定的留存点；YouTube 全应用配额到 3000 单位就停止采集。各平台的接口要先由所有者交回 HAR 再写，没确认的平台不开（同 07）。
- [ACC-data-07] 抖音、视频号的 `list`（第 2 批）：等 HAR 交回后再开单。
- [ACC-data-08] 数据页（§7）：先写任务书；过 `npm run design:check`。
- [ACC-data-09] 真机（§7）：第 1 批合并后交所有者，观察 7 天，不派给 worker。另请 assurelane-videos 用 §5.8 的 6 句话在制作机上实测一次。

### 小红书采集先停（2026-12-05）

- [ACC-xhscol-01] 小红书指标采集先停，等 ACC-data-04 重做时再打开（设计 `docs/design/ACCOUNT-DATA-2026-12-05.md` §9 末尾）：(a) 小红书适配器能力声明 `collect` 改为 `'none'`，core 不再给小红书排采集；现有采集代码保留不删。(b) `docs/platforms.md` 小红书一行注明「采集暂停，见 ACCOUNT-DATA 设计」。(c) 队列里已排的小红书 collect 任务在迁移里一次性取消，迁移幂等。测试：小红书发布成功后不再排 collect；旧的小红书 collect 被取消，迁移跑两次结果一样；其他平台的采集不受影响。按 fixture 测，本机不碰真实账号。

### 数据页按 BI 重做（2026-12-06）

设计：`docs/design/DATA-BI-2026-12-06.md`（design/next fbc28e7），可点预览 `docs/design/preview/data-bi-2026-12-06.html?v=b`。所有者 12-06 定：版面 B、跨平台都合计、加采粉丝总数。数据页旧任务书里「不同平台播放不相加」作废。

- [ACC-bi-01] 按天的数据和粉丝总数（core、适配器）(a) 新表记每个账号每天的粉丝总数；各平台 `list` 会话里顺带取，取不到的平台省略，不补 0。计入 §1 每日账本，不另开浏览器。(b) 新命令 `stats.daily`（写在 `commands.mjs`，三端都有）：参数 `group`、`account`、`days`、`metric`；返回这段时间和上一段时间每天的新增（由相邻两次快照相减得到）、两段的合计、每个账号数据停在哪一天。某天没有快照的，那天是空，不是 0。(c) 涨粉的合计 = 粉丝总数在这段时间首尾的差；没有粉丝总数的平台，用作品带来的涨粉相加，并在返回里标明。(d) 测试：缺一天快照时那天为空；账号登录过期后的日子为空且不计入合计；上一段不足时返回「没有上一段」而不是 0。
- [ACC-bi-02] 作品的全部指标和排名（core）(a) `stats.posts` 每条带上已有的全部指标键（§2.2），外加收藏/播放、分享/播放、涨粉/千次播放三个比率，和每个指标在同一账号最近 90 天作品里的名次（第几 / 共几条）。同账号作品少于 3 条不给名次。2 秒退出率越低名次越靠前。(b) 新命令 `stats.post`：一条作品的按天累计序列（发布后第 0 天起，最多 28 天）、同账号「平时的范围」（发布满 7 天的作品里，每一天的第 25 和第 75 百分位；不足 5 条不给）、留存点、流量来源、评论、同一期在其他平台的那几条。(c) 测试：平台不给的指标在输出里没有这个键；名次的方向；范围在条数不足时不出现。
- [ACC-bi-03] 数据页：合计行和大图（web）(a) 首屏按 8.1。合计跨平台相加；选了平台就只算这个平台，名字后面不再写「合计」。(b) 和上一段比写成「比前 28 天 多 340」「少 12」「和前 28 天一样」；作品少于 5 条时写「条数少，只能看个大概」，不给多少。(c) 点合计数字展开大图，再点收起；点另一个换图。键盘能操作，`aria-expanded` 正确。(d) 大图：纵轴从 0 起，只留三条刻度线；实线是这段，虚线是上一段；发了作品的那天有圆点；鼠标放上去显示日期、当天数字、上一段同一天的数字、那天发的作品标题（最多 3 条，多了写「等 N 条」）。(e) 登录过期或暂停的账号：只看这个平台时，停更之后那一段不连线、画斜纹；看全部平台时，提示里写明「合计里不含 <平台> 这之后的数字」。(f) 颜色只用墨色、灰和现有的绿、红；绿只表示多了或比平时好，红只表示少了、比平时差或出了问题。
- [ACC-bi-04] 数据页：作品表（web）(a) 列：作品（封面、标题、平台、发布日；不是从 Hifabu 发的带标记）、发布后 14 天的小曲线、播放、涨粉、收藏/播放、分享/播放、2 秒退出率、完播率、24 小时倍数。(b) 点表头按这一列降序，再点升序；当前排序的列加粗，数字下面有一条横条表示相对大小；默认按播放降序。(c) 平台不提供的格子显示「—」，鼠标放上去说「这个平台不提供」；排序时这些行排在最后。(d) 默认显示 30 条，下面有「再看 30 条」。(e) 「按期」：一期一行（作品 × 成片），列是播放合计、涨粉合计、每个平台一格 24 小时倍数；没发的平台写「没发」；表下说明有多少条不是从 Hifabu 发的、没有期。(f) 首列在横向滚动时固定。窄屏不横向溢出，筛选条一行左右滑动（沿用 ACC-data-08）。
- [ACC-bi-05] 数据页：单条作品（web）(a) 点一行，这一条从右边滑出（窄屏占满）；地址里带上这条的 id，刷新后还在；「关上」和 Esc 都能关，焦点回到那一行。(b) 内容按第 3 节 ③ 的顺序。结论句由规则拼出，只说数据里有的：发布几天、播放、24 小时倍数（有才说）、涨粉和收藏/播放的账号内名次（有才说）。(c) 播放曲线：横轴是发布后第几天；倍数 ≥ 2 时线是绿的；有「平时的范围」才画灰带，没有就在图例里说「作品不到 5 条，画不出平时的范围」。(d) 留存、来源、同一期、评论四块：没有数据的整块不出现；页底用一句话说明这个平台不提供哪几项。来源用一根分段横条加列表，不用饼图。评论只显示文字、点赞数、时间。(e) 「去平台看原帖」打开平台链接；从 Hifabu 发的另有「打开这个作品」。
- [ACC-bi-06] 不顺的时候（web）：第 5 节每一行各有一条测试或截图。
- [ACC-bi-07] 真机（所有者做，未核实）：抽 3 条作品，页面上的播放、涨粉和平台后台对得上；各平台实际给哪些指标，填进第 9 节的表。
- [ACC-bi-08] 整列都空的列不出现。 作品表的数字列按「当前时间范围 + 平台筛选」算：这个范围里没有一条作品有这个数字，这一列就不画。有一部分有、一部分没有的列照旧显示，没有的格子写「—」。(a) 候选列按这个顺序，电脑上最多 7 列数字：播放、涨粉、收藏/播放、分享/播放、封面点击率、平均观看时长、2 秒退出率、3 秒退出率、完播率、24 小时倍数。前面的列都有数时，后面的放不下就不画。手机照 #916 的样子，只留标题和当前排序那一列。(b) 当前排序的列被隐藏时，改回按播放排。(c) 表下那句说明改成写这一次哪几列没出现、为什么：「这段时间的作品都没有 2 秒退出率、完播率：B 站、YouTube 的作品列表里没有这两项。」只写这次真的隐藏了的。
- [ACC-bi-09] （12-26 改：抖音按 ACC-douyin-data-03 接入，不再出这句，只剩视频号等还没接的平台）没接采集的平台说一句。 账号组里有视频号（以后还有别的）账号、但这个平台还没有数据采集时，平台筛选里照样出现这个平台；点进去或在「全部平台」的表下写一句：「视频号还没有接上数据采集，接上后自动出现。」不让人以为是漏了。
- [ACC-bi-10] （12-26 改：B 站样本已收到，里面只有账号级汇总，没有单条作品的完播率、退出率和涨粉，本条在找到数据来源前不开单）B 站单条数据（adapter-bilibili、core）(a) 接口：创作中心的单条稿件数据，带登录信息直接请求，不开浏览器。具体接口和字段要先拿到样本才能写（本机不碰真实账号，worker 也拿不到），**依赖 ACC-bi-12**：B 站样本回来后再开这一单。(b) 存进 `post_snapshot.metrics_json` 的键：`fans_delta`、`finish_rate`、`exit_2s_rate`、`exit_3s_rate`、`finish_5s_rate`，响应里有几个存几个，没有的不写键、不补 0。留存点和流量来源如果有，存进 `post_detail`（§4.6 的格式）。(c) 比率一律存成 0–1 的小数；平台给百分数（如 `35.2`）的，解析时除以 100。(d) 额度：计入每日账本的单条子额度，每个账号每天 ≤ 6 次。(e) 优先级：新作品的检查点（发布后 24 小时、3 天、7 天、30 天）先取；剩下的额度补历史作品，只补这个账号最近 90 天播放最高的 30 条，从高到低。历史作品不取评论。(f) 风控：`code` -412、-352，HTTP 412、429，照 §2.1 整个账号停 3 天，不重试。(g) 测试：响应缺字段时对应键不出现；百分数换算；额度用完当天不再请求；检查点排在回填前面；风控码触发暂停。
- [ACC-bi-11] 小红书单条数据（adapter-xiaohongshu、core）(a) 接口：`/api/galaxy/creator/datacenter/note/base`，只在当天已经开着的列表会话里顺带取，读页面自己发出的请求，不单独开浏览器。(b) 键名对照：`exit_view2s_rate` → `exit_2s_rate`；`finish5s_rate` → `finish_5s_rate`；`full_view_rate` → `finish_rate`；名字里同时有 exit 和 3s 的字段 → `exit_3s_rate`；涨粉字段 → `fans_delta`。所有者说平台上看到的是「3 秒退出率」，字段可能改过名，解析要容忍：认得几个存几个，没有的不写键。(c) 每个账号第一次取到时，记一条事件，写明这次响应里有哪些字段名（只记名字，不记数字），方便以后发现平台改字段。(d) 比率存成 0–1 的小数，规则同 ACC-bi-10。(e) 额度：每个账号每天 ≤ 3 次，计入小红书每天 12 页的翻页上限。优先级同 ACC-bi-10（新作品检查点先，历史只补播放最高的 30 条）。(f) 风控：验证码、滑块、「操作频繁」、风控页，照 §2.1 整个账号停 3 天。(g) 测试：用 fixture 响应测三种情况：只有 2 秒的、只有 3 秒的、两个都有的；字段名事件只记一次；额度和风控同 ACC-bi-10。
- [ACC-bi-12] （12-26 改：第一批里的 B 站、抖音样本已收到，不再请用户取，见 ACC-sample-done-01）**（12-24 补：失败提示、登录失效判断和失败原因的记录以 ACC-bi-13 为准；后台存放位置和数量上限以 ACC-cloud-13 为准；其余不变）** 样本上传（core、适配器、web）(a) 哪些平台要样本，由开发方写在发版的配置里（平台 + 要打开的页面 + 用途那句话）；不需要的平台不出现「取样本」。第一批：B 站单条稿件数据页（最近一条作品）、抖音作品管理页、视频号内容管理页。(b) 适配器新增可选方法 `sample({ accountId })`：打开配置里的页面，只读页面自己发出的请求，按每个平台的地址白名单（B 站 `member.bilibili.com`、`api.bilibili.com`；抖音 `creator.douyin.com`；视频号 `channels.weixin.qq.com`）收 JSON 响应。最多 30 个响应、2 MB、90 秒，到了就停。不点页面上的任何按钮，只滚动。(c) 浏览器规矩照旧：不抢焦点，不关用户的登录窗口。计入每日账本（算 1 页）；账号暂停中、出口位置变了，不取；碰到风控页立刻停，照 §2.1 暂停。(d) 去掉个人信息在本机做完才落盘，规则：（1）请求只留方法、域名、路径、查询参数的名字（值换成 `<x>`）；请求头、Cookie、请求体一律不留。（2）响应保留全部键名、数字、布尔值、null 和数组长度。（3）字符串只在是日期、纯数字或 16 个字符以内的英文枚举值（如 `pubed`）时保留；其余换成 `<str:长度>`。（4）键名像 id、uid、mid、openid、token、nickname、avatar、phone、mobile 的值一律换掉，哪怕是数字。(e) 发之前给所有者看摘要和可展开的全文；点「发送」才发，「不发」就删掉本地这份。发往 Hifabu 自己的后台，放在这个所有者的账号下，保存 30 天后自动删；不发给任何第三方。开发方用一条命令取回。(f) 命令写在 `commands.mjs`：`samples.capture`（参数 `account`）、`samples.list`、`samples.send`（参数 `id`）、`samples.delete`（参数 `id`），三端都有。(g) 界面上不出现命令行；取样本是所有者自己点的，不自动跑。(h) 测试：去掉个人信息的每条规则各一个 fixture（含藏在深层的 uid、像 token 的长字符串、URL 查询参数）；白名单外的请求不收；上限触发即停；暂停中不取；没点发送不上传；不发就删本地。
- [ACC-bi-13] 取样本失败时说得清、查得到（12-24 所有者看到 B 站「没取到，可能页面改版了。」、抖音「没能取样本，请检查平台页面后再试。」，两句都看不出原因，事件里也只存了同样的话）。① 失败事件和「系统」页的诊断里要留下真实原因，只留安全的内容：错误码、失败在哪一步（打开浏览器、打开页面、等接口、读响应）、最后停在的域名和路径（不带查询参数，路径里像 id 的片段换成 `<x>`）、收到的响应按「域名 + 类型 + 状态码」的计数。不留页面文字、Cookie、请求头、响应内容和适配器的原始报错文字。② 平台已退出登录时，不管登录提示是整页、弹窗还是页面内嵌的二维码，都报「先去登录，再取样本。」并把账号标成要登录；登录页自己发出的请求（取二维码、轮询扫码）不算样本，不能凑成一份「取样成功」。③ 样本里没有任何作品或数据接口的响应时，按失败处理，不让用户发送一份没用的样本；判断依据写在各平台适配器里。④ 给用户的话只说他能做的事，并说明「不影响发布」：要登录的给「去登录」；账号的浏览器正被另一个窗口占用的，说「先关掉那个窗口」；其他情况说「这次没取到，不用处理，我们会查」，不叫用户去检查平台页面。⑤ 测试：抖音内嵌二维码的已退出页面、只有登录轮询响应、浏览器被占用、页面跳到别的站点、一个响应都没有，各一个用例，断言用户看到的话、事件里的原因和账号状态；另有用例断言事件里没有 Cookie、查询参数值和页面文字。

### 国内平台浏览器直连（2026-12-07）

来由：所有者 12-07 说「抖音一直是发布失败的状态」。发布机日志里抖音的体检和发布都停在打不开创作者中心：`net::ERR_PROXY_CONNECTION_FAILED`、`net::ERR_TIMED_OUT`、「等不到页面加载」，还没走到上传。账号 Chrome 现在跟着系统代理走，代理软件一断或切成全局模式，国内平台就打不开；国内平台走海外出口还会被判成异地登录（小红书封号就是这个原因）。

- [ACC-net-01] 国内平台账号的 Chrome 不走代理（driver-browser、四个国内适配器）(a) 抖音、小红书、B 站、视频号账号起 Chrome 时加 `--no-proxy-server`，不读系统代理和 PAC；`legacy` 下，TikTok、YouTube 和出口探测（`egress-probe`）照旧跟系统代理；`auto` 下，海外浏览器用 core 固定的线路，见 ACC-net-route-09。按账号所属平台决定，由调用方显式传，driver 不猜。(b) 实例标记里记下这次用的网络方式；同一账号已在跑的实例方式不对（比如升级前按系统代理起的），先关掉再按新方式起，不复用；`auto` 下还有标签在用时等它结束，见 ACC-net-route-12。(c) 环境变量 `HIFABU_DOMESTIC_PROXY=system` 可以退回旧做法，只用于排障，默认直连；`auto` 下不能和它同时用，见 ACC-net-route-02。(d) 离线测试：`chromeArgs` 单测；用假 Chrome 记下启动参数，四个国内平台都有 `--no-proxy-server`；`legacy` 下 TikTok、YouTube 没有，方式不对的旧实例会被重启；`auto` 下按 ACC-net-route-09、12 断言。（2026-12-26 改：按 `legacy` 和 `auto` 分开写）
- [ACC-net-02] 打不开页面时给人话，按网络错误处理（driver-browser、适配器）(a) `goto` 遇到 `net::ERR_PROXY_*`、`net::ERR_TUNNEL_CONNECTION_FAILED`、`net::ERR_TIMED_OUT`、`net::ERR_CONNECTION_*`、`net::ERR_NAME_NOT_RESOLVED`、`net::ERR_INTERNET_DISCONNECTED`、`net::ERR_ADDRESS_UNREACHABLE`，以及页面一直等不到加载，都归 `network_unreachable`，不归 `flaky_ui` 或 `unknown`。(b) 人话写明平台、打不开的地址、原始错误码。代理类错误加一句：国内平台写「Hifabu 已让它直连，仍出现请更新到最新版」；海外平台连不上代理时写「请确认代理软件开着」；`auto` 下线路不明时，写清是设置冲突、不支持还是读不到；确定还没提交时才说明没有发布，可能已提交的按 ADR-0007 提示结果待确认。(c) 点「发布」之前的网络错误照 core 现有规则自动重试；点了之后的照抖音现有口径进「结果待确认」，不自动再点。(d) 体检打不开时账号不判成登录过期或被限制。(e) 离线测试覆盖上面每种错误码。
- [ACC-net-03] 本机真浏览器测试（不碰真实站点）(a) 新测试：起本地抖音模拟页，再给账号 Chrome 额外指定一个必然连不上的代理（`--proxy-server=http://127.0.0.1:<关着的端口>`，加 `--proxy-bypass-list=<-loopback>` 让本地地址也走代理）。只有测试能通过环境变量加额外参数，正式运行不读它。(b) 抖音账号照样把模拟页的发布流程走完，到回读作品为止；同样条件下 TikTok 账号报 `network_unreachable`，人话里有「代理」。`auto` 下另测一次：坏代理由假系统设置提供，不再追加第二个 `--proxy-server`，模拟页收到的直连是 0 次。(c) 没装 Chrome 或在 CI 上时跳过（和现有真浏览器用例一样），协调器在本机跑一遍，把输出贴进 PR。

- [ACC-net-04] 抖音按 2026-12 改版的真实页面发布并核对（适配器、模拟页、测试）(a) 来由：所有者 12-08 给测试号，协调器在本机真实站点逐步复现。原先写的「整页加载太慢」被实测推翻（上传页 0.4 秒就加载完），真因有两个。(b) 清浮层（`removeOverlays`）不能删包着输入框或编辑器的元素，只删 shepherd 引导层和 fixed / absolute 的浮层。改版后标题和描述的普通区块也叫 `publish-mention-wrapper-*`，删了它，描述框就找不到了。(c) 发布后核对作品，先读内容管理页的接口 `/janus/douyin/creator/pc/work_list` 的 `aweme_list`：标题对得上（`item_title` 相等，或 `desc` 以标题开头），并且 `create_time`（秒）不早于点击时刻减 60 秒，只认唯一一条，作品地址是 `https://www.douyin.com/video/<aweme_id>`。没抓到接口（旧版页面或模拟页）才退回读页面上的作品链接。两条都像、或者都不像，照旧进「结果待确认」。(d) 模拟页跟着改版：发布页加这个区块和一个绝对定位的浮层，内容管理页加 `card-manage` 模式（卡片里没有链接，作品只出现在 work_list 接口里）。真浏览器用例在这个模式下发完并认出作品 id；修复前的代码在同一用例上失败，报「找不到作品描述框」。(e) PR 里写明协调器用测试号在真实站点发成功的作品 id。

### 派工少用 Claude（2026-12-07）

- [ACC-harness-route-08] 派工顺序改成 Codex、agy 优先，Claude 兜底（所有者 12-07：「尽量优先使用codex和agy，因为我的claude的额度不太够用」）(a) `bin/worker-channel.sh` 实现和首轮返工：默认 Codex；Codex 不可用时改 Neon（agy）；两个都不可用才用 Sonnet。`model:neon` 的单：Neon 不可用时改 Codex，再不行才用 Sonnet。(b) 返工第 2 轮起不再升 Sonnet，改成换一个模型：Codex 做的换 Neon，Neon 做的换 Codex；换不了才用 Sonnet。(c) `bin/orca-flow.mjs` 在跑的 Codex worker 额度用完时，改派 Neon（可用时），否则 Sonnet；在跑的 Neon worker 额度用完时，改派 Codex（可用时），否则 Sonnet。改派说明和日志写明换成了谁。(d) 验收：DeepSeek，然后 Neon（实现方不是 Neon 时），然后 Codex（实现方不是 Codex 时），最后 Sonnet。同一张单的实现方和验收方不能是同一个模型。(e) `model:sonnet`、`model:opus`（须人点头）、`model:deepseek` 不变；并发上限不变。(f) `docs/COORDINATOR.md` §5.1、§6 同步改。(g) 离线测试覆盖每条分支，用假 `codex`、假 `agy` 和冷却文件模拟可用与不可用。本条取代 ACC-harness-route-01、02、03、04、05、07 里所有「改派 / 升 / 改用 Sonnet」的断言：Codex 不可用、Codex 或 Neon 额度用完、返工第 2 轮起、验收兜底，都以本条为准。旧条目里其余内容（探测方式、冷却文件格式、认出用量上限的规则、改派时沿用原 worktree、`model:neon` 走 antigravity 通道等）照旧有效。
- [ACC-harness-route-09] 派工完全不用 Claude（所有者 12-21：「从现在开始你安排worker干活，都只安排codex/agy/opencode，不要安排claude了，因为我claude额度不够用了」）(a) `bin/worker-channel.sh` 不论角色、label、返工轮次，都不再输出 `claude|…`：实现和返工在 Codex 与 Neon（agy）之间互相顶替，两个都不可用时改用 DeepSeek（opencode）；返工第 2 轮起换一个模型的规则照旧，只是候选里没有 Sonnet；验收顺序 DeepSeek → Neon → Codex，跳过实现方用的那个模型。三个都不可用时退出码 1，本轮不派，orca-flow 写「⚠ 需要协调器：没有可用的非 Claude 通道」，不静默。(b) `model:sonnet`、`model:opus` 不再把单派给 Claude：按没有 model label 处理，日志写一句「该 label 已停用」。(c) `bin/orca-flow.mjs` 里所有改派 Sonnet 的路径（启动失败、额度用完、本轮停用某通道）都改成按 (a) 的顺序换下一个非 Claude 通道，沿用原 worktree；没有可换的就退回原状态并写「⚠ 需要协调器」。(d) 同一张单的实现方和验收方不能是同一个模型，这条不变；并发上限不变。(e) `docs/COORDINATOR.md` §5.1、§6 同步改。(f) 离线测试覆盖每条分支，用假 `codex`、假 `agy`、假 opencode 和冷却文件模拟可用与不可用；另有一条测试遍历角色、label、轮次和各通道可用性的组合，断言 `worker-channel.sh` 从不输出 `claude`，orca-flow 从不以 `--agent claude` 启动 worker。本条取代 ACC-harness-route-01 至 08 里所有「改派 / 升 / 改用 Sonnet 或 Claude」的断言，其余内容照旧有效。
- [ACC-harness-route-10] 限期让 Codex 验收 Codex 的单（所有者 12-24：Neon 与 DeepSeek 额度用完期间「暂时让 Codex 验收」，只到 12-28）(a) `STATE_DIR/codex-self-accept` 写「到期 epoch 秒<TAB>到期时间文本」，期限内 `bin/worker-channel.sh --role acceptance` 在 DeepSeek 和 Neon 都不可用、Codex 只因「实现方使用 Codex」被跳过时输出 `codex|…`，原因写明「限期由另一个 Codex 会话验收，到 … 为止」。(b) DeepSeek 或 Neon 任一可用时仍用它们，不用例外。(c) 没有文件、文件为空、内容无法识别或已到期时，规则与 ACC-harness-route-09(d) 完全一样，不需要人清理。(d) 只放行 Codex；Codex 本轮停用、正在被改派走、额度用完或未登录时不放行。(e) 验收照旧新开会话，不复用实现方的终端。(f) `docs/COORDINATOR.md` §6 写明用法和「须所有者同意」。(g) 离线测试覆盖 (a) 到 (d)。本条只在期限内放宽 ACC-harness-route-09(d)，其余不变。
- [ACC-harness-route-11] 返工第 2 轮起换不了模型时，仍由上一轮的通道返工，不停派（2026-12-24：#283 第 2 轮返工因 Neon 和 DeepSeek 额度都用完而停派，而 Codex 可用）(a) 上一轮是 Codex 或 Neon，另外两个通道都不可用、上一轮的通道可用时，`bin/worker-channel.sh --role rework` 输出上一轮的通道，原因写明另外两个为什么不可用。(b) 另外两个通道任一可用时，ACC-harness-route-09(b) 的换模型规则不变。(c) 上一轮的通道额度用完、本轮停用、Codex 未登录或找不到 `agy` 命令时不选它；都不可用时照旧退出码 1、本轮不派。Neon 的探测方式不变，只看冷却文件和命令在不在，选路时不调用 `agy`（查登录要联网）；`agy` 没登录要到启动时才会发现，启动失败时按现有规则改派。没有上一轮的交活记录时，按 label 推断上一轮的通道，(a) 到 (c) 同样适用。(d) 验收选路不变，任何情况都不输出 `claude|…`。(e) `docs/COORDINATOR.md` §6 同步，离线测试覆盖 (a) 到 (c)。
- [ACC-harness-accept-01] 验收任务书写明判定评论是例外（2026-12-24：Orca 的派工前言要求 worker 不在 GitHub 上发言，验收 worker 当天两次停下来问协调器能不能发判定）(a) `acceptSpec()` 的约束里写明：第 4 步那一条判定评论必须发到本 PR，不用再问；除此之外不发别的评论、不改 PR 和 issue。(b) 离线测试核对这两句，并带上本 PR 的编号。

### 流程与测试环境（2026-12-02）

协调器口径，不涉及界面。

- [ACC-flowops-01] `bin/orca-flow.mjs` 改派（Neon 或 Codex 额度用完，在原 worktree 改派 Sonnet）时，`task-create` 的 `--deps` 只在依赖是非空数组时才传；Orca 返回的依赖是字符串 `'[]'`、`'["task_x"]'` 时先解析，解析失败按空处理。测试覆盖 `'[]'`、`'["task_x"]'`、`[]`、`["task_x"]`、`undefined`、坏值六种输入，以及依赖为字符串 `'[]'` 时改派能成功起新 worker。
- [ACC-offline-01] `hifabu serve --offline` 不发任何外网请求：飞书订阅探测、测试卡片、通道测试、中转拉取、更新检查、云端登录状态一律跳过，返回值带离线标记，页面写「离线模式，不连飞书」之类的实话，不伪造「已连通」。测试用替身断言离线时飞书 SDK 和 `fetch` 调用次数为 0；非离线行为不变。PR 列出检查过的外呼清单。
- [ACC-testenv-01] `packages/cli/test/hifabu-plugin-offline.test.mjs` 启动 `claude` 时用隔离环境：PATH 只含测试自己的小程序目录、系统基本目录和 node 所在目录，不继承外层会话的插件目录和用户 bin。测试：外层 PATH 放一个假的 `hifabu`（版本 0.0.1）时，第 9 项仍用测试版本并通过；GitHub CI 上照旧跳过。
- [ACC-testenv-02] `packages/cli/test/tiktok-api.test.mjs` 的「vk account add tiktok-api → connect」偶发等满 30 秒失败（2026-12-03 GitHub CI，PR #751、#761、#766），原因还没坐实：断言只打印 `run.stderr`，非 `--human` 的错误在 stdout 的 JSON 里，看不到。要求：(a) 这条用例失败时同时打印 stdout 和 stderr；(b) 已知的一个隐患先修掉：匹配授权链接的正则不要求行尾，链接被切在两块之间时会先匹配到半截链接并锁住 `approved`，改成整行到齐（遇到换行）后才匹配，并加一条把链接拆成两块送达也能通过的用例；(c) 在 GitHub CI 上连跑通过，若仍偶发失败，按 (a) 打印出的真实错误在 PR 里写明原因再修。只改测试，不改 vk 的输出。
- [ACC-testenv-03] `packages/cli/test/hifabu-plugin-offline.test.mjs` 在 GitHub CI 上不再卡死（2026-12-03 PR #771 的 pull_request 测试两次在这个文件开头静默约 10 分钟被取消，同一 head 的 push 测试 4 分钟通过）。要求：(a) 文件里每个用例都设超时（不超过 2 分钟），超时就以失败结束并打印卡在哪一步、子进程的 stdout/stderr；(b) 用例起的子进程、服务和临时目录在用例结束（含失败、超时）时一定收掉，不让悬挂的句柄拖住整个测试进程；(c) 查明卡住的原因写进 PR，能修就修；(d) 只改测试和测试辅助，不改插件行为。
- [ACC-testenv-04] 安装和更新相关测试（`packages/core/test/install.test.mjs`、`packages/cli/test/update.test.mjs` 等，凡是在临时 HOME 里跑安装脚本或 `hifabu` 升级的）结束后不留后台服务。2026-12-03 本机发现 59 个遗留的 `vk.mjs serve --offline` 进程，路径都在 `/private/tmp/tr-*/vk-install-*`、`/private/tmp/tr-*/vk-upd-*`、`/private/tmp/vk-upd-*` 的临时 HOME 下，最长已跑 24 小时。要求：(a) 测试里由安装脚本或升级流程拉起的服务，在用例结束（含失败、超时）时一定停掉，临时目录一并删掉；(b) 加一个检查：整组测试跑完后，不存在 HOME 指向本次测试临时目录的 `vk.mjs serve` 进程，有就让测试失败并列出来；(c) 只改测试和测试辅助，不改安装脚本和服务的行为。
- [ACC-testenv-05] `packages/cli/test/cloud.test.mjs` 的「ACC-cloud-08: 关掉固定令牌后，制作机队列与发布机后台拉取都用刷新后的机器令牌」不再偶发失败（2026-12-03 GitHub CI，PR #781 的 pull_request run 47104287533：第 393 行 `stillWaiting.map` 读到 undefined，同一 head 的 push run 通过）。要求：(a) 查明 `relay pull` 在什么情况下返回里没有 `waiting`（例如和发布机后台拉取撞在同一轮时直接复用了那一轮的结果），写进 PR；(b) 是测试时序问题就改测试，等后台那一轮结束再手动拉；是返回形状不一致就让 `relay pull` 每条路径都返回同样的字段，并加一条撞轮的用例；(c) 在 GitHub CI 上连跑通过。
- [ACC-testenv-06] 出口探测（`packages/core/src/egress.mjs` 经 `driver-browser` 的 `fetchPageText`，账号 `egress-probe`）起的无头 Chrome 不再成为孤儿进程。2026-12-03 本机发现 4 个父进程已是 1 的 Chrome，`--user-data-dir` 在 `$TMPDIR/vk-sys-login-*/.local/state/versekit/browser/egress-probe`，来自 `packages/core/test/system-login-ui.test.mjs` 起的服务，最长已跑 30 分钟。要求：(a) 查明是服务退出时没收探测用的 Chrome，还是测试直接杀服务导致，写进 PR；(b) 服务正常退出（SIGTERM/SIGINT）时关掉自己起的探测 Chrome；(c) 测试结束（含失败、超时）时不留下 `--user-data-dir` 指向本次临时目录的 Chrome，加一个跑完后的检查；(d) 出口探测的业务行为不变。
- [ACC-testenv-07] GitHub CI 的「test / npm test (Windows)」作业不再偶发失败，稳定后列入合并闸门。2026-12-24 当天 5 次失败，落在 5 个不同的地方：`packages/driver-browser/test/cookie-persist.test.mjs`「ACC-account-12」（另一个账号的 cookie 读出来是 `undefined`，预期 `old`）、`packages/driver-browser/test/recycle.test.mjs`「closeLoginWindow」（固定等 1500 ms 后窗口仍在）、`packages/driver-browser/test/web-list.test.mjs`「ACC-data-04」（小红书只翻了第 1 页，用例跑了 73 秒）、`packages/core/test/account.test.mjs`（用例都通过，整个文件退出码 1）、`packages/core/test/agentctl.test.mjs`「ACC-harness-merge-01」（夹具里 `git commit -am base` 失败）。前四次在只改文档的 PR #1073、#1075 上，同一提交的另一次 Windows 作业是绿的。要求：(a) 逐个查明原因写进 PR，查不明的写清已排除什么，并让失败时打出子进程的 stderr、退出码等现场；(b) 等固定时长的断言改成等条件成立、有明确上限；不靠自动重试、跳过用例或放宽断言来变绿；如果查出是产品代码的问题，就修产品代码并写明；(c) 同一个提交上 Windows 作业连续跑 5 次全绿，PR 里列出 5 次的链接；(d) 做到 (c) 之后，把「test / npm test (Windows)」加进 `bin/agentctl.mjs` 的 `REQUIRED_GATES`，测试覆盖这一项缺失或失败时不合并。
- [ACC-flowops-02] Neon（antigravity）额度用完的另外两种表现也要认出来并改派 Sonnet：(a) 终端末尾是 `NOT_FOUND (code 404)` 加 `Error ID`、后面停在输入提示符；(b) worker 拿到任务书后停在输入提示符，worktree 里超过 15 分钟没有任何改动或提交、也没发过 heartbeat。认出后的处置和「Individual quota reached」一样：在原 worktree 改派 Sonnet；(a) 没有恢复时间时，冷却按 1 小时算。不能误判正在跑命令或在思考的 worker。测试用三段终端文本（404 停住、刚拿到任务书就停住、正在跑 npm run ci）断言前两段改派、第三段不动。
- [ACC-touch-01] `scripts/design-check.mjs` 的触控检查宽和高都要量：可点的元素（按钮、链接、带 role=button 的、表单控件）宽、高都不小于 32px，任一边不够就报出页面、选择器和实测尺寸。正文段落里的行内文字链接不算（父元素是 p 或 li 里的连续文字）。测试：30×32 的「取消」链接报错，32×32 的通过，段落里的行内链接不报。闸门改严之后，现有页面里查出来的不达标项要在同一个单里一并修好，`npm run design:check` 照旧全绿。
- [ACC-flowops-03] 验收要省额度（所有者 2026-12-03：验收把 Neon 额度用得太狠）。`bin/orca-flow.mjs` 的 `acceptSpec` 生成的验收任务书改成：(a) 不在本地跑全套 `npm run ci`：用 `gh pr checks` 看该 head 的 GitHub 检查，全绿就是 CI 证据，还没跑完就等，不在本地补跑全套；本地只跑本 PR 改到的文件对应的测试，改了 `docs/design/`、`packages/web/public/` 或 `site/` 时再跑 `npm run design:check`；(b) 只有口径要求看界面时才起服务、开浏览器，而且只看本 PR 改到的页面；只改文档、脚本或后端的 PR 不起服务、不开浏览器；(c) 返工后复验（round ≥ 2）只复验上一轮 FAIL 的条目，以及上一轮判定的 head 之后的改动影响到的条目；上一轮 PASS、相关文件没变的条目沿用上一轮证据，evidence 写「沿用 round N：相关文件未改」。任务书里列出上一轮 FAIL 的条目（从 PR 上最近一条判定 YAML 取，取不到就让验收自己去读 PR 评论）；(d) 只改 `docs/` 的 PR 只核对文字和口径，不跑测试、不起服务。测试：任务书含以上四条；round ≥ 2 时任务书列出上一轮 FAIL 的条目；只改 docs 的 PR 生成文档版的任务书。
- [ACC-flowops-04] 火山换了账号要能马上用上（所有者 11-27 把火山换成企业账号，只改了 `~/.zshrc`；长期运行的流程进程环境里还是旧 key，`bin/dsh-model.sh` 优先用环境变量，于是一直拿旧 key 去探测）。(a) 环境变量和 `~/.zshrc` 里都有非空值、但两者不一样时，以 `~/.zshrc` 为准，并在 stderr 写「环境里的 key 和 ~/.zshrc 不一样，用 ~/.zshrc 的」；显式设成空仍然表示不可用；(b) 探测返回 429、错误码是 `AccountQuotaExceeded` 并带「It will reset at <时间>」时，自动把这个时间写进 `$STATE_DIR/volc-exhausted`（格式照旧），不用协调器手写；(c) 密钥只在内存里用，不打印、不写文件。测试用假 key 和本地假服务覆盖 (a)(b)，原有测试不回退。
- [ACC-flowops-05] 实现和返工不为本机全量测试来回提问（2026-12-03 一天里 #782、#787、#789 等 4 次提问同一件事：本机同时跑着多份全量套件，飞书、制作机、Chrome 启动等无关用例超时）。`.orca-kit/flow-rules.md` 的「## 实现」节写明：任务书里「完成后必须能通过 npm run ci」以 GitHub 上本 PR 的 push 和 pull_request 检查全绿为准；本地只要求跑本单改到的文件对应的测试（改界面再跑 `npm run design:check`）；本机全量里与本单无关的超时或失败不阻塞交付，也不用为此提问，在 PR 里列出文件名即可。
- [ACC-flowops-06] 新会话自动加载的上下文要精简（所有者 2026-12-05）：(a) `AGENTS.md` 只留硬规则——GitHub 身份与禁令、三条架构约束、代码约定、提交规范，设计协议全文放在 `docs/design/DESIGN-PROTOCOL.md`，AGENTS.md 只留一句指向它；(b) 原 AGENTS.md 的每条硬规则（禁止 `gh auth switch`、token 不落盘、不用 `creator-omnikit`、三条架构约束、`transitionPublish()`、静默失败是 P0、移植要写来源）在新版里都还在；(c) 项目级 `.claude/settings.json` 只用 `enabledPlugins` 关掉与本项目无关的插件，不改权限、hooks、环境变量；(d) `npm run design:check` 通过。
- [ACC-flowops-07] 有风险的单排队前先给架构师看（所有者 2026-12-25 同意，人工试一周）。`docs/COORDINATOR.md` §5 写明：(a) 按行为分流的对照表，数据、命令与权限、发布与状态、信任边界、部署与派工权限五类必须先评，普通小修直接走；(b) 评审放在 `s:triage`，通过才排队，没有回复不算通过，已排队或在做的单不追溯；(c) 中途越过「不可动」时先停再评，只评新增部分；(d) 架构师不改状态、不派工、不做验收判定；(e) 等待时间、小修误拦、验收才发现的越界三项怎么记、什么时候汇总。试行期间不改脚本。

### 插件：实测反馈修订（2026-11-29）

设计依据：`docs/design/plugin/FEEDBACK-2026-11-29.md`（修订 `docs/design/plugin/DESIGN.md` 的 §A.4.1、§A.4.4、§A.4.5、§A.6，冲突时以它为准）。所有者 11-29 要求：插件实测反馈需要改的重新设计，交协调器安排。涉及命令、文件、设备的改动照旧带 ACC-arch-09。

**单 A：不认识的字段、发布机没上报、版本号**

- [ACC-plugin-fb-01] 写的一方拒绝不认识的字段：`hifabu work push <清单>`（带不带 `--dry-run` 都算）遇到 schema 里没有的字段时失败，`error.code` 为 `unknown_field`，消息逐个列出字段位置（例如 `cuts[1].platform`），不上传任何文件。测试覆盖顶层、`work`、`cuts[]`、`copy.<平台>`、`target` 各多一个字段。中转和发布机不变：ACC-iface-04 的「多出未知字段照常入库」测试仍然通过。完整版和小程序输出一致。技能的 `errors.md` 写明 `unknown_field` 怎么处理。
- [ACC-plugin-fb-02] 发布机立即上报：发布机启动时、登录 Hifabu 账号后、账号组或组内账号增删改名后，10 秒内向中转上报一次账号组快照，不等下一轮定时拉取。测试用本地假中转：新建一个账号组后 10 秒内，`GET /v1/group-snapshot` 能读到它。上报的字段白名单不变（ACC-iface-06）。
- [ACC-plugin-fb-03] **（12-24 改：先按 ACC-direct-10 ① 依次取，连缓存也没有时才算「拿不到快照」，再按本条给原因；其余不变）** 没上报时说清原因：`hifabu group list --json` 在拿不到快照时，除 `groups: []`、`reportedAt: null` 外，带上 `reason`（`no_publisher`、`publisher_outdated`、`service_outdated` 三种之一）和人话的 `nextStep`；上报过但没有组时 `reason` 为 `no_groups`。中转是旧版（读快照的接口返回 404，或 `ping` 里没有声明 `group-snapshot`）时 `reason` 必须是 `service_outdated`，`nextStep` 说服务端还没更新完、稍后再试，不出现「更新发布机」。不带 `--json` 时打印同样的人话。测试用本地假中转分别造出这四种情况。
- [ACC-plugin-fb-04] 技能不向用户要组名：`SKILL.md` 和 `references/` 里没有任何让 Claude 向用户索要组名的指示。离线评测：项目没有记住的组、发布机没上报时，说「把 17 期交给发布机」，Claude 不提问组名、不建清单、不上传，回复里有 `nextStep` 的内容，并说明发布机连上后再说一次即可；随后让假中转有了快照，再说一次，交付完成。项目已有记住的组时，照常交付并说明没法确认组在不在。（12-02 注：「没记住组时不提问组名」这部分已被 ACC-plugin-flow-02 取代，项目没记住组又读不到时可以问一次；其余照旧。）
- [ACC-plugin-fb-05] 版本号不手写：清单没有 `from` 时，`hifabu work push` 自己填上 `from.client`，值是 `hifabu-plugin/` 加当前插件版本；测试断言它等于 `plugin.json` 的 `version`。`plugins/hifabu/skills/` 下任何文件里都不出现 `hifabu-plugin/` 后面跟数字的写法（测试扫描）。示例清单去掉 `from`。

**单 B：每支成片的语言和去向**

- [ACC-plugin-fb-06] 接口加字段：`schemas/delivery-v1.json` 和 `docs/delivery-interface.md` 加上可选的 `cuts[].language`、`cuts[].platforms`（平台键枚举，至少一项，不重复）。一期有多支成片时每支必须有互不相同的 `title`。测试用 schema 校验本文 §1.2 的示例通过；`platforms` 为空数组、有重复、有不认识的平台名、多支成片缺 `title` 或重名，各自被拒。`schema` 仍是 `hifabu.delivery/1`，不用这两个字段的旧清单行为不变。
- [ACC-plugin-fb-07] 预览只查要发的平台：写了 `platforms` 的成片，`hifabu work push --dry-run` 只按这几个平台检查文案限制。测试：英文成片标题 72 字、`platforms: ["youtube"]`，组里有小红书账号，预览不报小红书标题超长；去掉 `platforms` 后照旧报。预览的 `--json` 结果里每支成片带 `language` 和 `platforms`。完整版和小程序输出一致。
- [ACC-plugin-fb-08] 组里没有的平台在上传前拦住：`platforms` 里有目标组没有账号的平台时，预览和正式交付都失败，`error.code` 为 `platform_not_in_group`，消息写明是哪支成片、哪个平台、组里现在有哪些平台，不上传任何文件。
- [ACC-plugin-fb-09] 发布机按去向生成平台稿：入库时，写了 `platforms` 的成片只给组里这些平台的账号生成平台稿，这个组的发布方案对这支成片不生效；没写的成片照旧按发布方案。写了 `cuts[].language` 的成片按这个语言入库。平台稿一律待确认。测试：一期四支成片各写不同的 `platforms`，入库后每支的平台稿正好是它写的那几个平台，没有多出来的。回报里按成片列出这支要发的平台（`platforms`）和这次交完还在等确认的平台（`pending`，见 ACC-plugin-fb-19），制作机 `hifabu delivery show` 看得到。
- [ACC-plugin-fb-10] 再交时去向变了：同一个 `work.key` 再交，某支成片的 `platforms` 变了，还没确认的平台稿按新去向增删；已确认排期的和已发布的平台稿内容和状态都不变，回报里写明哪些没动。
- [ACC-plugin-fb-11] 旧发布机挡在上传前：发布机每次来取时声明 `features: ["cut-targets"]`，中转记录，`GET /v1/ping` 和账号组快照里读得到。清单用了 `cuts[].platforms` 或 `cuts[].language`，而发布机没有声明（含从没上报过）时，预览和正式交付都失败，`error.code` 为 `publisher_outdated`，消息让用户到发布机上更新 Hifabu，不上传任何文件。中转在 `ping` 里声明自己的能力；中转没有声明 `cut-targets` 时，错误码改为 `service_outdated`，消息说服务端还没更新完、稍后再试，不让用户去更新发布机。清单没用这两个字段时不受影响。技能的 `errors.md` 写明 `publisher_outdated` 和 `service_outdated` 各怎么处理。
- [ACC-plugin-fb-12] 项目约定记住每一版的去向：`.hifabu/project.json` 支持可选的 `variants[{name, match, language?, platforms?}]`，里面只有平台名，没有账号组、账号和令牌。离线评测用一个每期四版的假项目：第一次交付时，版本和去向与项目约定在同一次确认里给出，总提问不超过 2 个；确认后写入；清单里四支成片各带对应的 `title`、`language`、`platforms`；回复里有「哪一版 → 哪些平台」的对照。第二次交付 0 个提问。没有 `variants` 的三个旧假项目（ACC-plugin-v2-03）评测结果不变。
- [ACC-plugin-fb-13] 版本与说明：插件升版本，CHANGELOG 写明这两张单的改动；`hifabu.com/plugin` 的版本号和 sha256 跟着更新。发布机的更新记录写明支持按成片指定平台。

**单 D：重交只改文案时不重传视频**（2026-11-29 补，设计依据同上 §5）

- [ACC-plugin-fb-14] 发布机不重复下载：发布机取投递时，对清单里的每个文件先在本机找 sha256 和大小都相同的文件（之前投递的收件目录、这个作品当前使用的素材）。找到后重新计算 sha256，一致就直接使用（硬链接或复制），不向中转请求这个文件；不一致就照常下载。测试用本地假中转：同一个 `work.key` 连交两次，第二次只改一个平台的标题，第二次投递期间中转没有收到任何下载文件的请求，入库后文案是新的、视频文件可播放。再测本机那份文件被改坏的情况：照常下载，入库正确。
- [ACC-plugin-fb-15] 制作机如实报告传输量：`hifabu work push`（带不带 `--dry-run`）的 `--json` 结果里，`files[]` 每项带 `upload`（布尔，这次要不要上传）；`bytes` 和 `etaSeconds` 只算要上传的文件，另给 `totalBytes`。中转已经有的文件不上传（现有行为，补测试）。全部文件都不用上传时，不带 `--json` 的输出写「这次只更新文案，不用重传视频」，`etaSeconds` 不超过 10。完整版和小程序输出一致。
- [ACC-plugin-fb-16] 进度和技能跟着说实话：`hifabu delivery show` 在发布机不需要下载任何文件时，不出现下载进度和「还要约 N 分钟」。技能的 `status.md` 写明：再交只改了文案时，告诉用户这次不重传视频；不要建议用户为了省时间去掉清单里的文件。清单格式不变，不新增「只带文案」的写法。

**入库只动这次交的成片**（2026-11-29 补，设计依据同上 §6）

- [ACC-plugin-fb-17] 入库只处理清单里的成片：中转来的 v1 投递入库后，只对这次清单里出现的成片生成或更新平台稿。测试：作品已有 4 支成片，同一个 `work.key` 只再交其中 1 支（`title` 相同），入库前后另外 3 支成片的平台稿数量、内容和状态都不变；被再交的那一支，已有的平台稿不重复，新可用的账号补出一条。
- [ACC-plugin-fb-18] 回报只说这次的变化：投递回报的 `summary` 里，平台稿分成 `created`（这次新生成）、`updated`（这次更新了内容）、`kept`（已确认或已发出、保留不动）三组，只包含这次清单里的成片；`message` 分别说出新增和更新的条数，以及这次交的成片一共有几条等确认。没在这次清单里的成片不出现在回报里。制作机 `hifabu delivery show` 原样展示。测试沿用 fb-17 的场景：回报里 `created` 正好是新补出的那一条。
- 补充（2026-11-30，`docs/design/plugin/FEEDBACK-2026-11-30-addendum.md`）：
- [ACC-plugin-fb-19] 投递回报的 `summary.cuts[]`：`platforms` 等于清单里这支的 `cuts[].platforms`（没写时等于按发布方案算出的平台），和 `--dry-run` 回显的一致；另有 `pending` 列出这次交完后还在等确认的平台。测试：一支成片写了 `["xiaohongshu","douyin"]`，两条平台稿都已确认后再交一次，回报里这支的 `platforms` 是 `["xiaohongshu","douyin"]`，`pending` 是 `[]`，`kept` 里有这两条；`hifabu delivery show` 显示「这支要发的平台都已经确认或发出了」。

### 确认成片：缺稿可见与现在发（2026-11-29）

设计依据：`docs/design/CONFIRM-2026-11-29.md`。所有者 11-29 在发布机确认页反馈「我小红书登陆了为啥不展示在这里」「我想现在发，感觉操作很复杂啊，也发不出去」。ACC-confirm-fb-07 取代 ACC-v3-time-05、ACC-v3-time-08 中关于底栏开关和按钮文字的部分。

- [ACC-confirm-fb-01] 文案超限和账号不可用不再挡住生成：入库（`plan.apply`，含中转来的投递）时，标题、正文或话题超过平台限制，或者账号处于没登录、登录过期等不可用状态，平台稿照常生成，状态为待确认。测试：标题 25 字、没有小红书单独标题的成片入库，小红书平台稿存在；小红书账号未登录时入库，小红书平台稿存在。没有适配器、平台不支持这种成片、账号近期排满，这三种仍不生成，并给出原因。
- [ACC-confirm-fb-02] 问题现算、不入库：成片的读取结果里，每条待确认平台稿带 `blockers` 数组，每项有 `code`（`copy_too_long`、`account_logged_out`、`account_expired` 等）、人话 `message`（带具体数字，如「标题 25 字，小红书最多 20 字」）和 `nextStep`。测试：把标题改到 20 字以内后再读，`blockers` 为空；账号登录后再读，`blockers` 为空。库里没有新增状态，状态迁移照旧走 `transitionPublish()`。
- [ACC-confirm-fb-03] 有问题的不能确认，也不静默：对带 `blockers` 的平台稿执行 `publish approve`（按成片或按单条，带不带 `--now`），这一条不发、不排期，留在待确认，返回结果里写明是哪个平台、什么原因、下一步；同一支成片里没问题的平台稿照常确认。（12-26 改）但带 `seen` 确认时，原来能确认的稿在用户看过后才被阻断的，整批不确认，见 ACC-user-time-02。用户查看时已经被阻断、没有纳入确认集合的稿不影响其他稿。测试覆盖命令行、HTTP 和飞书卡片按钮三条路。
- [ACC-confirm-fb-04] 缺稿看得见：成片的读取结果里带 `missing`，列出这个组里按发布方案该发、但没有平台稿的账号，每项有平台、账号名、原因和 `canApply`。成片面板在平台稿列表下面逐行显示。`canApply` 为真的行有「补上」按钮，点了调用 `plan apply --cut <成片> --accounts <账号>`，成功后这一行变成平台稿行。测试：用旧规则造一支缺小红书稿的成片，面板显示「小红书 · 入库时没生成」和「补上」，点完后小红书平台稿出现。
- [ACC-confirm-fb-05] 面板上问题写在行上：带 `blockers` 的平台稿行，时间格显示问题和动作。文案超限的动作是「改短」，点了打开这个平台的编辑并把焦点放在超限的字段；账号问题的动作是「去登录」或「重新登录」，到系统页对应账号。改好保存后，不刷新页面这一行就恢复成正常行。TikTok 官方接口的单独确认块里同样显示问题，问题没解决时「现在发」「按时间发」按钮不可点。
- [ACC-confirm-fb-06] 确认条数只算能确认的：底栏按钮上的条数不含带 `blockers` 的平台稿；有平台稿被排除时，按钮上方有一句说明是哪个平台、还差什么。全部都有问题时按钮不可点。没有问题也没有缺稿时，面板上不出现任何新增的说明文字。
- [ACC-confirm-fb-07] （12-26 改：没人定过时间的稿点「按时间发」先选时间，见 ACC-user-time-02；定过时间的仍是点一次）去掉开关，两个按钮：成片面板底栏不再有「预约发 | 现在发」开关。底栏依次是「这支先不发」、次按钮「按时间发」、主按钮「现在发这 N 条」；只有一条时不带条数。点「现在发这 N 条」一次就确认并开始发，点「按时间发」一次就按各行显示的时间确认。本条取代 ACC-v3-time-05 和 ACC-v3-time-08 中关于底栏开关和按钮文字的部分，那两条里「不存在一批里混着发」「编辑里只改时间」仍然有效。ACC-v3-time-07 里「现在发还是按时间发，在确认时选；这里只改时间」这句保留。
- [ACC-confirm-fb-08] （12-26 改：没人定过时间的稿点「按这个时间发」先选时间，见 ACC-user-time-02；定过时间的仍是点一次）现在发不了要留在行上：点「现在发」后被平台规则、出口位置或账号状态挡住的平台稿，留在待确认，这一行的时间格写「现在发不了：」加原因和最近能发的时间，后面跟「按这个时间发」。原因在刷新页面后仍然在，直到这一条被确认或改了时间。测试：小红书当天已发 1 条时点现在发，行上有原因和最近时间；点「按这个时间发」后按该时间确认成功。
- [ACC-confirm-fb-11] 等确认的稿不占时段：`publish approve`（现在发和按时间发都算）检查最小间隔和每日上限时，只计入已确认排期、正在发和已发出的平台稿，不计入待确认的。测试：同一个 B 站账号上有两条待确认的稿，建议时间相隔不到 10 分钟，对其中一条点现在发，发得出去。入库时排建议时间仍然把待确认的稿算进去：同一账号同时入库的两条稿，建议时间相隔不小于平台最小间隔。
- [ACC-confirm-fb-12] 被挡住时说清是哪一条：因为最小间隔或每日上限发不了时，原因里写出挡住它的那条平台稿的作品名、成片名、状态和时间（例如「这个 B 站账号今天 03:46 刚发了《作品名》的中文横屏，要隔 10 分钟。最早今天 04:16」），不出现「那条」这种指不清的说法。命令行和接口的返回里带上那条平台稿的 id、作品名和成片名；面板上名字可以点，跳到那支成片。作品名超过 20 个字时截断。
- [ACC-confirm-fb-09] 飞书确认卡片一致：卡片上带 `blockers` 的平台稿写出原因，不算进按钮能带上的条数；缺稿的平台列出原因。卡片按钮和面板走同一条命令。
- [ACC-confirm-fb-10] 设计闸门：改动涉及的页面通过 `npm run design:check`；手机宽度下底栏两个按钮不横向溢出，触控目标不小于 32px。
- [ACC-confirm-fb-13] 投递回报跟着变：中转来的投递入库后，回报的 `drafts` 包含带 `blockers` 的平台稿，每条带原因；`message` 分开说能确认的条数和要先处理的平台（例如「到了。8 条等你确认；小红书、TikTok、YouTube 要先在发布机重新登录，共 12 条。」）。回报里的问题和 `rejected` 按「账号 + 原因」合并成一项，带上涉及的成片数，同一个账号的同一个原因不重复出现。发布机上的通知（含飞书）同样合并。测试：3 个登录过期的账号、4 支成片入库，回报里这类问题正好 3 项。用户在发布机重新登录后，不用重新交付，原来的平台稿就能确认。
- [ACC-confirm-fb-14] 预览提前提醒账号要重新登录：账号组快照的 `accounts[]` 每项加 `state`，只有 `ok` 和 `needs_login` 两个取值；字段白名单测试相应更新，仍然不含凭据、cookie、token、账号 id（ACC-iface-06）。`hifabu work push --dry-run` 在目标组（写了 `platforms` 时只看这些平台）有 `needs_login` 的账号时，`warnings` 里有一条 `account_needs_login`，写明平台和账号显示名，并说明稿子会照常生成、要先在发布机重新登录才能发；不影响 `ok`，不挡正式交付。旧发布机的快照没有 `state` 时不提醒、不报错。隐私政策（`site/privacy/index.html`）账号组同步那一句中英文都补上「以及账号是否需要重新登录」。

### 发布机下载与正式发版（2026-11-26）

设计依据：`docs/design/download/DESIGN.md`。所有者 11-26 定（原话「按照你的建议来」）：
- 测试期用锁定版本的一行安装脚本，不出未签名的 .pkg；
- 在 hifabu.com 镜像 Node、biliup、lark-cli，sha256 以上游为准；
- 所有者的发布机改为跟正式发版走，不再跟 main；
- 新的更新逻辑上线前，发布机先关掉自动更新。

本节取代 ACC-update-02、ACC-update-03 中「比较 main 最新提交」「从 GitHub main 下载」的写法，以及 ACC-install-01 中「从 GitHub main `curl | bash`」的写法；空闲判断、自检、退回仍按原口径。凡是改到命令、文件、服务、更新的单，都要附 ACC-arch-09。

- [ACC-release-01] P1 发布脚本与版本清单：`deploy/hifabu/publish-release.mjs` 加 `schemas/release-v1.json`，`docs/deploy-cloud.md` 新增「发版」一节。要求：
  - 同一个 tag 打两次包，程序包 sha256 相同；
  - 程序包按白名单装文件，体积小于 5MB；
  - 工作区不干净或不在 tag 上时拒绝运行；
  - `--dry-run` 不连网，列出文件和 sha256；
  - 已存在的版本文件，内容不同时拒绝覆盖，文件只增不改，`latest.json` 最后原子替换；
  - 上游文件（Node、biliup、lark-cli）的 sha256 与上游校验和一致，才写进清单和镜像；
  - 核对 biliup-rs、lark-cli 的许可证是否允许再分发，不允许的只记上游地址、不镜像，结论写进 PR。
- [ACC-release-02] P2 安装脚本改为「锁定清单，只装核心」：`hifabu.com/download/<版本>/install.sh` 写死所有文件的 sha256。要求：
  - 在全新的临时 HOME 里，用本地假下载源安装，装完只有 Node 和程序，没有 biliup、lark-cli；
  - 任何一个文件 sha256 不符就停下，说明是哪个文件，不留下半截安装；
  - 注册后台服务前，先打印服务名、它做什么、日志在哪；
  - 在已有安装上升级（带 biliup、lark-cli 和数据），数据和组件都保留，版本按清单；
  - 在 macOS 14、15 真机上各装一次，没有被 Gatekeeper 拦截，结果写进 PR；
  - 从 main 上旧的 install.sh 地址运行，装到的是 `latest.json` 指定的版本；
  - 模拟旧更新程序（`VERSEKIT_UPDATE=1` 加 `VERSEKIT_APP_URL=file://…`）调用 main 上的 install.sh，升级后 `app.prev` 还在，旧更新程序的自检和退回照常可用。
- [ACC-release-03] P3 自动更新跟着发版走：`update.mjs` 改为读 `https://hifabu.com/download/latest.json`。要求：
  - 下载的 install.sh 的 sha256 对不上时不升级，并留事件；
  - 空闲判断、自检、退回保持不变，沿用 ACC-update-03、ACC-update-04 的测试；
  - 系统页显示这个版本的 CHANGELOG；
  - 请求里不带任何个人信息；
  - 没有「跟 main 走」的配置项。
- [ACC-release-04] P4 组件用到时才装：在 `commands.mjs` 新增 `component.list`、`component.install`、`component.remove`。要求：
  - 没装 biliup 时，添加 B 站账号会先出现「安装并继续」这一步，装完直接进入扫码；接飞书同理；
  - 下载按清单校验，sha256 不符就不装；
  - biliup 被删后，到点要发 B 站时，这一条进入「出了问题」，带 `error_code: component_missing` 和事件，不能静默跳过；
  - 已经装好的组件不动；
  - 网页上不出现命令行；
  - 三端一致测试覆盖这几条新命令。
- [ACC-release-05] P5 下载页 `hifabu.com/download`：要求：
  - 版本号、大小、sha256 都取自清单，不手写；
  - 设计稿 §3.1 的 9 块内容都有，第一块讲「发布机要和发布用的手机在同一个网络」；
  - 浅色、深色、手机宽度三种截图，都没有横向溢出；
  - 「先校验再运行」的三行命令在真机上跑通；
  - 页面上不出现 VerseKit 和 vk；
  - 页头导航、首页、「我的 Hifabu」都能链到这一页。
- [ACC-release-06] P6 第一个正式版本，以及所有者那台机器的升级：发布 `0.3.0`。要求：
  - 先演练：在临时 HOME 里用真机数据的副本，从所有者机器当前的版本模拟点「现在更新」升级到 0.3.0，前后账号数、作品数、排期数、登录状态文件都一致；
  - 所有者在系统页点一次「现在更新」，协调器陪同，挑接下来 1 小时内没有要发的时段；升级后系统页显示 0.3.0，后台服务只剩 `com.hifabu.daemon`；
  - 升级后 24 小时内，到点的发布照常执行；
  - 核对通过后再打开自动更新，之后只装 `latest.json` 指定的版本。
- [ACC-release-07] 下载中途断了也能装上。2026-11-27 协调器在本机演练时，从 hifabu.com 下载 58MB 的 Node，连着几次在半路断开（curl 报错 92 `HTTP/2 stream was not closed cleanly`、35），安装直接失败。安装脚本虽然写了 `--retry 2`，但 curl 只对超时和 5xx 重试，这几种中断不会重试。要求：
  - 安装脚本的 `fetch()` 对任何下载失败都重试，至少 5 次，每次间隔几秒（`--retry 5 --retry-all-errors --retry-delay 2`）。重试时从断开的地方接着下（`-C -`），不从头再来。全部重试都失败，才按原来的样子报 `下载失败`。
  - 重试接上的文件照样要校验 SHA-256，校验不过就删掉重下，不能装半截的文件。
  - 组件按需安装（biliup、lark-cli）以及自动更新下载新版本的地方，有自己的下载代码的，也照这条处理。
  - 测试：起一个本机 HTTP 服务，第一次请求传到一半就主动断开，第二次正常传完。安装脚本的下载最后要成功，校验也要通过；一直断开的情况下，要报 `下载失败`，并且不留下半截的文件。

### 改名 Hifabu（2026-11-26）

所有者定：产品名改为 Hifabu，遗留的 versekit、vk 命令都改成 hifabu 体系。GitHub 仓库 `versekit-labs/versekit` 和 Orca 流程（orca-flow、worktree 路径、协调器脚本）这次不改（GitHub 仓库 2026-12-26 另定要迁，见 ACC-brand-10、11；Orca 流程仍不改）。计划见 `docs/design/RENAME-HIFABU.md`，分 R1–R8 八步串行做。

- [ACC-brand-01] `npm run check:brand`（脚本 `scripts/ci/check-brand.mjs`）扫描仓库里所有已跟踪的文本文件，找出 `versekit`（不分大小写）、`VERSEKIT_`、`VK_`，以及作为独立命令出现的 `vk`（单词边界：命令行开头、反引号里、`npm run vk`；`vkey` 这类词里的 vk 不算）。输出按类别分组统计（用户看得见的字、命令、环境变量、本机路径、内部名字、服务器、其他），每类给出数量和前几处的 `文件:行号`，最后给总数。本单是报告模式：发现残留也以 0 退出，`npm run check` 接入它，但不因为它失败。加 `--strict` 时，白名单以外只要有残留就以 1 退出（留给 R8 用），测试要覆盖这两种模式。
- [ACC-brand-02] 白名单是显式文件 `scripts/ci/brand-allowlist.txt`，每条写明路径或匹配规则、理由类别（协议常量 / 仓库地址 / Orca 流程 / 历史文档 / 迁移代码 / 白名单本身）和一句话理由。没写理由的条目，脚本在任何模式下都报错。首批白名单至少包括：中转令牌 audience `versekit-relay` 等线上协议常量、`github.com/versekit-labs/versekit` 仓库地址、`bin/orca-flow.mjs` 和 `.orca-kit/` 等 Orca 流程文件、标注日期的历史文档。测试要能证明：命中白名单的不计入残留；没写理由的条目会报错。
- [ACC-brand-03] R2 用户看得见的字改为 Hifabu：本地控制台每一页的 `<title>` 和侧栏、飞书卡片、中转和投递状态的文案（比如「打开那台电脑上的 Hifabu」）、CLI 的人话输出和错误信息、`site/`、`docs/design` 里现行的设计稿和 `.impeccable` 任务书，都不再出现 VerseKit 或 versekit 字样。浅色和深色各截一张主要页面的图，附在 PR 里；`npm run design:check` 通过。命令名、环境变量、本机路径、内部包名不在本单范围内。改完后，`check:brand` 报告里「用户看得见的字」这一类归零。
- [ACC-brand-04] R3 命令改名为 `hifabu`：`package.json` 的 bin 和 scripts（`npm run hifabu -- …`）、`commands.mjs` 每条 `cli.usage`、AGENTS.md §5、技能和文档里的命令示例、`install.sh` 都改成 `hifabu`。子命令和参数不变。`vk` 作为别名保留两个小版本：照常可用，每次在 stderr 提示一句「vk 已改名为 hifabu」，stdout 和退出码与 `hifabu` 完全一致。测试要覆盖三点：`hifabu --help` 和 `vk --help` 列出的命令集合相同；完整版 `hifabu` 接受 `--data <目录>` 参数并忽略它（和插件小程序的调用方式兼容，见 RENAME §2.1）；三端一致测试仍然通过。
- [ACC-brand-05] R4 环境变量改名：所有 `VERSEKIT_*` 和 `VK_*` 改为 `HIFABU_*`（例如 `VK_HOME` 改为 `HIFABU_HOME`）。只设旧名时照样生效，并在 stderr 提示一次；新旧都设时用新名。测试改用新名，另外加一组测试专门覆盖旧名后备。本机数据目录的默认值不变，仍是 `~/.versekit`、`~/.config/versekit`、`~/.local/state/versekit`。
- [ACC-brand-06] R5 后台服务改名，数据目录不动：后台服务从 `com.versekit.daemon` 改为 `com.hifabu.daemon`（Linux 的 systemd user 单元同理）。更新时先注册并启动新服务，确认它健康后再卸载旧服务。更新完成后只剩新服务；新服务读的仍是原来的数据目录，更新前后账号数、作品数、各平台登录状态都一致。更新中途任何一步失败，旧服务照常运行，并写明原因。先在临时 HOME 里测完，PR 里附上记录；所有者在自己那台发布机上点更新，作为最后一道验收。
- [ACC-brand-07] R6 内部名字：根包名改为 `hifabu`，`@versekit-app/*` 改为 `@hifabu/*`，`vk.mjs` 等文件改名，`.claude/skills/versekit-ingest` 改为 `hifabu-ingest`，品牌图标改名，代码注释里的产品名一并改掉。`npm test` 全绿，`check:brand` 报告里「内部名字」这一类归零。
- [ACC-brand-08] R7 服务器：volc1 和 seoul 上的 systemd 单元、数据目录、`/opt` 目录、Caddy 片段，以及 `deploy/` 下的脚本和文档，都改成 hifabu 的名字。数据目录用 `mv`，旧路径留一个符号链接，保留一周。仓库里要有切换脚本和回滚脚本，并且支持 `--dry-run`。切换由协调器在部署窗口执行：切换前后，中转上的投递数和 blob 数一致；0.1.0 插件和旧版发布机切换后照常能拉取（协议常量没改）；同机的其他服务（assurelane 等）不受影响。
- [ACC-brand-09] R8 闸门改为拦截：`npm run check` 改用 `check:brand --strict`。白名单以外的残留为 0；新增任何一处 `versekit`、`VERSEKIT_`、`VK_` 或独立的 `vk` 命令，CI 都会失败（测试里用一个故意写入的样例来证明）。本机数据路径和飞书 profile `versekit` 这一条白名单，理由写「暂不迁移，待发布机新安装器」。
- [ACC-brand-10] GitHub 仓库从 `versekit-labs/versekit` 转移到 `hifabu/hifabu`（所有者 2026-12-26 同意，并知道旧地址可能永久停用、转移后只能在新地址上修）。由协调器执行，每步的结果记在单子里，不计 pass/fail。① 转移前：目标仓库不存在；各机器的派工项目名固定为 `versekit`，手动跑一轮和重启后都认得原来的 Run；`watch` 已停，没有在途的派工、验收、合并和发版；记下仓库 ID、各分支和 tag 的提交、打开的 PR、issue 数、标签、权限、ruleset 全文和 Actions 设置。② 只转移一次，同时改名。转移后逐项与记录核对，仓库 ID 不变；ruleset 与记录一致并且处于生效状态之前，不合并任何 PR，也不直接推送 `main`。还要查 `main` 上实际生效的规则和 Actions 权限（含组织一级的限制），并用一个 PR 证明 GitHub 强制的 4 项检查和 `agentctl` 合并闸门要求的 6 项检查都会跑、都拦得住。③ 逐项实测并记录旧地址和新地址：网页、clone、raw 安装脚本、tag 链接、插件市场的新装和更新。不预设旧地址会跳转；哪一项不通，就写明并给出替代办法：安装命令改用 hifabu.com 的地址，插件市场写明怎么移除旧登记、重新登记新地址。用旧地址登记过插件市场的老用户，要实测一次能更新到新版本，或按替代办法能更新。hifabu.com 上的安装、应用更新和插件市场在转移前后都要能用。④ 各机器的 `origin` 和本机工具改到新地址；新地址能推分支、跑 CI、经闸门合并。⑤ 最后才恢复 `watch`：只有一个进程，认得原来的 Run，没有重复派工。⑥ 转移前出问题就取消；转移后出问题在新地址上修，不把仓库转回去。旧组织保留，不删除、不改名，也不在旧地址新建同名仓库。
- [ACC-brand-11] 仓库内的 GitHub 地址改为 `hifabu/hifabu`，在 ACC-brand-10 ② 完成后做。① 现行内容里的旧地址全部改掉：README、AGENTS.md、PRODUCT.md、计划和现行设计文档、插件清单和说明、插件版本脚本、下载页、插件页和条款页的源码链接，以及对应的测试。② 不改的只有：标注日期的历史文档、ADR、旧版本的更新记录、带提交号或旧 tag 的永久链接、测试里的示例数据，每一处在白名单里写明理由；白名单里不再有放行现行旧地址的规则。③ 插件升一个补丁版本，清单、锁文件、更新记录和源码 tag 链接一致，`checkVersion()` 通过。④ 测试：下载页和插件页的生成结果里源码链接是新地址；在隔离的测试夹具里，往现行文件写入一处旧地址，`check:brand --strict` 以 1 退出并指出这一处；同样的地址放在白名单里的历史文档中则通过。

### 部署（2026-11-25）

- [ACC-deploy-cloud-01] seoul-vps 上的账号服务部署材料放在 `deploy/hifabu/`：
  - systemd 单元以非 root 用户运行 `packages/cloud`，只监听 `127.0.0.1`；
  - nginx 片段加在现有的 `hifabu.conf` 里，把 `/login`、`/login/google/callback`、`/account`、`/admin`、`/link`、`/.well-known/hifabu-machine-key.pem` 和账号服务的接口转给它，其余路径照旧由 `/var/www/hifabu` 提供静态页；
  - 不新增公网监听，不改 assurelane 的配置；
  - 配置模板列出全部 `HIFABU_*` 配置项（`HIFABU_GOOGLE_CLIENT_ID` 预填 `877087769526-u44jrpc2fie2p3meh6s6b2oto8cuqrv0.apps.googleusercontent.com`），环境文件权限 600；
  - 签名私钥第一次部署时在服务器上生成（权限 600），以后不重新生成。
- [ACC-deploy-cloud-02] `deploy/hifabu/deploy.sh` 能重复执行：
  - `--dry-run` 列出要写的文件和要执行的命令，不连网；
  - Google 客户端密钥只能在服务器上交互输入（不回显），不能出现在命令行参数、仓库或日志里；已经存过的，再部署时不再询问；
  - 部署后自检：`nginx -t` 通过，assurelane.ai 和 hifabu.com 首页都是 200，`/.well-known/hifabu-machine-key.pem` 能取到公钥，`/login` 能跳转到 accounts.google.com，并且回调地址是 `https://hifabu.com/login/google/callback`。
- [ACC-deploy-cloud-03] volc1 上的中转配置加上 Hifabu 的机器公钥和控制端凭据（`deploy/volc1` 与 `docs/deploy-relay.md`），旧的固定令牌照常可用；`docs/deploy-cloud.md` 写明部署日顺序：账号服务 → 中转 → 所有者的制作机和发布机在系统页登录 → 核对传片 → 再决定什么时候关掉旧令牌。每一步都写明怎么回退。

### 关中转之前，和账号库的备份与限额（2026-12-24）

所有者 12-24 同意关掉中转（制作机和发布机已能直接交付，连不上就在制作机排队）。顺序：ACC-cloud-11 上线并在线上验证 → 核实没有还在走中转的机器和没取走的成片，有就先告诉所有者 → 停之前告诉所有者 → 账号服务不再下发中转地址，再停 volc1 上的服务。停服务由协调器做，不派 worker。volc1 上的数据和配置先留着，删除要另外问所有者。`packages/relay` 不能删，发布机直接收件还在用。

- [ACC-cloud-11] 删账号不依赖中转（现状：删账号先要中转确认，中转没配置或连不上就返回 502，账号删不掉；中转一关，隐私页承诺的删除就做不到）。① 账号服务没有配置中转地址（`HIFABU_RELAY_URL` 为空或没写）时，照常启动；网页和 CLI 都能删账号，账号库里的身份、会话、机器、收件信息、样本和同步的作品数据全部删掉。② 仍配置着中转时，先让中转删；中转明确说「正在传片」仍返回 409、账号保留；中转连不上、超时或出错时不再挡住删除，账号照删。③ 中转没有确认删除的（②的出错，和①的没配置），记一条「旧传片服务器待清理」：只有随机账号 id 和删除时间，没有邮箱、名字。它存在单独的文件里，不在账号库里，恢复旧的账号库备份时不会丢。管理页显示还有几条、最早一条是哪天，超过 20 天的用警告色；CLI 能列出，人工清完后能逐条标记完成。④ 没有配置中转时，签出的机器令牌里「能用传片」为假；「我的 Hifabu」、系统页、管理页不显示传片用量和开通开关，也不报「暂时查不到传片用量」；制作机走直接交付或排队，发布机不留中转的旧提醒。⑤ `docs/deploy-relay.md` 写明关停步骤（按本节顺序）、怎么恢复、怎么按待清理名单在 volc1 上删目录；`cloud.env.example` 注明这一项可以留空。⑥ 隐私页中英文与实际一致：删除账号后，旧传片服务器上的文件 30 天内删掉。测试：没配置、连不上、返回 5xx、返回 409、正常确认五种情况各一条：返回 409 时核对账号和它的数据都还在，也没有新增待清理；其余四种核对账号库、作品数据、样本里都没有这个账号的行；没配置中转时登录、刷新令牌、「我的 Hifabu」、管理页正常；重复删除不报错、待清理不重复。
- [ACC-cloud-12] 账号库自动备份（现状：seoul-vps 上没有任何备份，库坏了所有人的登录和机器都没了）。① 每天自动备份一次账号库 `control.db` 和作品数据库 `stats.db`，放在服务器本机 `/var/lib/hifabu-cloud` 之外的目录，目录 700、文件 600；每次运行时，年龄达到 13 天加 5 分钟即到期，今天清理，避免等到明天超过 14 天。日备份、恢复前另存的库和故障隔离原件共用同一个到期判断。准点生成的备份第 14 天仍在、第 15 天清理，补跑或手动生成的备份可能第 14 天就清理。只有最近一次成功的日备份到期后仍保留，直到有新的成功备份。从到期开始每天清除其中的已删除账号数据（按 ⑤ 的删除记录，与恢复共用逻辑），清不掉就删掉这份。② 用 SQLite 的在线备份或 `VACUUM INTO`，不直接拷库文件（库是 WAL 模式，直接拷会少最近的数据）；备份时服务不停。③ 每次备份完做 `PRAGMA integrity_check`，不通过不算成功，坏的那份删掉，不顶掉已有的成功备份。④ 失败不能静默：日志写明原因，管理页显示「上次备份」的时间，超过 36 小时没有成功备份用警告色。⑤ 有一条恢复命令，默认先恢复到临时目录并打开检查，确认后才替换；替换前把当前库另存一份，另存的这份按 ① 的到期规则清理。备份之后才删除的账号，恢复后必须再删一遍，不能复活：删除记录（随机账号 id 和时间）存在账号库之外，至少留到不再有早于它的备份或另存的库为止，和 ACC-cloud-11 ③ 共用一份（人工标记「已清理」只影响旧传片服务器那一项，不删这条记录）。⑥ 样本不进备份；签名私钥不进这份备份，文档写明它要单独保管。⑦ `deploy.sh` 安装并启用定时任务，重复执行不重复安装，`--dry-run` 列出来；不碰服务器上别的项目的定时任务。⑧ `docs/deploy-cloud.md` 写明怎么恢复，并写明这是同一台机器上的备份，防误删和库损坏，防不了整台服务器坏掉。⑨ 隐私页中英文写明：删除账号后，备份里的数据最多再留 14 天。测试：库正在写入时备份，恢复出来的数据完整；坏备份不顶掉好的；用假时钟逐日验证准点、提前和延后 35 秒、首日及中途补跑、手动备份、同日两次备份、恢复前另存和连续失败场景，确认已删除账号数据留存不超过删除后 14 天加 5 分钟，准点备份第 14 天仍在；备份后删账号、再连续 15 天备份失败，最后那份成功备份还在，里面没有这个账号；备份后删账号再恢复，这个账号不在。待人工（协调器在 seoul-vps 上做，不计 pass/fail）：部署后跑一次备份，恢复到临时目录，核对两个库的行数。
- [ACC-cloud-13] 样本有上限，并搬出账号库（现状：样本和账号存在同一个 `control.db`，每份最多 2 MiB，份数不限，一个账号就能把磁盘写满，连累所有人登录）。① 样本存进单独的 `samples.db`。升级时自动搬：行数和内容核对一致后，才从账号库删掉旧表；中途断电再启动能接着搬，不丢不重。② 每个账号每天（UTC）最多收 20 份，每个账号最多存 40 MiB，全部账号合计最多 1 GiB；三个数写在一处。同一份重发不重复计数。③ 超限时拒收，不删已有的样本；分别回「今天的样本已经够了，明天再发」「样本存满了，旧的满 30 天会自动清掉，到时再发」「服务器暂时收不了样本，过几天再试」，发布机上原样显示，本地那份保留，可以以后再发。总量满时记一条服务日志，并在管理页显示。④ 样本库写不进、损坏或满了，登录、机器刷新、直接交付都不受影响。⑤ 删账号时样本一起删；保存 30 天自动删照旧。⑥ 隐私页中英文写明样本是什么、只在用户点「发送」后才上传、保存 30 天、删账号时一起删。测试：三种上限各一条；并发上传不会冲过上限；从旧库迁移，含中断后重跑；样本库打不开时登录仍正常；删账号后样本库里没有这个账号的行。

### 第二批

- [ACC-cloud-09] 邮箱验证码登录：验证码 6 位数字，10 分钟有效，输错 5 次作废；按邮箱和按 IP 分别限速；库里只存哈希。发信方式写在配置里（SMTP，或某家发信服务的 HTTP 接口），不引入任何 SDK。登录页的状态包括：验证码已发、码不对、码过期、试太多次。同一个邮箱，用 Google 登录和用验证码登录进的是同一个账号。测试用本地的假发信服务。QQ 邮箱、163 邮箱能不能收到信要实测，列为待人工。

邮箱登录的细则（2026-12-26 补，#1218；与 ACC-cloud-09 有出入以 14 至 22 为准）：

- [ACC-cloud-14] 验证码绑定发起的浏览器和邮箱，成功后立刻作废。同一浏览器重新发码时，这个浏览器的上一个码立刻作废，换了邮箱重发也一样；其他浏览器各自发起的码不受影响；新码没发出去，旧码也不恢复。换浏览器、换邮箱、重复使用、满 10 分钟、已错 5 次，都不能登录。错 5 次只作废这一个码，不锁邮箱，可以重新发，仍受限速约束。并发提交同一个码只有一次成功，错误次数不少计。库、日志和备份里没有验证码明文，日志里没有邮箱；备份里没有验证码记录和限速记录，恢复备份后旧码不能用；删账号时一并删掉这个邮箱的验证码、待完成的登录和能关联到它的限速标识，无法再关联到账号的全站计数可以保留。验证码、待完成的登录和限速记录存在单独的临时库里，库文件和它的 `-wal`、`-shm` 权限都是 600；临时库打不开或写不进时只关掉邮箱登录，不需要额外验证邮箱的 Google 登录和已有会话不受影响。验证码的校验密钥每次启动重新生成，只在内存里；同一时间只允许一个服务实例持有它，启动时先取得独占权，再清理旧验证码、生成密钥，拿不到独占权就不清理、不开放邮箱登录。并发测试、部署预检和维护工具不能触发运行中服务的清理。服务重启后旧码全部失效，限速记录继续有效；限速标识用另一把长期保存的密钥算，不能跟着重启变。长期密钥在首次启用时由部署步骤明确生成，单独保存，权限 600，不进日志、仓库和账号库备份；已启用过之后缺失、权限不对或读不出时，关掉邮箱登录并留日志，不自动重新生成。独占权保持到服务退出，异常退出后新实例能接管。
- [ACC-cloud-15] 发信限速：同一邮箱间隔 60 秒、每小时 5 封、每天 10 封；同一 IP 每小时 20 封；全站每天 300 封，可在配置里调。核对限速：同一 IP 每 10 分钟 30 次。全站另有短时上限，10 分钟 30 封，可在配置里调。每小时、每天、每 10 分钟都是滚动窗口（60 分钟、24 小时、10 分钟），按服务端时间算。数字写在一处，重启不重置。所有发信入口共用这些额度，包括 Google 身份加验邮箱和发给所有者的提示邮件；发信前先原子扣账，没发出去也不立刻退还；同时进行的发信有上限。全站 24 小时用量到 80% 预警，24 小时或 10 分钟额度用完立刻告警，记进服务日志并在管理页用警告色显示，只写用量、阈值和原因，不含邮箱、IP 和验证码；同一个阈值连续超限期间只告警一次，服务重启也不重复；用量降到阈值以下后解除警告，再次达到时重新告警。额度用完时，已发出的码照样能核对，已有会话和不需要额外验证邮箱的 Google 登录照常；不给所有者邮箱开特殊通道。超限返回 429 和 `retryAfter`，不发信；页面按实际剩余时间写还要等多久，不写死。不管这个邮箱有没有账号，返回和页面都一样。用假时钟测边界。
- [ACC-cloud-16] 同一个邮箱先用 Google 后用验证码，或者反过来，都进同一个账号，机器和反馈不变。大小写和首尾空格不影响；不把 Gmail 的点号和 `+` 后缀当成同一个邮箱。非 ASCII 地址、含换行的地址拒绝，不发信；验证码只发到规范化后的地址。两个已有账号不自动合并。
- [ACC-cloud-17] 发信用 SMTP，只走 465 端口的 TLS 并校验证书；测试里允许连本机的假发信服务。发信配置全空时，登录页没有邮箱入口，直接请求接口返回「邮箱登录还没开放」，不需要额外验证邮箱的 Google 登录照常。只填一部分时，部署预检报出缺哪项并停止部署；线上真出现这种情况时只关掉邮箱入口并留日志，不需要额外验证邮箱的 Google 登录照常。发信失败或超时，页面说明没发出去，这个码作废。密码不进命令行、日志、仓库和备份。
- [ACC-cloud-18] 从接入页来的用户，发码、填错、重发每一步都带着接入码，登录后回到同一台机器的接入页。登录页每个状态都是服务端返回的页面，不需要脚本，390 宽度下没有横向滚动。旧版账号库升级后，账号、机器和普通用户的有效会话不变，所有者的会话按 ACC-cloud-20 处理；`user_version` 仍是 1，按 ACC-cloud-20 清理后，回退到上一版仍能启动。
- [ACC-cloud-19] 还没绑定过的 Google 身份，不管是第一次建账号还是并入已有账号，都要看邮箱归属：Gmail，或令牌已验签、`email_verified` 为真且带有效 `hd` 的 Workspace 身份，直接继续；其他 Google 身份要先用邮箱验证码验一次当前邮箱。发信没配置、配置有误或暂时不可用时，拒绝这次登录并写明需要验证邮箱。验证通过之前，账号、身份、会话都不新增。这次加验绑定原来的浏览器、原来的邮箱和原来的 Google `subject`，不能拿普通邮箱登录的验证结果代替。已有账号和还没有账号的失败提示一样。邮箱登录上线之前，需要加验的首次 Google 登录直接拒绝，不临时放行。所有者邮箱首次绑定 Google 身份时，如果属于要加验的第三方 Google 身份，不自动并入，由所有者另行核实。没被隔离的已绑定 Google 身份仍按 `(provider, subject)` 识别，邮箱变了也不迁移账号；退回期间产生的存疑身份按 ACC-cloud-20 处理。两个身份分别指向不同账号时拒绝合并。测试覆盖两种登录的先后互换和并发首次登录。
- [ACC-cloud-20] 所有者的管理权限只认 Google 登录。登录时把会话的登录方式和会话在同一个事务里写进库，管理操作同时核对所有者邮箱和登录方式，不信客户端传来的值。配置里的所有者邮箱不签发验证码登录的会话：页面和别的邮箱一样，信里不给验证码，只写请用 Google 登录。两者的发信限速、状态码、页面状态和验证码错误提示都一样，继续提交任意验证码也不能从响应差异认出所有者邮箱。升级前的旧会话没有登录方式：普通用户照常用；所有者账号里登录方式未知或不是 Google 的会话在首次升级时清掉，要重新用 Google 登录。退回不认登录方式的旧版之前，按这个顺序做：停掉服务，不再签发新会话；清掉全部邮箱登录的会话，以及所有者账号里登录方式未知或不是 Google 的会话；重新读库核对剩余数为 0；再启动旧版。`deploy.sh` 部署失败时的自动退回也走同一段程序；清理或核对失败时不启动旧版，服务保持停止，并写明怎么处理。旧版不会拦需要加验的首次 Google 登录，所以停服务时先记下已有的账号、身份、机器和接入授权；重新升级时，在对外服务之前找出退回期间新增、又不能证明归属的 Google 身份（旧版不记 `hd`，所以不是 Gmail 的都算），隔离起来：禁止用它登录，清掉相关网页会话，不给管理权限；退回期间通过它新增的机器和接入授权一并冻结，设备令牌不能再访问账号数据。分不清是谁新增的，就冻结受影响账号在退回期间新增的全部授权，退回前已有的合法机器不受影响。记录缺失时，所有无法证明归属的身份都按新增处理；同样证明不了哪些机器和接入授权是退回前就有的，就冻结受影响账号里证明不了来源的授权，核实后再恢复。恢复时要重新用原来的 Google `subject` 登录，并完成和这个身份、这个浏览器、待核实邮箱绑在一起的邮箱验证；普通邮箱验证码登录不能解除另一个 Google 身份的隔离。退回期间不改所有者邮箱。恢复备份后，旧版对外服务之前做同样的清理和核对。测试证明回退到上一版后，没有任何非 Google 会话能拿到管理权限，并覆盖自动退回、清理失败、退回期间新增身份和机器后重新升级（旧设备令牌失效、退回前的机器照常、普通邮箱登录不能恢复存疑身份）；所有者邮箱变更后，新所有者账号里不合要求的旧会话被清掉。
- [ACC-cloud-21] 限速用的访客 IP 来自代理覆盖写入的请求头，用户自己带的同名请求头不起作用，绕过 Cloudflare 直连源站也不能靠伪造请求头换身份。IPv6 按 /64 归为一个来源。拿不到来源时共用一个保守额度并留告警。代理模板、环境变量示例、部署自检和文档一起更新，新路径精确放行。
- [ACC-cloud-22] 隐私页先上线，再开放邮箱登录。`site/privacy/index.html` 中英文写明：验证码 10 分钟有效，服务运行期间每分钟清理过期的，重启时清掉剩下的；登录完成前临时保存邮箱、待绑定的 Google 身份和接入码，只用来完成这次登录，和验证码一起清理；限速用的邮箱和来源 IP 只存哈希，保留滚动 24 小时，过期后定期清理；这些都不进账号库备份。不承诺停机期间也按时清理。在线上隐私页核对过、ACC-cloud-20 的退回保护验过之前，发信配置保持为空。
分步交付用的两条（#1218 拆单；不替代 14 至 22，邮箱登录整体仍按 14 至 22 验收）：

- [ACC-cloud-23] 发信模块，先不接入登录。只连 465 端口的 TLS，校验证书和域名，不受环境变量关校验影响；测试可以注入本地签发的证书。整次发信有总时限，服务器不回应、慢慢回应、中途断开都会在时限内结束。地址、主题、发件人名字里有换行或控制字符时，连接之前就拒绝；中文主题和正文编码正确，正文行首的点不会让邮件提前结束。错误只带固定错误码、阶段和三位回应码，不带服务器原文、邮箱和密码。发信配置只有三种结果：全空是关闭，齐全是可用，只填一部分是配置错误并列出缺的变量名，不输出值。主题里不放验证码。不引入 SDK。本单合并后登录页、接口和现有行为不变。
- [ACC-cloud-24] 会话记下登录方式，管理权限只认 Google 登录，先于邮箱登录上线。登录方式和会话在同一个事务里写进库，删会话时跟着删；管理操作同时核对所有者邮箱和登录方式，不信客户端传来的值。首次升级时清掉所有者账号里登录方式未知或不是 Google 的会话，普通用户的有效会话、账号和机器不变，`user_version` 仍是 1，旧版能打开升级后的库。还没绑定过、又要加验邮箱的 Google 身份一律拒绝，写明需要验证邮箱，已有账号和没有账号的提示一样，账号、身份、会话都不新增；Gmail 和带有效 `hd` 的 Workspace 身份、已绑定的身份照常登录。测试覆盖并发首次登录和两个身份指向不同账号。配置里的所有者邮箱变了时，同样清掉新所有者账号里登录方式未知或不是 Google 的会话。邮箱会话清理和完整的存疑身份隔离由后续单按 ACC-cloud-20 实现，完成之前不开放邮箱登录。本单首次上线时保存已核实身份的基线；退回旧版后再次升级时，新增又不能证明归属的 Google 身份不能当成普通的已绑定身份直接放行。完整隔离还没做好时，恢复对外服务前必须先核查完，否则保持停止。测试覆盖退回旧版新增第三方 Google 身份后重新升级。
- [ACC-cloud-10] 官网各页都有账号入口。首页、下载页、插件页、隐私、条款这些页面的页头导航，最右边一项都是「登录」（英文页写 Sign in），链到 `/login`；已经登录的人点进去，直接跳到「我的 Hifabu」`/account`。下载页、插件页由发布脚本生成，模板里也要有这一项。手机宽度下照样能看见、能点，不横向溢出，触控区域至少 32px。（所有者 2026-11-27：「首页也没有账号登陆入口」）

### 发布机不再查链接，只在制作机插件查（2026-12-08）

所有者 12-08：B 站「不能放链接」的提示在发布机上反复去不掉，决定发布机这边不再查链接，只在制作机的插件里查（`plugins/hifabu/lib/hifabu.mjs` 的交付预检；ACC-edit-03 和 ACC-edit-13 中插件那部分照旧）。本节取代 ACC-edit-01、ACC-edit-02、ACC-edit-06、ACC-edit-14 中关于 `copy_has_link` 的部分、ACC-edit-15 的 (b) 和 (c) 里「出现链接提示」那几步、ACC-edit-12 里 `copy_has_link` 的 `blocksConfirm` 为 `true`（改为 `false`，见 ACC-nolink-03）、ACC-card-05 的「删掉链接」，以及 ACC-edit-13 中发布机那部分；这些旧条目开头已标注；与本节冲突处以本节为准。

- [ACC-nolink-01] 发布机（`packages/core`、`packages/web`、`packages/cli` 发布机这边）不再产生 `copy_has_link`：平台稿的 `blockers` 里没有它，确认不被它挡；发布开始前不再查链接转 `blocked`（`adapters.mjs`）；`cut.edit` / `publish.edit` 存带链接的文案不报错（`store.mjs`）；「今天」和概览里不再出现「已发出的文案里有链接」的要处理（`overview.mjs`）；飞书卡片和通知里没有「删掉链接」按钮和对应原因。字面检查：`packages/core/src`、`packages/web/public` 里不再出现 `copy_has_link` 和「不能放链接」。删掉随之不用的代码和测试，不留开关。
- [ACC-nolink-02] 升级后老数据照常走：(a) 以前因为带链接一直「去改」的待确认稿，升级后直接可以确认；(b) 以前已经被转成 `blocked`、`error_code = copy_has_link` 的稿，「再试一次」能正常进队列发出，不会再被挡。测试：B 站稿正文带 `https://ec.europa.eu/...`，确认 → 排队 → 用 stub 适配器发出，状态到 `published`；另造一条 `blocked` + `copy_has_link` 的老行，重试后进队列。
- [ACC-nolink-03] 制作机插件照旧查：`hifabu work push --dry-run` 和正式交付回报里，发 B 站的成片正文带链接时仍报 `copy_has_link`，人话「B站不能放链接，只有 YouTube 可以（正文：…）」，`blocksConfirm` 改为 `false`（发布机已不挡），`confirmBlocked` 不再把它算进去；技能 `references/copy.md` 那句照旧（先告诉用户、同意后改清单重跑预览）。插件已有测试相应更新并通过。

### 抖音打开页面只等 DOM，不等整页 load（2026-12-08，接 ACC-net-04）

所有者 12-08 在发布机（国内网络，0.4.14）上再试：「抖音：等不到页面加载（https://creator.douyin.com/creator-micro/content/upload）」。协调器在英国测试机上同一页 0.4 秒就 load，复现不了；发布机上 30 秒等不到 `load` 事件，多半是页面里某个外部资源迟迟不结束。适配器下一步本来就会等上传控件出现（60 秒），等整页 `load` 没有必要。

- [ACC-net-05] 抖音适配器打开上传页和创作者中心首页时，`tab.goto` 用 `waitUntil: "domcontentloaded"`（和小红书、视频号一样），之后照旧等上传控件 / 登录守卫。测试：在模拟页的上传页挂一个永远不结束的资源（`serve.mjs` 加一个挂起的图片或脚本请求，`load` 不触发），真浏览器用例照样发完；修复前的代码在同一用例上失败，报「等不到页面加载」。`driver-browser` 的超时人话里区分两种情况：DOM 都没到写「打不开 <地址>，网络不通或很慢」；仍为 `network_unreachable`。

### 「不发了」也能恢复（2026-12-08）

所有者 12-08：抖音稿点了「不发了」后再也恢复不了，而 TikTok 的「先不发」旁边有「恢复」。两种「不发」对人来说是一回事，都应该能反悔。

- [ACC-restore-01] 没发出去过的 `canceled` 平台稿（没有 `external_id` / `external_url`，也没有已发出的记录）可以恢复：`PUBLISH_TRANSITIONS.canceled` 加上 `pending_confirm`，只允许经新命令 `publish.restore`（CLI `hifabu publish restore <publishId>`，HTTP `POST /api/publishes/:publishId/restore`，在 `commands.mjs` 里定义一次）走；恢复后清掉 `error_code` / `error_message`，按当前文案和素材重新算阻断，留事件。已发出过的 `canceled` 行（有外部 id 或链接）不给恢复，命令报错说人话。作品页和「今天」里「不发了」那一行和「先不发」一样显示「不发了 · 恢复」。如果这条被取消前是「结果待确认」（`result_unconfirmed`），恢复后行上加一句「上次可能已经发出去了，先到<平台>里看一眼再确认」。测试：抖音稿 `result_unconfirmed` → `publish.drop` → `publish.restore` → 回到 `pending_confirm`，带这句提示，确认后能进队列；带 `external_id` 的 `canceled` 行恢复时报错；页面上有「恢复」按钮且点了调用该命令。
### 小红书视频封面按 2026-12 改版的真实页面设置（2026-12-08）

所有者 12-08：发布机上小红书报「封面没设上：等不到封面上传入口」，这条还成了「结果待确认」。协调器用所有者给的测试号在本机真实站点复现，查清了页面现在的样子：

1. 发布页「设置封面」现在是一个区块的标题（`.cover-plugin-preview .cover-plugin-title` 里的 `span`），点它什么也不会打开。真正打开编辑框的是鼠标移到封面缩略图（`.cover-plugin-preview` 里带 `background-image` 的 `.default`）上才出现的「编辑封面」按钮。
2. 页面上还有一个 `role=dialog`、`aria-label="PK封面新功能引导"`、class `pk-cover-guide-popover` 的引导浮层。它含「封面」字样和按钮，旧代码把它当成了封面编辑框，于是在它里面一直找不到上传入口。
3. 真正的编辑框是 `.d-modal.cover-modal.main-cover-editor-modal`，标题「设置封面」，里面有可见的 `input[type=file][accept*=image]`（class `upload-input`），旁边有「上传」字样（`span.upload-label`）；确认按钮是「完成」。把封面文件塞进这个 input 后点「完成」，编辑框关闭，缩略图的 `background-image` 换成新地址，页面出现「封面效果评估通过」。

- [ACC-xhs-cover-01] 小红书适配器设置视频封面时：(a) 先把鼠标移到封面缩略图上，点「编辑封面」（找不到再退回点缩略图本身），不点「设置封面」标题；(b) 认封面编辑框时排除引导浮层（`aria-label` 含「引导」或 class 含 `guide` / `popover` 的不算），优先认 `.main-cover-editor-modal`；(c) 在编辑框里用 `input[type=file][accept*=image]` 上传，点「完成」。核对照旧按 ACC-cover-08：只看缩略图 `background-image` 地址变了不算设上，要确认新缩略图就是上传的那张（按像素比对，或与上传后编辑框里核对过像素的那张图地址相同）；换成首帧截图时仍判为没设上。改版后缩略图从 `img` 变成了 CSS `background-image`，取图和比对要跟着改，ACC-cover-08 的要求本身不放宽。(d) 测试里的模拟页面（现有 `test/xiaohongshu.test.mjs` 的模拟结构，按它现在的做法扩展，不要求另起 HTTP 模拟站）照真实结构改：发布页有区块标题「设置封面」、只在悬停时出现的「编辑封面」、一个 `PK封面新功能引导` 浮层，以及上面的编辑框；用例在这个结构下设好封面、发出笔记，没有 `cover_not_set`；ACC-cover-08 (e) 的首帧用例在新结构下照样判为没设上。修复前的代码在同一用例上失败，报「等不到封面上传入口」。(e) PR 里写明协调器用测试号在真实站点上设好封面、发成功的笔记 id。
### DeepSeek 额度用完要能看出来（2026-12-08）

12-08 两张文档单的验收派给 DeepSeek（opencode，火山 Coding Plan），终端里报 `Error: You have exceeded the 5-hour usage quota. It will reset at 2026-12-08 23:57:01 +0800 CST`，之后停在空输入框，不发 worker_done，也不提问。orca-flow 只认 Codex 和 Neon 的额度信号，这两单静默停了 45 分钟，协调器手动停掉、手写 `volc-exhausted` 才改派。

- [ACC-harness-route-09] orca-flow 的额度检测（`quotaSignal` / `rerouteQuotaWorkers`）也认 opencode（DeepSeek）worker：终端尾部出现 `exceeded the .* usage quota`（及 `AccountQuotaExceeded`、`quota exceeded`）时，按里面的恢复时间（如 `It will reset at 2026-12-08 23:57:01 +0800`）写 `volc-exhausted`（worker 用的是千问通道时写对应的千问记录），停掉这个 worker，按 ACC-harness-route-08 改派（验收不得改派给实现方的模型），日志里写一行原因。解析不出恢复时间时冷却 1 小时。测试：用 12-08 原样的终端尾部造一个 opencode 验收 worker，跑一轮 tick 的离线测试，断言写了 `volc-exhausted`（到期时间对）、旧 worker 被停、新验收派给了 Neon 或 Codex。

### 作品「都处理完了」：一键把剩下的从今天页收走（2026-12-09）

所有者 12-09：今天页上挂着很多早就处理过的旧作品（11-29 的 B 站、小红书待确认，12-04 的 YouTube 待确认，抖音「结果没确认到」，TikTok「要单独设置」，小红书「已发出的和最新文案不一样」）。Hifabu 只知道自己发的，所有者在平台上自己发过的它不知道，于是这些一直挂着。所有者选的做法：每个作品加一个「都处理完了」。

- [ACC-done-01] 新命令 `work.settle`（CLI `hifabu work settle <workId>`，HTTP `POST /api/works/:workId/settle`，在 `commands.mjs` 定义一次）。按 `PUBLISH_TRANSITIONS`（`packages/core/src/index.mjs`）把这个作品下的平台稿分三类处理：(1) 收掉：`pending_confirm`、`skipped`、`blocked`、`failed`、`expired`、`queued`、`notify_pending`（不论是不是结果待确认、待人工确认、去手机上发）、`draft_pending`，一律转 `canceled`，原因记「你标了这个作品都处理完了」，`queued` 的发布任务一起取消；(2) 不动状态：`published`、`published_limited`，只清掉 `pendingEdit`，每清一条照 ACC-edit-08 留和「不改了」一样的事件；(3) 不碰：正在跑的 `auto_running`、`draft_running`，返回里写明「<平台>正在发，没收」；已经是 `canceled` 的跳过。整个过程不启动浏览器、不调平台接口；另留一条作品级事件，列出收掉的平台稿 id、清掉 `pendingEdit` 的平台稿 id 和没收的平台稿 id。返回 `{ canceled: [...], editsCleared: [...], running: [...] }`。收掉的平台稿照 ACC-restore-01 可以逐条「恢复」（原来是结果待确认的那条，恢复后带「先到平台看一眼」的提示）。
- [ACC-done-02] 今天页每张作品卡片右上角的「⋯」菜单里有「都处理完了」，作品页标题旁的「⋯」里也有。点了直接执行，不弹确认框，出一条提示「已收起 N 条，作品页里可以逐条恢复」，N = 收掉的条数加清掉 `pendingEdit` 的条数；有没收的，提示再加一句「<平台>正在发，没收」。作品之后再交来新的平台稿，照常出现在今天页。飞书卡片不加这个按钮。测试一：作品 A 下有待确认 B 站、结果待确认抖音、被挡 TikTok、`draft_pending` 视频号、已发出且带 `pendingEdit` 的小红书各一条，执行后前四条为 `canceled`，小红书仍 `published` 且没有 `pendingEdit`，返回里 N = 5，`buildToday()` 的所有分区里都不再有作品 A；对抖音执行 `publish.restore` 能回到待确认并带提示。测试二：作品 B 下有一条 `auto_running`、一条待确认，执行后待确认那条 `canceled`，`auto_running` 那条状态不变并出现在 `running` 里，`buildToday()` 里作品 B 只剩发送中那一条。

### 长视频上传不被 5 分钟总时限掐断；移除的账号不再挂在今天页（2026-12-09）

所有者 12-09，发布机 0.4.16：小红书报「发布超过 5 分钟没有结果（停在「等待视频上传完成」）：已中止并关闭浏览器」。那条成片 3 分 19 秒。小红书适配器自己给上传留了 20 分钟（`adapter-xiaohongshu` 的 `uploadVideo`），但 core 的发布总时限（ACC-publish-05，默认 5 分钟，`adapters.mjs` 约 399 行）从开始就计时，上传慢的网络在上传中途就被掐断。协调器英国测试机传 150 MB 只要 36 秒，所以复现不了。另外所有者在账号页移除了一个 TikTok 账号，今天页仍有这个账号的平台稿：`removeAccount`（`store.mjs` 约 257 行）只打 `removed_at`，没动它还没发的平台稿。

- [ACC-pubtimeout-01] 发布总时限改成「没有进展才算超时」：适配器每次报进展（`onStep`，以及新加的上传进度回调，例如上传百分比变化），计时就重新开始；超过 `publish.timeout_ms`（默认仍 5 分钟）没有任何进展才中止，人话照旧写停在哪一步。另设绝对上限，默认 60 分钟（`publish.max_ms` / `HIFABU_PUBLISH_MAX_MS`），到了照样中止。小红书和抖音的「等待视频上传完成」在等的过程中读页面上的上传百分比，变了就报一次进展；视频号、B 站等有上传等待的适配器同样处理，读不到百分比的按「页面还在上传中」每分钟报一次。ACC-publish-05 的「不得无限停在 `auto_running`」由绝对上限保证。测试：stub 适配器上传阶段每 2 分钟报一次进展、共 12 分钟后成功，时限 5 分钟时不超时；同样的 stub 停 6 分钟不报进展，按「停在「等待视频上传完成」」超时；一直报进展到 61 分钟，按绝对上限超时。
- [ACC-acctrm-01] 移除账号时，它还没走完、也不在跑的平台稿（`pending_confirm`、`skipped`、`blocked`、`failed`、`expired`、`notify_pending`、`draft_pending`）一并转 `canceled`，原因记「账号已移除」；返回里写收掉几条。今天页和概览不再显示已移除账号的平台稿；已经存在的老数据（之前移除、平台稿还挂着的）在升级后的第一次迁移里同样收掉。`publish.restore` 对已移除账号的平台稿报错「这个账号已经移除，重新接入后再发」。制作机再交来同一作品时，不给已移除的账号生成平台稿。测试：账号有一条待确认、一条结果待确认，移除后两条都是 `canceled`，`buildToday()` 里没有它们；再 `publish.restore` 报上面的错。

### 「可能已经发出去了」那一行也能看经过（2026-12-09）

所有者 12-09：小红书一行显示「可能已经发出去了，结果没确认到」，「⋯」里只有「不发了」，没有「看经过」，也看不到为什么没确认到（`today.html` 的 `problemRow` 对 `resultUnconfirmed` 提前 return，没带 `historyMenu`）。适配器已经记下了原因和页面截图（`error.message` 含「页面截图：…」），只是界面没给出口。

- [ACC-unconf-01] 今天页和作品页的「结果待确认」行：「⋯」里有「看经过」（与失败行同一个链接 `#history`），排在「不发了」前面；行内状态文字下面加一行灰字原因，取 `error.message` 第一行去掉「已点击发布、未确认结果，请到笔记管理核对（…）：」这段前缀，最多 60 字。看经过里这条事件显示完整原因，有页面截图的给「看截图」链接（走已有的本地文件读取接口，不新开直读文件的后门）。测试：一条 `result_unconfirmed`、`error.message` 带截图路径的平台稿，今天页这一行的「⋯」有「看经过」，行内有原因灰字；作品页看经过里有「看截图」。

### 小红书封面「完成」点不到时不再整条失败（2026-12-09）

所有者 12-09 发布机 0.4.16 的看经过：「小红书 第 2 次核对，封面没设上：小红书发表页上找不到「确认封面」，页面可能改版了」。0.4.16 的 `setVideoCover` 先 `waitFor` 到「完成」按钮，随后 `clickOn` 再找一次却是空（按钮在两次之间消失、变成不可点，或编辑框已自己关了）。协调器用测试号在 0.4.16 上把封面上传限速到 60 KB/s 复现不出来，封面照常设上，所以不是网慢。封面失败后关不掉编辑框时会重开发表页、重传视频，长视频会因此撞上总时限。

- [ACC-xhs-cover-02] 点「完成」改成在 15 秒内反复找、找到可点的再点；编辑框已经自己关了就不再点，直接进入现有的预览核对（ACC-cover-08 像素比对仍是唯一的「设上了」判据）。15 秒内既找不到可点的「完成」、编辑框也没关，报「封面编辑框里的「完成」一直点不了」，并照旧留截图和编辑框 DOM。封面没设上之后关不掉编辑框时，不重开发表页、不重传视频：按 Escape 再试一次，仍关不掉就整条按 `flaky_ui` 失败（未点发布，可以重试），不能让重传把总时限耗光。测试（扩 `test/xiaohongshu.test.mjs` 的模拟页）：上传后「完成」先不可点 3 秒再可点，封面设上；上传后编辑框自动关闭且预览已换成上传的图，封面设上、不报错；「完成」一直不可点，报上面那句话，且没有第二次上传视频。

### 抖音封面：等图片真的换上再点「完成」；重开上传页不被「离开此页」挡住（2026-12-09）

所有者 12-09 发布机 0.4.16 看经过：「抖音 封面没设上：封面弹窗关了，但页面上的封面没有变：入库封面没有设上」（作品照常发出，封面是平台默认）。协调器用抖音测试号在真实页面上复现（跑到「点发布」前停）：同一个横屏 1920×1080 视频跑了两次，一次 OK，一次失败。失败那次 `tab.upload` 刚返回，`coverDoneReady`（只看「完成」按钮没有 `semi-button-disabled`）就判成可点，0.2 秒后点了「完成」；成功那次「完成」在上传后约 0.9 秒才解禁。点早了以后弹窗 16 秒都不关、找不到「取消」，按 Esc 也关不掉，于是走「重开上传页」分支。`tab.goto` 卡 30 秒报「打不开 …/content/upload，网络不通或很慢」，截图也超时：页面弹出了「离开此页」确认框（`beforeunload`），driver 没有处理 JS 对话框（`driver-browser` 里没有 `Page.javascriptDialogOpening` / `Page.handleJavaScriptDialog`）。所有者此前多次遇到的「抖音：等不到页面加载 / 打不开上传页」，很可能也有这条路径的份。另一种结局是弹窗关了，但封面还是旧的，也就是所有者这次看到的。

- [ACC-dy-cover-01] 上传封面后，「完成」可点必须同时满足两条：按钮没禁用；弹窗里的预览已经是刚上传的图（预览图 src 和上传前不同，且不在「处理中 / 上传中」）。两条都满足后，再多等 500 毫秒才点。点了 10 秒弹窗还没关，就再点一次「完成」，连第一次在内总共最多点 3 次。弹窗关闭后，在 10 秒内轮询页面封面 src 和上传前是否不同，不能只看一次。测试（扩抖音模拟页）：「完成」在上传后立即可点、预览 1 秒后才换成新图，适配器等到预览换上才点，封面设上；第一次点「完成」被忽略、第二次才关，封面设上；关闭后页面封面 2 秒后才换，封面设上不报错。
- [ACC-dy-cover-02] 封面设不上时，按这个顺序关弹窗：「取消」/「关闭」/右上角关闭图标/Esc。都关不掉就整条按 `flaky_ui` 失败（还没点发布，可以重试），人话「抖音封面弹窗关不掉，没有发布」，留截图。不再重开上传页、重传视频。测试（扩抖音模拟页）：「取消」「关闭」、关闭图标、Esc 全都关不掉 → 结果 `flaky_ui`、带上面的人话，且「发布」按钮没被点过、上传页没被重新打开。
- [ACC-nav-dialog-01] `driver-browser` 在 tab 上监听 JS 对话框：`goto` / `reload` 期间出现的 `beforeunload` 一律接受（离开），并在发布经过里记一条「页面问是否离开，已离开」。其他 `alert` / `confirm` / `prompt` 不自动处理，`goto` 等页面时如被这类对话框挡住，报「页面弹出了对话框：<对话框文字>」，不再报成「网络不通或很慢」。测试：本机页面注册 `beforeunload` 后 `goto` 另一个地址能正常打开；页面打开时 `alert('x')`，`goto` 报的错含「对话框」和「x」。
- [ACC-nav-dialog-02] 「页面问是否离开，已离开」要真的进看经过（12-09 协调器核对 main 7179e90：driver 只把这句放进 `tab.notes` 并调 `onNote`，core 和适配器都没接，看经过里看不到）。做法：core 发布时在给适配器的入参里加 `onNote(note)` 回调（跟现有 `onStep` / `onUploadProgress` 并列），收进本次发布的记录；适配器打开浏览器页面（`openAccount`）时把它原样传给 driver 的 `onNote`，不自己碰 store（零后门律）。发布成功时，这些记录跟 `result.notes` 一起走 `recordNotes` 进看经过；发布失败（适配器抛错或超时）时也要留下，作为失败事件 payload 的补充或单独一条 `publish.needs_followup`，不能因为失败就丢。同一句话同一次发布只记一次。另外，「看经过」现在只读 `publish.attempt_failed` / `publish.cover_not_set` / `publish.cover_set`（`store.mjs` showWork），`recordNotes` 写的 `publish.needs_followup`（`payload.kind = "notes"`）不显示，所以这次一并补上：showWork 给每条平台稿加 `notes`（按时间列出这类事件的 `hint`，带时间），`work.html` 的看经过时间线里显示成普通一行（不当错误、不加红），没有就不显示。这样 ACC-xhs-cover-03 的「已把封面居中裁成 4:3」、ACC-nav-dialog-01 的「页面问是否离开，已离开」都能在看经过里看到。覆盖抖音、小红书、视频号、TikTok 这四个走浏览器发布的适配器。测试：`packages/core/test/adapters.test.mjs` 用假适配器在 publish 里调 `input.onNote("页面问是否离开，已离开")` 两次，成功时 showWork 返回的该平台稿 `notes` 里有且只有一条含这句话；假适配器调完 onNote 后抛错，失败后事件里仍能找到这句话；四个适配器各加一条测试，断言传给 `openAccount` 的参数里 `onNote` 就是入参的 `onNote`；`packages/web` 的作品页测试里，平台稿带 `notes` 时看经过里显示这句话，不带时不多出空行。

### 小红书横屏视频：竖版封面先居中裁成 4:3 再上传（2026-12-09）

协调器 12-09 在小红书测试号的真实页面上实测 main 25cfaef（跑到点「发布」前停），封面都是 1080×1440 的 3:4：竖屏视频 + 3:4 封面，封面设上；横屏 1920×1080 视频 + 同一张 3:4 封面，「设置封面」编辑框的画布始终是视频帧，上传的图只出现在底部一个 56×56 的小缩略图（`img.uploaded-thumbnail`，`ros-preview.xhscdn.com`，natural 1080×1440）里，点它也不会上画布。适配器连点 3 次「完成」后编辑框关了，可发表页封面还是视频第一帧，最后报「等不到发布页预览与上传的封面一致」。同一个横屏视频换一张 1440×1080 的 4:3 封面，封面设上，预览核对通过。也就是说，横屏视频的封面编辑框只接受横版（4:3）封面，竖版的不会被用上。core 里小红书封面规格只有 3:4（`plan-rules.mjs`），所以横屏视频必然走到这条路。

- [ACC-xhs-cover-03] 上传封面前，适配器先从页面判断视频横竖：以封面编辑框或发表页里视频帧的宽高为准，不引入 ffprobe 等新依赖。横屏视频（宽 > 高）且封面是竖版（宽 < 高）时，在页面里用 canvas 把封面居中裁成 4:3（宽取原图宽，高 = 宽 × 3/4，上下各裁一半），导出 JPEG，写到本次发布的临时目录，再上传裁好的这张。之后的预览核对（ACC-cover-08 像素比对）一律跟裁好的图比，不跟原图比。裁过就在发布经过（`result.notes` → 看经过）里记一条「小红书横屏视频只能用横版封面，已把封面居中裁成 4:3」。竖屏视频、或封面本来就是横版的，行为不变。测试（扩 `packages/adapter-xiaohongshu/test/xiaohongshu.test.mjs` 的模拟页，让模拟编辑框在横屏视频时只认 4:3 图）：横屏视频 + 3:4 封面，上传的是 4:3 图，封面设上，经过里有上面那句话；竖屏视频 + 3:4 封面，上传的是原图，经过里没有那句话；横屏视频 + 4:3 封面，不裁。

### Windows 发布机（2026-12-20）

所有者 12-20 定：做 Windows 版发布机，安装方式和 macOS 一样，测试期不签名，用一行脚本安装，没有 .exe，也就不会弹 SmartScreen。这次只做发布机，制作机插件不在范围内（插件已经支持 macOS、Linux）。真机测试在所有者的 Windows 11 家庭版上做，由协调器远程执行，扫码登录用测试号。本节兑现 ACC-v3-device-06 和 ACC-install-02 里尚未做的 Windows 部分。

约定：Windows 上的安装目录、数据目录和其他系统一样放在用户主目录下（`%USERPROFILE%\.versekit`），不另起一套路径；只装当前用户，全程不要管理员权限；兼容系统自带的 Windows PowerShell 5.1，不要求装 PowerShell 7；只做 x64，不做 arm64。

- [ACC-win-01] 程序在 Windows 上能跑：① 找 Chrome 时加上 Windows 的常见位置（`%ProgramFiles%`、`%ProgramFiles(x86)%`、`%LOCALAPPDATA%` 下的 `Google\Chrome\Application\chrome.exe`），`HIFABU_CHROME_BIN` 照旧可用；② 驱动里用到 `ps`、`lsof` 的地方（按 pid 查命令行、按端口查监听进程、认自己起的 Chrome），在 Windows 上改用系统自带的办法（如 PowerShell `Get-CimInstance Win32_Process`、`Get-NetTCPConnection` 或 `netstat -ano`），关 Chrome 时连同子进程一起关（如 `taskkill /T`），不留孤儿进程；③ 起后台子进程时不弹黑色命令行窗口（`windowsHide`）；④ PATH 拼接用 `path.delimiter`，不写死 `/tmp`、`/usr/bin` 这类路径；⑤ `hifabu doctor` 在 Windows 上能正确报 Node、Chrome、biliup 的状态。CI 加一个 `windows-latest` 的 job 跑 `npm test`；只有确实依赖 launchd、systemd 或真实 Chrome 的测试可以在 Windows 上跳过，每条跳过都写明原因，PR 正文列出跳过清单。
- [ACC-win-02] Windows 后台服务和自动更新：`detectManager` 在 Windows 上返回新的托管方式（用「任务计划程序」，`HIFABU_SERVICE_MANAGER` 也认这个值）。要求：任务注册在当前用户名下，用户登录时启动，只在用户登录时运行（这样 Chrome 出现在用户桌面上，不在看不见的后台会话里）；崩溃后自动重启；没有运行时长上限；用电池时不停；不弹命令行窗口；注册、启动、停止都不要管理员。`hifabu service status|start|stop|restart|uninstall` 在 Windows 上都能用；停止时先关掉 Chrome 再退出（Windows 没有 SIGTERM，要用本机关闭接口或等价办法），不留孤儿 Chrome。`uninstall` 删掉任务和程序文件，默认保留数据。安装时把 `<prefix>\bin` 加进**当前用户**的 PATH，只加一次，卸载时去掉，不碰系统 PATH。自动更新在 Windows 上下载并校验 `install.ps1`，用 `powershell -NoProfile -ExecutionPolicy Bypass -File` 执行；失败时的回退、自检和退回，与 macOS 上的行为一致。测试：生成的任务定义有单元测试；Windows CI job 里用测试任务名和非 8787 端口实际注册一次，启动后 `/today` 返回 200，停止后进程不在，`uninstall` 后任务不在。
- [ACC-win-03] 发版带上 Windows：`deploy/hifabu/publish-release.mjs` 和 `schemas/release-v1.json` 增加 `win32-x64` 平台，镜像 Windows 版的 Node（`.zip`）、biliup、lark-cli，sha256 与上游校验和一致才写进清单。某个组件上游没有 Windows 包时，不阻塞发版：清单里记为缺失，`doctor` 和用到它的功能写一句人话说明它在 Windows 上不可用。`install.ps1` 和 `install.sh` 一起发布：放在同样的版本目录下，带 sha256，发版页面也给出链接。现有的「同一个 tag 打两次包结果相同」「文件只增不改」「`--dry-run` 不连网」照旧成立，测试覆盖新平台。
- [ACC-win-04] Windows 一行安装：`install.ps1` 在 Windows PowerShell 5.1 里用一行命令（`irm <官网地址>/install.ps1 | iex` 或等价的写法，地址和 `install.sh` 的发布位置对称）安装。全程不要管理员、不改执行策略、不问任何问题。做的事和 `install.sh` 一样：下载并校验 Node、程序包、biliup，解压用系统自带的 `tar.exe` 或 PowerShell；执行 `hifabu init`；注册后台服务（ACC-win-02）；等 `/today` 返回 200 后用默认浏览器打开允许页；最后一行写明控制台地址，并说明窗口可以关了。每一步都有进度提示（参照 ACC-install-06）。再运行一次就是升级，数据、配置、凭证、浏览器登录全部保留；任一步失败都说清是哪一步、为什么、怎么办，退出码非 0，回滚到原来的版本，不留下半启动的服务；8787 被占用时自动换端口（参照 ACC-install-03）。安装目录、任务名、端口、各下载地址都能用和 `install.sh` 相同的环境变量覆盖。测试：Windows CI job 起本机假下载源，在临时用户目录里跑 `install.ps1`，断言目录、任务、PATH、升级保留数据、校验失败时非 0 且不留任务。`install.sh` 在 Windows（Git Bash、MSYS 等）上运行时，提示改用 `install.ps1`，并给出地址。
- [ACC-win-05] 官网和账号页给出 Windows 入口：`hifabu.com/download` 增加 Windows 安装说明，内容包括系统要求（Windows 10 1809 或更新、Windows 11，64 位）、怎么打开 PowerShell（右键开始菜单选「终端」）、可复制的一行命令、「不需要管理员」、装好后会自动打开浏览器。原来写「不支持 Windows」的地方相应改掉（`docs/design/download/DESIGN.md`、对应的 `.impeccable` 页面说明）。账号页 `packages/cloud/src/account-page.mjs` 把「Windows 版还没有」改成去 Windows 安装说明的链接。按 DESIGN-PROTOCOL 先写任务书再改页面，`npm run design:check` 通过，PR 附桌面和手机两种宽度的截图。产品界面里仍然不出现命令，命令只出现在官网的安装页上。
- [ACC-win-08] 按访问者的电脑推荐版本（12-24 所有者提）。① 「我的 Hifabu」和下载页 `hifabu.com/download` 认出访问者的系统：Windows 上主按钮是「下载 Windows 版」，Mac 上主按钮是「下载 Mac 版」，另一个系统是次要按钮；手机、Linux 或认不出时，两个并列，不替用户选。② 不再出现「Windows 安装说明」这个按钮名。③ 按钮点开后，直接看到对应系统的安装步骤：下载页把访问者那个系统的步骤排在前面，另一个系统的步骤仍在页面上；直接打开 `#install-windows`、`#install-macos` 时以地址为准。④ 不开 JavaScript 时两个系统的步骤都看得到。⑤ 测试覆盖 Windows、Mac、iPhone、Android 和认不出五种情况；PR 附 Windows 和 Mac 两种视角、桌面和手机两种宽度的截图；`npm run design:check` 通过。
- [ACC-win-09] Windows 一行安装时文字正常、没有假报错（12-24 所有者在 PowerShell 里安装时看到乱码；在中文版 Windows PowerShell 5.1 上复现：服务器没声明编码，`irm` 按 Latin-1 解码；文件开头的 BOM 又让第一行报「无法将“#”项识别为 cmdlet」）。① `irm <地址> | iex` 从头到尾中文正常，不出现任何红字报错。② 把 `install.ps1` 存下来再用 `powershell -File` 运行，中文也正常。③ 带版本号的 `install.ps1` 和 `/download/install.ps1` 都做到 ①②。④ 官网对 `.ps1` 返回 `text/plain; charset=utf-8`，这条配置写进 `deploy/hifabu`，由部署脚本带上，部署自检会检查。⑤ Windows CI 用 Windows PowerShell 5.1 对本机假下载源真正执行一次「`irm … | iex`」：断言中文提示逐字正确、错误流为空；服务器不声明编码时也要通过。改动前跑会失败。
- [ACC-win-10] Windows 上文件被短暂占用时，保存不误报失败（12-24 Windows CI 上出现：成片已经发完，保存投递记录时替换文件报 `EPERM`，这次投递被记成失败）。① 发布机和制作机保存自己的状态文件（投递记录、队列、登录凭据、作品组快照、收件信息、发布进度、平台应用设置）时，「写临时文件再替换」统一走一个公用函数；在 Windows 上遇到 `EPERM`、`EACCES`、`EBUSY` 会短暂等待后重试，总时长不超过 2 秒；其他系统不重试，行为不变。例外：后台上传期间的定时进度快照，每次只尝试一次原子替换，遇到文件占用不等待，记录原因，下一次心跳保存最新进度，上传不因此停顿；其他状态写入的重试规则不变。② 重试后仍失败的照样报错，原文件内容完好，临时文件清掉，不能当成保存成功。③ 成片已经被发布机确认收下，之后只是本机记录没存上时，不能说「投递失败」：回复「已交到发布机，但本机记录没保存上」，下次查询从发布机核实真实结果，不重复交同一条。④ 读这些文件遇到同样的短暂占用也重试；仍读不到时报读取失败，不能当成文件不存在或没登录。文件真的不存在时，行为不变。⑤ 用目录改名做互斥的地方（制作机的锁），在 Windows 上目标目录已存在时按「有人占着」处理，不当成保存失败。⑥ 测试用注入的文件操作模拟「前几次占用、随后成功」「一直占用」两种，Mac、Linux、Windows CI 都跑；另有一条在 Windows CI 上真的用另一个进程占住目标文件再释放。⑦ 制作机的后台上传进程不因一次保存失败就退出（同日 CI 日志：队列文件替换报 `EPERM` 后，进程随即以 1 退出，片子停在队列里没人再交）：重试后仍存不上时，记下原因，隔一段时间再试，其他投递照常进行；短暂占用解除后不需要用户做任何事就能继续交完，且同一条不重复交。测试覆盖「上传途中保存一直失败、随后恢复」，占用期间上传仍在推进。
- [ACC-win-11] 账号浏览器对平台报真实的系统和 Chrome 版本（12-25 所有者同意）。现状：可见窗口用的是 Chrome 自己的标识；后台（无头）窗口和 B 站接口请求写死了「Mac + Chrome 131 / 128」，在 Windows 上同一个账号时而是 Windows、时而是 Mac，版本也对不上。要求：① 后台窗口的 User-Agent 按本机实际系统和实际安装的 Chrome 主版本生成，和同一台机器上可见窗口的 `navigator.userAgent` 一致；只有「HeadlessChrome」字样换成「Chrome」这一处照旧处理（小红书会拦），不增加其他改写。② `navigator.userAgentData` 的平台、主版本与 User-Agent 对得上，不出现一个说 Windows、一个说 Mac。③ B 站接口请求用同一个来源的标识，代码里不再有写死的系统和版本号。④ 取版本不能弹出窗口，也不能打开用户自己的 Chrome（Windows 上 `chrome.exe --version` 会开窗口，不能用）；取不到版本时说清原因并记进日志，不退回写死的旧值。⑤ Chrome 自动升级后，下次启动就用新版本号，不用重装 Hifabu。⑥ 换标识不清除、不改动已保存的登录；平台因此要求重新登录时，照常提示「需要重新登录」。⑦ 测试覆盖 Windows 和 macOS 两种系统、取版本失败、Chrome 升级后重启；另起一个真 Chrome，断言后台和可见两种模式的 User-Agent 一致。真机上的登录是否保持由协调器在 Windows 测试机核对，不算本条的合并条件。
- [ACC-win-07] 账号的 Chrome 还开着、但驱动的标记文件不在时，登录、体检和发布能接回这个窗口（12-23 真机：正常登录入口报「Chrome 启动即退出（0）」。现场是同一个 profile 已有 Chrome 在跑而标记缺失，新进程随后以 0 退出，符合 Chrome 把请求交给已有实例的行为，驱动判为启动失败）：① 新进程以 0 退出时，按 profile 完整路径查找正在运行的 Chrome；进程命令行里的 `--user-data-dir` 与本账号的 profile 完全一致、它监听的本机调试端口能回答 CDP、监听进程就是它，三项都满足才接回，并重写标记。② 接回后沿用现有的有头、无头和网络方式规则：需要可见窗口而现有的是无头实例，或网络方式不一致时，先正常关闭再重开；从命令行判断不出网络方式的，按不一致处理。③ 找到了同 profile 的 Chrome，但它没有调试端口或核对不上：不结束它，报错写明「这个账号的浏览器窗口还开着，请关掉它再试」，不再出现「启动即退出（0）」。④ 一次启动失败不能删掉仍然有效的标记；Windows 上查监听进程超时或失败，不能当作「标记过期」。⑤ 用户自己的 Chrome 和其他账号的 Chrome 绝不接管、绝不结束。⑥ 离线回归测试用临时 profile 和本机假页面，覆盖：标记缺失后接回、无调试端口、别的账号占着端口、查询监听进程失败；在 Windows CI 上真跑。
- [ACC-win-06] Windows 真机（由 worker 从制作机 SSH 远程做；扫码只请所有者用测试手机扫，其余步骤不找人）：在所有者的 Windows 11 家庭版上用正式发版的一行命令安装；装完关掉终端，注销重登后控制台还在，Chrome 出现在桌面上；用测试号扫码登录抖音，发一条测试视频并能看到经过；再运行一次安装命令完成升级，测试号的登录状态还在；`hifabu service uninstall` 后任务和程序都不在了，数据保留。结果写进本节，作为本节的收尾。

#### #1041 正式版 0.4.19 真机结果（2026-12-21 至 12-23）

在 Windows 11 家庭中文版、用户 `zhcic`、Windows PowerShell 5.1.26100.10248 上执行。worker 经 WSL 的 SSH 会话调用 Windows PowerShell，抖音仅使用测试号。

1. **首次安装不通过（安装成功，体检提示不符）。** 在 PowerShell 运行 `irm https://hifabu.com/download/install.ps1 | iex`，退出码 0。`hifabu version --json` 返回 `"display": "0.4.19+7cedc7b"`。程序入口是 `C:\Users\zhcic\.versekit\bin\hifabu.cmd`，控制台是 `http://127.0.0.1:8787`，任务计划程序显示 `com.hifabu.daemon` 为 `Running`，用户为 `zhcic`，`LogonType` 为 `Interactive`。工单预期 B 站和飞书显示「Windows 上暂不可用」，实测提示见 `doctor` 摘录。

   ```text
   › 正在注册并启动后台服务 com.hifabu.daemon（端口 8787），用于运行控制台、处理排期和采集发布数据
   › 已安装 0.4.19
   装好了，控制台地址 http://127.0.0.1:8787，终端可以关了

   ✓ node              v26.13.1
   ✓ config_dir        C:\Users\zhcic\.config\versekit
   ✓ database          C:\Users\zhcic\.local\state\versekit\vk.db
   ✓ chrome            已找到 Chrome
   ✓ biliup            C:\Users\zhcic\.versekit\bin\biliup.exe
   ✗ channel_feishu    未配对
                        → vk channel bind feishu
   14/18 项通过
   ```

2. **安装会话退出后控制台通过。** 关闭安装用的 SSH 和 PowerShell 会话后，另起 SSH 会话运行 `hifabu service status --human` 与 `(iwr http://127.0.0.1:8787/today -UseBasicParsing).StatusCode`。服务仍为「运行中（pid 21852）」，与安装时 PID 相同，`/today` 返回 `200`。

3. **扫码登录不通过（测试号扫码成功，产品入口重开失败）。** 首次运行 `hifabu account login acc_qtkjdep6ya --open` 返回 `"opened": true`，测试 Chrome 在 Session 7 打开「抖音创作者中心」。所有者事后在 Session 3 扫码，重开时同一命令两次退出 1，主动 `hifabu account check acc_qtkjdep6ya` 首次也退出 1。失败时 PID 18116 已经占用同一账号的 `--user-data-dir`，其调试端口 9688 可用，账号目录中没有 `.vk-driver.json`。现象与仍运行的 Chrome 接管了新启动请求、产品未能接回原实例相符。实际报错如下。

   ```text
   code: command_failed
   Chrome 启动即退出（0），profile: C:\Users\zhcic\.local\state\versekit\browser\acc_qtkjdep6ya
   ```

   为继续实测，通过原测试 Chrome 的本机调试接口打开并激活创作者中心标签页。所有者用测试号扫码后，页面跳转到 `/creator-micro/home`，显示「发布视频」「内容管理」。产品的 `hifabu account login acc_qtkjdep6ya --status` 仍返回 `"state": "idle"`。正常关闭这个测试 Chrome 后再次运行 `hifabu account check acc_qtkjdep6ya`，实测退出 0 并返回 `"state": "ok"`。随后同一账号的新 Chrome 由后台服务启动，保留了扫码后的登录态。

4. **本轮未按工单顺序核验扫码后注销重登。** 所有者确认 12-22 21:03 左右曾重新登录 Windows，早于本次扫码。该次登录后，`Get-ScheduledTask -TaskName 'com.hifabu.daemon'` 返回 `State=Running`、`LogonType=Interactive`、`Trigger=MSFT_TaskLogonTrigger`。`Get-ScheduledTaskInfo -TaskName 'com.hifabu.daemon'` 返回 `LastRunTime=2026/12/22 21:03:29`，与 Session 3 的 Explorer 启动时间一致。后台 Node 于 21:03:35 和 21:03:37 启动，Chrome PID 18116 于 21:03:45 启动。`Get-CimInstance Win32_Process` 确认当时的 Chrome 使用测试账号 `acc_qtkjdep6ya` 的 `.local\state\versekit\browser` 下目录和 `--remote-debugging-port=9688`，桌面上的窗口标题为「新标签页 - Google Chrome」。`(iwr http://127.0.0.1:8787/today -UseBasicParsing).StatusCode` 返回 `200`。

5. **测试视频发布不通过。** 用 FFmpeg 生成 7 秒、720×1280 的 H.264/AAC MP4，只含测试图案和静音。在测试机上运行 `hifabu publish <测试视频路径> --to douyin --group win1041 --title "测试 Hifabu 0.4.19 Windows #1041"`，返回 `publishId=pub_xdv91gmndh` 和 `state=pending_confirm`。`hifabu publish now pub_xdv91gmndh` 返回 `state=queued`、`runId=run_kvfrk1zafs`。`hifabu events --since 1798013180000` 记录 `pending_confirm → queued → auto_running`，三次执行的原始原因如下。

   ```text
   flaky_ui: 抖音上传页没有出现文件控件，页面可能改版了
   [runner] ↻ publish pub_xdv91gmndh 第 1 次失败，60s 后重试
   network_unreachable: 抖音：打不开 https://creator.douyin.com/creator-micro/content/upload：net::ERR_CONNECTION_RESET
   [runner] ↻ publish pub_xdv91gmndh 第 2 次失败，300s 后重试
   [runner] ✗ publish pub_xdv91gmndh: 抖音：打不开 https://creator.douyin.com/creator-micro/content/upload：net::ERR_CONNECTION_CLOSED
   ```

   第一次的现场截图 `douyin-publish-1798013266859.png` 保留在测试机。截图显示「页面暂时无法打开」「为保护账号安全，请刷新重试。如果仍无法打开，请重新登录。」为核对一则可能的人工发布回报，在第二次失败后用 `hifabu service stop` 和 `hifabu service start` 短暂停启服务。回报确认属于另一个测试，Windows 原任务按原定时间继续，一直使用同一个发布 ID 和任务 ID。

   最终 `hifabu runs --group win1041` 返回 `state=failed`、`attempts=3`，`hifabu publish list --platform douyin --group win1041` 返回 `state=notify_pending`、`error_code=network_unreachable`，`external_id` 和 `external_url` 都为 `null`。事件 `publish.needs_human` 记录 `auto_running → notify_pending`、`reason=flaky_automation`。本次没有发出测试视频，故没有发布成功页或作品链接可附。

6. **首次重装不通过。** 两次重跑 `irm https://hifabu.com/download/install.ps1 | iex` 都在请求安装入口时返回 `基础连接已经关闭: 发送时发生错误。`。同机访问相同 URL 的 `curl.exe` 返回 `curl: (35) schannel: failed to receive handshake, SSL/TLS connection failed`、HTTP `000`。`hifabu version --json` 仍为 `0.4.19+7cedc7b`，`installedAt` 前后均是 `2026-12-21T02:56:35Z`。账号浏览器目录仍在，重装前后执行 `hifabu account check acc_qtkjdep6ya` 分别遇到 `net::ERR_CONNECTION_RESET` 与 `net::ERR_CONNECTION_CLOSED`，未能核验重装后登录态。

7. **首次卸载受测试方法干扰，结果无效。** `hifabu service uninstall` 退出 1，返回 `后台服务停机后端口 8787 仍在响应`。计划任务停到了 `Ready`，`Get-NetTCPConnection -LocalPort 8787 -State Listen` 显示监听 PID 为 12348。该进程在机器本地 03:13:44 以 `vk.mjs serve` 启动，早于任务计划最后一次启动的 03:14:07。后一次计划任务的 `LastTaskResult=1`，日志出现「守护进程已经在启动或运行」。worker 在暂停服务后仍运行 `hifabu publish list` 轮询，该命令会在后台服务不在时自动启动独立守护进程。这段轮询干扰了卸载测试。`app`、`node`、`bin\hifabu.cmd`、`vk.db` 和测试号浏览器目录均仍存在。

#### #1041 正式版 0.4.20 补测（2026-12-23）

同一台 Windows 测试机恢复网络后，依次做产品内升级、官网同版本重装、扫码与抖音补发，最后复测卸载。

1. **产品内升级通过。** 在 0.4.19 运行 `hifabu update --now`，退出 0，返回 `"updated": true`、`"display": "0.4.20+1eeacd5"`。`hifabu version --json` 显示 `installedAt=2026-12-23T12:12:00Z`，计划任务为 `Running`，`/today` 返回 `200`。数据库、账号浏览器目录和测试作品 `work_dfnebp2vtt` 仍在，`hifabu account check acc_qtkjdep6ya` 退出 0、返回 `state=ok`。有一次 `hifabu service status` 返回 PowerShell `ETIMEDOUT`，随后用 `Get-ScheduledTask` 和 HTTP 请求核对服务仍正常。
2. **官网同版本重装通过。** 重跑 `irm https://hifabu.com/download/install.ps1 | iex`，退出 0，打印「› 已重新安装 0.4.20（数据、配置、凭证和登录保留）」。`installedAt` 更新为 `2026-12-23T12:16:46Z`，`/today` 返回 `200`。数据库、浏览器目录和测试作品仍在，`hifabu account check acc_qtkjdep6ya` 退出 0、返回 `state=ok`。
3. **正常入口扫码通过。** 用保留的登录态打开作品管理页时，页面提示暂时无法打开。所有者就位后，执行 `hifabu account login acc_qtkjdep6ya --open`，退出 0、返回 `"opened": true`。Windows 桌面上打开「抖音创作者中心」，复用了原 Chrome PID 22620、调试端口 9688。所有者扫码后，页面进入 `/creator-micro/home`，显示「发布视频」「内容管理」。第一次 `hifabu account login acc_qtkjdep6ya --status` 在客户端等待 30 秒后超时，后台日志为 `[daemon] account.login.status ok 35447ms`。再次执行退出 0，返回 `{"state":"ok","mode":"manual","ok":true}` 的对应字段。此次打开时 `.vk-driver.json` 已存在，ACC-win-07 的标记缺失场景未在这轮真机补测复现。
4. **测试视频补发通过。** 扫码后，抖音创作者中心作品管理页返回 HTTP 200、业务码 0，现有 1 条作品，标题精确匹配 0 条。对原发布记录执行一次 `hifabu publish retry pub_xdv91gmndh`，退出 0，返回 `state=queued`、`runId=run_phoexz2cya`。记录里另有 12:37 UTC 创建、发起者未确认的重试 `run_77ytc7x0bg`，已失败且未产生作品 ID。此次补发的经过和结果如下。

   | UTC | 命令或接口 | 实测结果 |
   | --- | --- | --- |
   | 12:48:55 | `hifabu publish retry pub_xdv91gmndh` | `notify_pending → queued`，`reason=manual_retry` |
   | 12:48:55 | `GET /api/events` | `queued → auto_running` |
   | 12:50:15 | `GET /api/events` | `publish.published`，`auto_running → published`，事件 `evt_jm1hz95pa8` |
   | 发布后 | `GET /api/runs?group=win1041` | `run_phoexz2cya` 为 `done`、`last_error=null` |
   | 发布后 | `GET /api/publishes?platform=douyin&group=win1041` | `state=published`，`external_id=7722480904513277218`，错误字段仍带上一轮网络错误 |

   抖音作品管理页复核返回 HTTP 200、业务码 0，共 2 条作品，标题「测试 Hifabu 0.4.19 Windows #1041」精确匹配 1 条，作品 ID 与控制台一致。[抖音测试作品](https://www.douyin.com/video/7722480904513277218)

5. **卸载复测通过。** 先结束发布监测，单独运行 `hifabu service uninstall`，退出 0。返回 `ok=true`、`manager=schtasks`、`purged=[]`，`removed` 列出 `com.hifabu.daemon` 及安装目录的 `app`、`node`、`bin`。卸载后仅用 Windows 命令核对。`Get-ScheduledTask` 找不到该任务，`Get-NetTCPConnection -LocalPort 8787 -State Listen` 无监听，`Test-Path` 确认 `C:\Users\zhcic\.versekit` 已删除，当前用户 PATH 已无其 `bin`，`Get-CimInstance Win32_Process` 未发现本次测试的 Chrome 或守护进程。配置目录 `C:\Users\zhcic\.config\versekit`、数据目录 `C:\Users\zhcic\.local\state\versekit`、`vk.db` 和测试号浏览器目录均保留。

6. **卸载后重新安装及保留数据通过。** 为补测登录后恢复，再跑 `irm https://hifabu.com/download/install.ps1 | iex`，退出 0，打印「› 已安装 0.4.20」。`hifabu version --json` 显示 `0.4.20+1eeacd5` 和 `installedAt=2026-12-23T12:59:00Z`，`/today` 返回 `200`。`hifabu work show work_dfnebp2vtt` 退出 0，原发布记录仍为 `published`，作品 ID 仍为 `7722480904513277218`。第一次 `hifabu account check acc_qtkjdep6ya` 退出 1，报「连不上端口 9688 的 Chrome：fetch failed」。同一命令第二次退出 0、返回 `state=ok`。

#### #1041 重启后登录补测（2026-12-24）

所有者用重启后登录代替单独注销重登。操作前最后一轮远程检查中，Windows 会话日志记录 Session 1 于 12-23 11:44:11 UTC 登录，Explorer PID 8904 于 11:44:12 启动。`com.hifabu.daemon` 为 `Running`，最后启动于 12:59:14 UTC，监听 8787 的守护进程 PID 508 于 12:59:19 UTC 启动。

1. **重启后登录时后台自动启动通过。** 首次检查仅用 Windows 系统命令和本机 HTTP 请求。`Get-CimInstance Win32_OperatingSystem` 记录开机时间为 03:17:27 UTC。Windows 会话日志事件 21 记录 03:17:35.568 UTC 登录，Explorer PID 8820 于 03:17:36.064 UTC 在 Session 1 启动。`Get-ScheduledTaskInfo` 显示任务运行时间为 03:17:35 UTC，`Get-ScheduledTask` 显示状态为 `Running`。`Get-NetTCPConnection -LocalPort 8787 -State Listen` 记录监听进程 PID 19448，`Get-Process` 记录其于 03:17:42.837 UTC 在 Session 1 启动。此时 `/today` 返回 `200`，所有者与 worker 均未手动启动 Hifabu。
2. **桌面打开测试 Chrome 和保留登录通过。** 首次检查时，`Get-CimInstance Win32_Process` 未发现使用测试号浏览器目录的 Chrome。随后执行 `hifabu account login acc_qtkjdep6ya --open`，退出 0，返回 `"opened": true`。Chrome PID 22812 于 03:19:33.524 UTC 在 Session 1 启动，主窗口可见，标题为「抖音创作者中心 - Google Chrome」。没有重新扫码，`hifabu account check acc_qtkjdep6ya` 退出 0，返回 `state=ok`。
3. **实际版本和网络。** `hifabu version --json` 显示 `0.4.21+1eda7ac`、`installedAt=2026-12-23T19:00:24Z`，更新记录为从 `0.4.20+1eeacd5` 升至 `0.4.21+1eda7ac`。同时只读查询 Clash 的 `/rules` 和 `/connections`，看到 `douyin.com` 的 `DomainSuffix` 规则指向 `DIRECT`，实际 `creator.douyin.com` 连接命中该规则并走 `DIRECT`。

**ACC-win-06 补测通过。** 0.4.19 首测问题如上。0.4.20 补齐了扫码、发布、升级、同版重装、卸载及重装后的数据保留，0.4.21 用重启后登录核验任务计划的用户登录触发、可见 Chrome 和账号登录保留。

### 小红书发布：地理位置弹窗和扫码验证不再卡住（2026-12-23）

所有者 12-23，Mac 发布机：小红书「一直发布不成功」。经过是：先卡在网页申请地理位置权限，手动点掉；再卡在扫码安全验证，扫完之后流程停住，最后手动点了「发布」。代码里小红书发布没有处理这两种情况：没有预先设定位置权限；`publish()` 不识别安全验证，点「发布」后 120 秒没结果就离开发表页去笔记管理核对。

- [ACC-xhs-geo-01] 发布机打开小红书创作服务平台之前，用 CDP 把该站点的地理位置权限设为拒绝，页面不再弹「想要获取你的位置」；只对这个站点生效，不改账号 Chrome 的其他权限。设置失败不影响发布，但在经过里记一句。测试：假 CDP 断言在 `goto` 之前发出了权限设置且来源正确；设置报错时发布照常往下走。
- [ACC-xhs-verify-01] 小红书发布的任何一步（打开发表页、上传、填写、点「发布」之后）出现安全验证时，流程原地等人：把这个账号的 Chrome 窗口带到前面，不跳转、不刷新、不关窗口、不点页面，最多等 10 分钟；等待的时间不算进发布总时限（ACC-publish-05）和点「发布」后的 120 秒。程序不代替人做验证，也不尝试绕过。识别复用 `packages/driver-browser/src/web-list.mjs` 的现有判断，正文或标题里出现「安全验证」几个字不能误判。测试覆盖：点「发布」前和点「发布」后各出现一次、笔记正文含「安全验证」不误判。
- [ACC-xhs-verify-02] 等人期间，今天页和作品页这一行写「小红书要你扫码验证：在发布机打开的窗口里扫一下，扫完会自动接着发」，并发一条事件，飞书通道按事件推送一次。验证通过后这句话自动消失。测试覆盖出现和消失。
- [ACC-xhs-verify-03] 验证通过后自动往下走。在点「发布」之前出现的，接着做没做完的步骤，不重传视频。在点「发布」之后出现的，先等 30 秒看有没有发布成功的接口响应；没有，并且页面还停在发表页、发布按钮可用、另开一个标签页在笔记管理里严格核对（`strict`）确认没有这条，才再点一次「发布」，全程最多补点这一次。任何一项判断不了，就按 `result_unconfirmed` 处理，不补点。测试：扫码后自动成功（只点一次）、扫码后需要补点（共两次）、笔记管理已有这条（不补点）、笔记管理读不到（不补点，结果待确认）。
- [ACC-xhs-verify-04] 等待期间或扫码之后，人自己点了「发布」也算数：照样监听发布接口，拿到笔记 id 就记「已发布」，程序不再点。测试：人工点击产生的成功响应被认出，程序点击次数不增加。
- [ACC-xhs-verify-05] 10 分钟没人处理：点「发布」之前的记失败，点「发布」之后的记 `result_unconfirmed`；两种都写「小红书要扫码验证，等了 10 分钟没有完成」，带截图和事件，不自动重试。测试覆盖两种。

### 今天页：早就过期的旧作品单独收起（2026-12-23）

所有者 12-23：「这些视频都是早就发完了的，为啥一直停留在今天页」。截图里是 11-29 和 12-04 的两个作品，在平台上早已发过，卡片仍以「确认，按时间发」为主按钮，容易误点重发。「都处理完了」（ACC-done-02）藏在「⋯」里，所有者没找到。所有者同意下面的改法。

- [ACC-today-stale-01] 一个作品在今天页的待办里，每一条的计划时间都早于现在 3 天（72 小时）以上，这个作品就算旧作品；没有计划时间的条目按最后更新时间算；有正在发的条目、或有任何一条计划在 3 天内或将来，就不算。判断在 `packages/core/src/overview.mjs` 里做一次，页面只读结果。测试覆盖：全部过期、混有一条将来的、没有计划时间的、正好 72 小时、有正在发的。
- [ACC-today-stale-02] 旧作品的卡片写「这个已经发过了吗？」，直接露出的作品级按钮只有「都处理完了」，行为同 ACC-done-02；「现在就发」收进「⋯」，不再出现「确认，按时间发」（时间已过，点了等于立刻发）。从「⋯」点「现在就发」要先确认一次，写明会发到哪几个平台、已经发过的会重复。各平台自己的处理按钮保留。测试覆盖按钮位置和确认这一步。
- [ACC-today-stale-03] 旧作品全部放在今天页最下面的「早就过期的作品（N）」里，默认收起，点开才看到卡片；不和当天要处理的混排。没有别的待办时，上面照常显示「今天没有要你处理的」。N 为 0 时整段不出现。页面仍然至多一个深色主按钮（ACC-v3-fid-05）：有当天待办时，旧作品卡片上的按钮是描边。各处计数口径不变。测试覆盖：只有旧作品、新旧都有、没有旧作品。

### 登录状态检查比等待时间长时不误报超时（2026-12-23）

来自 #1041 真机：Windows 上第一次运行 `hifabu account login --status`，守护进程用了 35447 毫秒才答完，命令行只等 30000 毫秒，报「守护进程 30000ms 没有响应」，实际登录是好的。

- [ACC-login-status-01] `account.login.status` 和 `account check` 在命令行一侧的等待时间放宽到 90 秒，其他命令的 30 秒不变（`account check` 于 2026-12-24 加入：视频号等首页最多 60 秒，命令行只等 30 秒会先报「守护进程没有响应」，看不到真正的原因）。超过 90 秒仍没答复时，前者写「登录状态还没查完，稍后再查一次」，后者写「账号检查还没完成，稍后再查一次」，都不说登录失败，命令行也不改账号的登录状态。测试：假守护进程 35 秒后才答复（用假时钟或可注入的等待时间，不真等）时拿到正常结果；超过上限时是上面这句话；别的命令仍按 30 秒超时。

### 用户反馈第一批（2026-12-24）

所有者 12-24 同意做。产品依据是 `docs/design/feedback/`（页面对照 `feedback.html?b=1`），技术依据是 `docs/adr-0006-user-feedback.md`，拆单见 `docs/roles/FEEDBACK-BATCH1.md`。产品条目和 `docs/design/feedback/ACC-BATCH1.md` 同文，有出入以本节为准。第一批只做提交、管理页、我的反馈，状态由所有者手动改；不做每日评估、汇报、自动开单、合并重复、邮件、插件主动提醒，页面上不出现还不能用的按钮。

顺序：隐私页先上线并核对过线上内容，才能打开提交入口。仓库是公开的，截图、测试样例和问题单只用演示数据。

- [ACC-userfb-privacy-01] 隐私页写明：反馈收哪些内容（文字、截图、插件版本、操作系统、账号邮箱）、用来做什么、第一批只由 Hifabu 的人查看、不交给 AI 模型（以后要启用 AI 评估，会先更新隐私页并重新告知）、处理完 90 天后删除且最长 1 年、用户可以自己撤回并删除。这一版上线之前，线上的提交入口是关着的，提交时说「反馈功能还没开放」，不丢用户写的内容。
- [ACC-userfb-privacy-02] 隐私页真的上线了才算：由协调器部署静态页后，记录公开地址、生效版本、核对时间和逐项核对结果。只合并源文件、只看到返回 200、看到的是旧缓存，都不算。隐私页带一个政策版本标识，提交入口按它核对（见 ACC-userfb-api-02）。原有的删号承诺保留。
- [ACC-userfb-submit-01] 用户说「提个问题」「我有个需求」这类话时，插件整理出标题、现象和附带信息，先给用户看要发出去的全部内容，用户同意后才发。没同意时不向服务器发送任何内容。
- [ACC-userfb-submit-02] 发送前写明「会发给 Hifabu，由 Hifabu 的人查看」；有截图时提醒检查截图里有没有不想给人看的内容。第一批不把任何反馈内容发给 AI 模型；第二批开始前先改这句话和隐私页。
- [ACC-userfb-submit-03] 发送成功后给出反馈号（F-21 这种写法）和查看进度的地方。同一次提交因断网重发时，只产生一条反馈、一个号。
- [ACC-userfb-submit-04] 截图没传上去时，文字照样收下，明确告诉用户缺了哪张图、怎么补；不能说成全部成功。
- [ACC-userfb-submit-05] 没登录、断网、超过大小或次数限制时，各说清原因和下一步，用户写的文字不丢。
- [ACC-userfb-submit-06] 问已发作品的播放、评论等数据时，仍走原来的数据反馈技能，不会被当成提问题；反过来也一样。两边各有至少 5 句说法的测试。
- [ACC-userfb-admin-01] 只有所有者能打开；普通用户和没登录的人看不到页面，也读不到接口里的任何内容。
- [ACC-userfb-admin-02] 页面标题说清有几条新反馈，不出现「汇报」「评估」。进度板分「新收到、待补充」「在做」「已发布」三列，对方已补充的排在第一列最前面并标出来，下面收起「暂不做」。手机上改为上下排，390 宽度没有横向滚动，按钮不小于 32px。
- [ACC-userfb-admin-03] 点开一条能看到原话、截图、提交时间、版本、系统和经过。截图只有所有者和提交的人能打开，拿到图片地址的其他人打不开。
- [ACC-userfb-admin-04] 每条只突出一个主按钮：已收到是「排进开发」，已排期是「开始做了」，处理中是「标为已发布」。排进开发要写依据（问题单号或一句话）；标为已发布要选改了哪些地方（插件、发布机、网站，可多选），每个写版本或上线时间，再写一句怎么确认的，缺一项就不能提交并说明缺什么；「不做」必须写原因，页面写明对方会原样看到；「问提交的人」必须写问题。依据和确认办法对方看不到。
- [ACC-userfb-admin-05] 反馈里的文字按纯文本显示，里面的 HTML、脚本和链接都不会被执行。
- [ACC-userfb-admin-06] 一条都没有时说明反馈从哪来；读取失败时写明没读到并能重试，不能显示成「还没有反馈」。
- [ACC-userfb-admin-07] 改错了能「改回上一步」，必须写原因，记在经过里，对方看到的状态一起改回，对方已发来的补充不丢。两个页面同时改同一条时，后改的那个提示刷新，不覆盖前一个。
- [ACC-userfb-mine-01] 用户只能看到自己提的；用别人的反馈号访问时，和这条不存在的结果一样。
- [ACC-userfb-mine-02] 状态词只有：已收到、需要补充、已排期、处理中、已发布、暂不做（「评估中」第二批才用）。看不到所有者写的依据、确认办法、改回原因和别人的信息。
- [ACC-userfb-mine-03] 「需要补充」排在最上面，写明缺什么，能直接补文字和截图；补完后回到「已收到」，管理页标「对方已补充」。只补了截图却全部没传上去时，仍是「需要补充」，并说明哪张没传上。
- [ACC-userfb-mine-04] 「已发布」按改了的地方写明怎么用上：插件写版本号，发布机写版本号和「在发布机上更新」，网站写「刷新就能用」。改了几处就写几处。下面写一句：还是不行就再提一条，写上这条的反馈号。
- [ACC-userfb-mine-05] 排期前用户可以撤回；撤回前写明原文和截图会删掉、不能恢复。排期以后不能撤回，但能单独删掉原文和截图，处理进度照常。撤回或删除后，页面和接口都读不到原文和截图。
- [ACC-userfb-mine-06] 删除账号时，这个账号的反馈原文和截图一起删掉；到期的（处理完 90 天，或提交满 1 年）自动删掉，有用假时钟跑的测试。备份里的保留时间与隐私页写的一致。
- [ACC-userfb-store-01] 反馈存进单独的 `feedback.db`，截图放单独的私有目录，账号库里不存原文和图片。同一用户、同一请求号、同样内容只写一次、只扣一次额度；内容不同报冲突，原记录不变。起始限额写在一处、可以调：每人每 10 分钟 3 条、每天 10 条、未处理 20 条，全站每天 200 条，每条 4,000 字；每条反馈 3 张图（原提交和历次补充合计）、每张 4 MiB、每人 100 MiB、全站 2 GiB。并发提交不会冲过限额。旧库和重复启动不丢数据；反馈库打不开时，登录、机器刷新、直接交付不受影响。
- [ACC-userfb-store-02] 到期和删号清理：处理完 90 天、提交满 1 年，取较早的那个，没结案的也算；先禁止读取再删文件。撤回和删除原文立刻生效，之后的重试不能让内容回来。删号时一起删，沿用 ACC-cloud-11 的持久清理记录；文件删不掉或中途重启能接着清，不误报成功，不影响别的用户。反馈库和截图第一批不进每日备份，隐私页照此写。用假时钟测试跨年、过期前后、删号和上传同时发生、文件删除失败、进程重启。
- [ACC-userfb-api-01] 命令只在 `packages/core/src/commands.mjs` 定义，先通 CLI 再接页面，CLI 和 HTTP 的权限、返回、错误码、人话、事件一致。文字从标准输入传。制作机和本人网页会话只能操作本人的；发布机、没登录、令牌过期、伪造用户参数、跨站写入一律拒绝；别人的反馈号和不存在的返回一样。所有者命令只有所有者能用。状态只由一个迁移函数改，核对旧状态和修订号，非法迁移拒绝，状态和事件同一事务写入；双击只生效一次。逐个状态测试允许和拒绝的迁移（规则见 ADR-0006 §4.2 第一批部分）。
- [ACC-userfb-api-02] 提交入口默认关。只有配置里写的政策版本和已核验的一致才打开；没配置、写错或版本不匹配时，新提交、补充、补传都拒绝并说「反馈功能还没开放」，查询、撤回、删除、到期清理照常。
- [ACC-userfb-image-01] 截图单独上传、单独限大小和超时，服务端按实际收到的字节数限流。只收 PNG、JPEG、WebP，核对真实类型、尺寸和完整性，去掉定位等附加信息，处理不了就拒收那一张。完整性核对到文件结构为止：传到一半断开、尾部被截、声明长度与实际字节对不上、缺结束标记、段或块越界都拒收；不要求服务端解码 JPEG、WebP 的压缩像素，结构和长度全部自洽、只有压缩内容残缺的特制文件可以收下（服务端没有图片解码库，也不会解码它）。没有公开地址，只有本人和所有者能取，响应不缓存，日志里没有原文和图片；设备退出、撤回或删号后旧地址取不到。测试：4 MiB 整和多 1 字节、第 4 张图、伪装类型、截断、超大像素、路径穿越、断线补传、并发补传、磁盘不足。
- [ACC-userfb-plugin-01] 插件只上传用户选定并确认过的图，不自己找文件；选好后文件被换掉要重新确认；目录和越界链接拒绝。Mac 终端、桌面版、Windows 三处各实测粘贴的图能不能取到原文件，逐处记录结果，取不到就让用户选文件或到网页补传。技能名不和作品数据的 `feedback` 重名。打包后的 `hifabu.mjs` 能重建出同样内容，不超过 256 KiB；按 ACC-maker-03 拆出 `user-feedback.mjs` 时，两个文件都按这条要求。
- [ACC-userfb-open-01] 分步开放：先部署关着入口的服务和代理，再核对隐私页，最后打开。代理只精确放行用到的页面和命令，上传单设大小和超时，样本管理接口仍只有本机能访问；登录、统计、配对、下载照常。开放前用临时目录、演示账号和假时钟走完两条反馈：甲，提交 → 提问 → 补文字和图 → 排期 → 处理 → 多处发布 → 改回上一步 → 再次发布 → 删掉原文和截图（进度还在，此时撤回被拒）；乙，提交 → 排期前撤回。两条走完后删号，再重启服务，已删的内容不会回来。全程没有模型、开单、邮件调用。出问题先关新提交，已收的仍能看、能删、能到期清理。部署前先告诉所有者（协调器做，不计 pass/fail）。

命令、身份、按钮、失败码和证据对照（命令名可在实现单里调整，调整时同步改这张表）：

| 命令 | 谁能用 | 页面按钮或入口 | 主要失败码 | 证据 |
|---|---|---|---|---|
| `feedback.submit` | 制作机、本人网页会话 | 插件里确认后发送 | `feedback_login_required` `feedback_unreachable` `feedback_conflict` `feedback_rate_limited` `feedback_full` `feedback_closed` | 重发只有一条；没同意时没有请求 |
| `feedback.image` | 同上（取图另加所有者） | 补传截图；详情里看图 | `feedback_image_rejected` `feedback_image_failed` | 边界大小、缺图补传、别人取不到 |
| `feedback.list` `feedback.show` | 同上，仅本人 | 我的反馈 | `feedback_not_found` | 两个账号交叉访问 |
| `feedback.reply` | 提交者本人，仅「需要补充」时 | 补充并发送 | `feedback_state_conflict` `feedback_closed` | 回到「已收到」；只有图且全失败时不变 |
| `feedback.withdraw` | 提交者本人，排期前 | 撤回 | `feedback_state_conflict` | 原文和图立刻读不到 |
| `feedback.erase` | 提交者本人 | 删掉原文和截图 | `feedback_not_found` | 进度保留 |
| `feedback.admin.list` `feedback.admin.show` | 所有者 | 管理 → 反馈 | `forbidden` | 普通用户和没登录的读不到 |
| `feedback.admin.ask` | 所有者 | 问提交的人 | `feedback_state_conflict` | 没写问题不能发 |
| `feedback.admin.move` | 所有者 | 排进开发、开始做了、标为已发布、不做 | `feedback_state_conflict` `feedback_evidence_required` | 缺一项说明缺什么；两页同改提示刷新 |
| `feedback.admin.undo` | 所有者 | 改回上一步 | `feedback_state_conflict` | 回到真实前态，补充不丢 |

拆单对应：隐私页 privacy-01、02；存储 store-01、02，mine-06；命令 api-01、02；截图 image-01；插件 submit-01 至 06，plugin-01；页面 admin-01 至 07，mine-01 至 05；开放 open-01。存储、命令、截图、插件、开放这几单另列 ACC-arch-09 并答六问。

#### 反馈号带用户名前缀（2026-12-26，#1217）

所有者 12-26 要求：反馈号带上用户名前缀，一眼看出是谁提的。库里没有名字，用户名取邮箱 @ 前面的部分。

- [ACC-userfb-name-01] 「我的反馈」、反馈管理页和插件里，反馈号显示为「用户名-F-3」，用户名取账号邮箱 @ 前面的部分，已有的反馈也一样。接口的 `id` 和库里的主键仍是 `F-3`，带前缀的写法放在另一个字段 `displayId`。测试：升级前后主键、消息、截图、经过的引用不变；查不到邮箱时显示 `F-3`。
- [ACC-userfb-name-02] 查看、补充、补图、撤回、删除和管理操作，`F-3` 和「任意前缀-F-3」指向同一条，以结尾的编号为准，前缀写错不影响结果，也不参与权限判断。别人的反馈不论带不带前缀，返回都和不存在一样。测试含 `x-F-9-F-3`、`a.b+c-F-3`、含 `/` 和中文的前缀、`F-0`、`F-3x`、超过 512 字符。
- [ACC-userfb-name-03] 列表里用户名超过 14 个字符时留前 13 个加「…」，`-F-编号` 永远完整，`title` 放完整写法；详情页写全，可以折行。前缀去掉控制字符和不可见的方向字符，清理后为空就只显示 `F-3`；含 HTML 的前缀按纯文本显示。390 宽度下没有横向滚动。
- [ACC-userfb-name-04] 网址、请求路径、服务日志、未登录可见的页面和公开问题单里只出现 `F-3`。在管理页选中并复制反馈号，得到的是 `F-3`。前缀只有所有者和提交者本人能看到。
- [ACC-userfb-name-05] 用实际发布的 0.3.34 版插件对着新服务，能完成提交、补图、查看、补充、撤回，输入纯 `F-3` 正常；不要求旧插件认带前缀的写法。新插件对着没有 `displayId` 的旧服务，显示 `F-3`，不报错。

### B 站：断网不算登录过期，可能已投稿就不重投（2026-12-25，#1193）

来由：用假凭证实测 biliup 0.2.4，续期时连不上网和中途断开，报错里的网址都带 `passport-login`，被按字样判成登录过期。同一处代码在投稿后断线时报 `unknown`，队列会自动重投，可能发出两条。

- [ACC-bili-auth-01] 只凭明确证据判 B 站登录失效：业务码 `-101`、HTTP 401、凭证文件缺失或缺少必要字段，以及续期接口明确返回的 `-400`。`-400` 只在续期这一步算登录失效，投稿和采集里的 `-400` 不算。先看状态码，再解析正文：HTTP 401 不管正文是空的还是解析不了，都算登录失效。除此之外，连接失败、超时、断开、5xx、返回内容无法解析，都不改账号状态。不在网址、命令行、文件路径和日志行里找字样。原有的风控暂停不变。测试覆盖 HTTP 401 加空正文、HTTP 401 加非 JSON 正文，以及三种实测报错原文：连不上网、中途断开、续期被拒（日志行加 `{"code":-400,…}`）。
- [ACC-bili-auth-02] 续期遇到网络错误，在一次检查或一次发布里有限重试，次数写在一处；续期的超时（60 秒）真正传给 biliup 子进程。检查时重试用完，账号保持原状态。发布前续期用完重试，这次不上传，留下脱敏的错误和事件，由队列按现有次数重试，两层重试不相乘。发布前续期被明确拒绝，按登录失效处理，不上传。
- [ACC-bili-auth-03] 只有确定还没投稿的失败才自动重试；封面上传失败改用默认封面，也只限这种情况。上传命令已经启动、又不能确定没投稿的（断网、超时、子进程异常、回执里没有 BV 号、查列表失败），最多只读核对一次。标题相同或包含不算核对成功；不能唯一确认就转 `result_unconfirmed`，提示去 B 站创作中心核对，不自动重试，不降级，不标登录过期。core 超时先返回、进程中断后租约重领，也不重投。测试用假 biliup 配真实队列，模拟：服务端已收稿后断线；没有 BV 号且查列表失败；列表里有同名稿件；超时；租约重领。每种都推进退避时间，断言投稿命令总共只调用 1 次，结果是待确认，没有账号过期事件。另测续期失败时投稿命令调用 0 次。
- [ACC-bili-auth-04] 取样时发现 B 站网页登录掉了，只提示取样要重新登录网页，不改账号的登录状态，发布和采集照常；直接报登录失效、超时后诊断为登录页，这两条入口都覆盖。其他平台的取样行为不变。
- [ACC-bili-auth-05] 被标成过期、凭证文件还在的 B 站账号，仍按现有周期检查；检查通过就恢复正常，采集随之继续，不要求扫码。测试用假时钟从过期走到恢复。
- [ACC-bili-auth-06] 检查、采集、发布、取样产生的登录事件带来源；有平台业务码或 HTTP 状态时一并带上，凭证缺失时写明缺失，不编造平台码。事件、错误和日志里没有凭证内容、命令行、本机路径和组件的原始输出。

### 出口位置：查不到不等于恢复（2026-12-25，#1200）

来由：账号在境外被暂停后，只要一次探测失败，状态就从「暂停」变成「查不到」，被当成已恢复，队列重新领取，而出口可能仍在境外。ACC-v3-egress-06 要求「探测到位置回到基线才自动恢复」，这里把查不到的情况写死。

- [ACC-egress-hold-01] 账号因出口国家不同而暂停后，只有两种情况解除：之后一次成功的探测，测到这条线路的国家等于这个账号平时的国家；或者用户按现有做法明确确认用新位置。同国换城市算回来了。探测失败、超时、没有位置库、查不到国家，都继续暂停，不设超时放行：队列不领取这个账号的任何任务，取样照旧拒绝，不发「已恢复」事件，「等发布机复查」的标记也不清掉。位置库下载成功本身不解除，要再测到平时的国家。重新登录、体检恢复正常都不等于确认换国家（这是 ACC-v3-egress-08 对已暂停账号的例外）：保留原来平时的国家和等待标记，登录时的探测按普通探测判断，是否暂停以探测返回、写库那一刻为准。较早发起、较晚返回的探测结果不能覆盖更新的结果。原来没有暂停的账号，查不到位置时照旧不暂停，登录时照旧记下平时的国家。测试覆盖：暂停后在境外重新登录、体检恢复、登录时探测失败，都不改平时的国家、不清等待、不报恢复；登录时测到回了平时的国家，恢复一次；迟到的旧结果不解除暂停。
- [ACC-egress-hold-02] 暂停记在发布机本机库里，和最近一次探测结果分开存。重启后、第一次探测完成前仍然暂停。从旧版本升级时，在旧的探测结果被覆盖、登录改基线、队列第一次领取之前，按旧数据判断出的暂停要先接续下来，连同等待标记和上次测到的国家；没有等待标记的也要接续。接续和完成标记在同一个事务里，可以重复启动，不重发「位置变了」事件。旧数据最后一次就是查不到、又没有可靠的暂停记录的，按原来没有暂停处理，不凭历史事件猜，也不发「已恢复」，启动后尽快复查，测到另一国立即暂停。账号被移除后，对应的暂停记录一并清掉。确认用新位置时，这个账号对应线路的最新一次探测必须成功并且有国家，上次测到的国家只用来显示；整组确认要先检查全部账号，有一个查不到就整次拒绝，不写入一部分，命令行带 `--yes` 也一样，并说明原因。测试覆盖：旧版已跨国且没有等待标记 → 升级后首次探测前尝试领取 → 首次探测超时 → 再重启，始终不领取；旧数据为查不到、历史里有「位置变了」或「已恢复」事件的两种情况；同组一条线路查到、另一条查不到时整次拒绝。
- [ACC-egress-hold-03] 暂停期间又查不到位置时，网页、命令行和结构化返回都仍显示暂停，把「现在查不到」「上次测到的国家」「平时的国家」分成不同字段，不把上次的国家当成现在的；写明「这次没查到位置，先继续暂停」，不显示成正常或已恢复，也不写「不会因为位置变了暂停发布」。这时不能确认用新位置，写明原因。提示和按钮按 ACC-egress-auto-04（2026-12-26 改，原来写「版面和按钮不变」）；查不到时仍明确写「这次没查到位置，先继续暂停」。测试用假时钟和假探测跑完整一串：平时的国家 → 另一国 → 超时 → 没有位置库 → 重启 → 另一国 → 平时的国家。从暂停生效到有效解除之间，实际跑队列领取发布、采集、列表和检查，这个账号领取次数为 0，取样被拒绝；另一条线路的账号照常领取；恢复后原来的任务可以领取，「已恢复」事件只有 1 次。

### 位置变了：自动复查，不用点（2026-12-26，#1194 第一部分）

来由：国内平台因为开着代理被暂停后，用户关掉代理还要回来点「再查一次」。改成发布机自己查，用户只在真的换了地方时才点。暂停和恢复的规则（ACC-egress-hold-01、02）不放宽。

- [ACC-egress-auto-01] 只要有账号因位置变了暂停，发布机就每 1 分钟复查一次，不需要点按钮、打开页面或先记「等复查」；全部解除后回到 10 分钟一次。暂停由手动复查或登录时的探测产生的，从那一刻起 1 分钟内复查，不等完原来的 10 分钟。重启后仍有暂停的，同样按 1 分钟查。间隔按两次探测的开始时间算；探测有超时，不叠加、不积压，也不因为正在下载位置库而推迟。连续暂停多日仍是每分钟一次，每台发布机共用一次探测，不重复启动浏览器，不累积标签页。离线模式照旧不探测；停止后台服务后不再有定时探测。测试用假时钟和假探测，覆盖定时探测、手动复查、登录三种来源，以及重启、探测变慢、位置库下载中和停止。
- [ACC-egress-auto-02] 自动复查不改变解除条件。测试用假时钟和真实队列跑完：中国 → 美国 → 超时 → 没有位置库 → 重启 → 日本 → 中国，全程没有人操作。从暂停到最后一步之前，这个账号的发布、采集、列表和检查领取次数都是 0；测到日本仍然暂停，显示的位置换成日本；最后「已恢复」事件只有 1 次，原来的任务可以领取。同一个账号还有登录失效、风控暂停或用户手动暂停的，位置恢复不解除它们。位置恢复只解除位置造成的暂停，不改变发布状态，不重新排队结果待确认的稿。
- [ACC-egress-auto-03] 「是我换了地方」的确认只对当时显示的那一次暂停有效。确认码由发布机签发，绑定本次暂停、目标账号集合、各账号平时的国家和当前国家，成功后失效。只有之后都是成功的探测、且上述内容都没变时，才允许探测版本变化，不让用户白点一次。期间出现查不到、恢复后再次暂停、国家变了又变回来、平时的国家变了或账号增减，旧确认一律失效：整次拒绝，平时的位置、暂停和队列都不变，返回可识别的错误码，页面换成最新的位置，从第一步重新问。比对和写入在同一个写事务里。网页和命令行共用同一套校验：命令行不带确认码时（包括只给 `--yes`）只列出待确认的账号、新位置和确认码，不改状态；旧页面不带确认码的请求被拒绝，提示刷新页面。测试覆盖每种失效情况（含「美国 → 中国 → 美国」）、版本变但内容没变、旧确认重放、两人同时确认，以及国内、海外两条提示互不误确认。
- [ACC-egress-auto-04] 提示照设计稿：系统页「这台发布机」最上面和今天页最上面的待办，对同一状态说法一致；平时都不显示。国内平台暂停时，标题写「国内平台先停发：这台电脑现在的网络位置在<现在>，平时在<平时>」，说明写「如果开着 VPN 或代理，关掉就行。发布机会每分钟检查一次，确认位置恢复后自动接着发，已确认的稿不会丢。」海外平台因为国家变了暂停时，标题写「海外平台先停发：现在的网络位置在<现在>，平时在<平时>」，说明写「如果换了代理线路，切回原来的线路就行。发布机会每分钟检查一次，确认位置恢复后自动接着发，已确认的稿不会丢。」，不叫用户关代理。两类同时暂停时分成两条，互不混写，每条各有自己的按钮，只处理对应的账号；多个账号平时的位置不同，逐个写出。查不到时写「现在查不到，上次在<位置>」，并写明「这次没查到位置，先继续暂停」，不出现「?」或空白；没有上次的位置就只写「现在查不到」。不断定用户开着代理，不出现「出口」「直连」「分流」。每条只有「是我换了地方」一个按钮，点了再确认一次并写出后果；查不到时按钮不能点，旁边写明原因；没有「再查一次」。页面开着时，恢复后提示自己消失，不用刷新。命令行 `hifabu egress recheck` 和 `hifabu egress wait` 仍可用，`wait` 不再影响复查快慢。测试覆盖国内、海外、两类同时、多个账号多种位置、查不到和恢复。

### 自动选路和共用传输（2026-12-26，#1194 第三部分，ADR-0008）

`legacy` 是现在的走法，`auto` 是新走法。这一节只写选路、传输和诊断；位置检查、网络等待和打开方式另写。自动化测试全部隔离，不碰真实账号、平台和代理设置；启用前的真机实测列在 ADR-0008。

- [ACC-net-route-01] 默认 `legacy`，正式程序进不了 `auto`。新装、升级、配置缺失，或有人在配置文件、环境变量里写了 `auto`，都按 `legacy` 运行，只有测试能注入 `auto`。测试：旧配置升级并重启两次，方式不变；假系统设置里有代理时，官方接口的走法和改动前一样。
- [ACC-net-route-02] `auto` 下国内固定直连。环境和假系统设置都有代理时，抖音、小红书、视频号、B 站的浏览器都带 `--no-proxy-server`，B 站的 Node 请求直接到达假目标，假代理收到 0 次。设了 `HIFABU_DOMESTIC_PROXY=system` 时，国内线路是 `route_unknown`，浏览器、Node 和 biliup 都不启动或不发请求，并写明是这个变量造成的。
- [ACC-net-route-03] `auto` 下 biliup 固定直连。假 biliup 记录环境：续期和投稿都没有继承到任何代理变量（大小写都算），并带约定的直连设置。
- [ACC-net-route-04] 海外选路用表格测试覆盖：仅环境、仅系统、两处相同、写法不同但等价、两处不同、大小写变量冲突、两处都明确没有代理。两处不同和变量冲突得到 `route_unknown`，假代理和假目标都收到 0 次请求。
- [ACC-net-route-05] 读不到不当成没有代理。读取失败、读取结果为空、明确没有代理，分别得到不同结果，只有最后一种可以用系统网络。PAC、SOCKS、带账号密码、地址无效、命令超时、无权限、输出损坏、静态代理和 PAC 同时存在，都是 `route_unknown`，请求数为 0，原因各不相同。Windows 只开自动检测时，不能确定没用到自动发现的代理，就是 `route_unknown`。支持的代理只有 HTTP CONNECT 和用 TLS 连接的 HTTPS CONNECT，两种各有测试。
- [ACC-net-route-06] 例外名单不拆开一条发布。精确主机、子域、端口、`*` 和 IPv6 都有样本。平台的已知主机只命中一部分时不发。全部命中时直连；平台随后返回没命中的上传主机，提交前停止并说明原因，提交后按 ADR-0007 处理，对这个主机的直连和代理请求都是 0 次。
- [ACC-net-route-07] 代理失败不直连。假代理分别拒绝连接、返回 407 和 502、收下 CONNECT 后不回应、隧道中途断开，假目标收到的直连都是 0。传输层不自动重试，不跟随重定向。用假时钟验证超时后结束。
- [ACC-net-route-08] YouTube 一次发布只走一条线路。续期、建会话、分片、查进度、回读、封面、字幕、播放列表都由代理甲收到。传第二片时把假系统设置改成代理乙，乙收到 0 次；下一条稿才用乙。
- [ACC-net-route-09] TikTok 一次发布只走一条线路。官方接口的续期、查创作者、init、分片、轮询同上，直接发布和草稿箱各测一次。网页版用假 Chrome 核对启动参数，发布中改设置不重启浏览器。
- [ACC-net-route-10] 续期不串线路，也不重复用旧令牌。不同线路不共用正在进行的续期；同一凭证跨进程也一次只有一个续期在跑，等到的一方先重新读最新凭证和应用版本，令牌已换过就不再续。假授权服务记录请求次序和来源代理。两个适配器各测：两个进程同时续期、续期时令牌换新、等待期间更换应用凭证，旧 refresh token 都只用过一次。上一次续期请求可能已经送达、新凭证却没保存就中断时，不适用「只用过一次」，按平台处理：YouTube 沿用已保存且未明确失效的 refresh token；TikTok 在 `auto` 下停止自动续期并提示重新授权，在 `legacy` 下对同一份旧令牌最多再试一次，次数跨进程和重启有效，再次中断也不再试。`legacy` 下，中断后的恢复尝试按恢复进程原有的代理设置发出，允许与上一次请求的线路不同。前一次续期必须已经结束或持有进程已经退出，不得并发使用同一凭证，不得因换线路、换进程或重启重新获得恢复次数。该例外只适用于令牌续期，不允许正在进行的发布换路或重新投稿。测试覆盖平台已换令牌但本机没保存、恢复尝试再次中断。
- [ACC-net-route-11] 先看提交记录，再选路。重领、清扫和重启恢复时，已有提交记录的稿不重新建会话、不增加重试次数。`auto` 下，线路指纹在不可逆动作之前和提交记录一起存下，存不下就不提交。指纹相同、适配器支持只读查询且有所需的平台编号时，查询一次；其余情况（没有指纹、读不到线路、指纹不同、不支持查询、没有编号）查询 0 次，转 `result_unconfirmed`。各种情况的再次提交次数都是 0。`legacy` 下的恢复行为和 ACC-intl-submit 各条一致。
- [ACC-net-route-12] 换线路不打断在用的浏览器。`auto` 下，实例有标签时请求另一条线路，原标签仍可用，原进程不退出；标签关闭后再打开才用新线路，等不到就报错，不强关。线路不明时不启动浏览器。
- [ACC-net-route-13] 不泄密。用含假密码、PAC 令牌和内网主机名的样本触发每种错误，搜索数据库、日志、事件、命令的结构化返回、HTTP 返回、错误自有字段、`cause` 和浏览器标记，都没有这些内容，也没有代理的主机和端口。只有在发布机本机运行 `hifabu doctor --human` 时，显示去掉账号密码的主机和端口。
- [ACC-net-route-14] 诊断说的是后台。命令行和后台环境不同时，`hifabu doctor` 显示后台实际会用的线路和来源；后台没运行时写「未知」，不拿命令行的环境代替。命令行、HTTP 和网页读同一份判定结果，结构化返回只有来源、协议、是否可用和原因。只开了系统代理、官方接口却会直连时，给出提醒。诊断只读，不改线路，不加页面。

### 插件自动更新和手动升级（2026-12-26，#1213）

来由：第三方市场默认不自动更新，用户会一直停在旧版。设置的写法、异常情况和手动升级步骤已在隔离环境实测（见 #1213）；Claude Code 在后台真的把插件升上去，还没有证实，要在发布前用已登录的会话实测，没通过之前不对外说已经能自动升级，也不取消手动升级的提醒。

- [ACC-plugin-update-01] 询问时机：首次业务请求成功后才问，三个技能共用一次询问记录，记在插件数据目录。只在自动更新没有设置过、市场来源正确、而且允许修改时问，并说明这是持续的自动更新授权和怎么关闭。用户明确同意后，才通过正常的权限机制修改。拒绝、权限被拒、用户后来自己关掉，都不再主动问；业务请求失败时不问；已经是 `true` 或 `false` 的不问。「现在更新一次」和「以后自动更新」分别授权。离线评测和单测覆盖这些情况。
- [ACC-plugin-update-02] 修改范围：配置目录优先取 `CLAUDE_CONFIG_DIR`，没有才用 `~/.claude`。只改用户级 `settings.json` 里现有的 `extraKnownMarketplaces.hifabu`，条件是来源正是 `https://hifabu.com/plugin/marketplace.json`，只动 `autoUpdate` 一个字段。写入前再核对一次来源和原值，已被用户或其他进程改过就停止；写完重新读取，确认其他设置都没变，才说已打开。不新建市场条目，不直接改 Claude Code 内部的缓存文件。有测试。
- [ACC-plugin-update-03] 不能修改时：设置缺失、JSON 损坏、条目缺少来源或来源不符、文件或目录不可写、权限被拒、组织策略限制，都不修改、不绕过、不改文件权限、不说成功，用一句话说明原因。文件只读时按只读处理，不借用能改写只读文件的命令。环境变量关掉了自动更新，或无法确认实际生效时，不因为配置写着 `true` 就停止提醒新版。业务结果不受影响。每种情况有测试。
- [ACC-plugin-update-04] 手动升级：用户同意后依次刷新市场、更新插件、核对实际安装的版本。目标是可信的最新发布版本；市场刷新失败、清单仍是旧的、安装的版本没到目标，都不报升级成功，不以退出码或「已是最新」为准。成功后说明当前会话有没有加载新版，没有就提示输入 `/reload-plugins` 或重开会话。测试覆盖旧版升新版、市场缓存造成的误报、断网但退出码为 0、清单滞后。
- [ACC-plugin-update-05] 更新检查：超时 3 秒，失败后 1 小时才重试，成功后每天一次，并发时只查一次。离线模式、提问题的预览和纯本地操作不联网。检查成功与否都不影响业务结果和输出。用假时钟和假服务测。
- [ACC-plugin-update-06] 更新检查和自动更新设置拆到 `plugins/hifabu/lib/plugin-update.mjs`，条件和 ACC-maker-split-01 相同：可读、不压缩、不超过 256 KiB，带两种 SHA-256，构建两次结果相同；扫描断言、版本记录和发布包都包含它。删掉这个文件后，交付、登录、作品数据和提问题的命令仍能运行。

### 交片时给每个平台定发布时间（2026-12-26，#1215）

来由：用户一次交很多期，想在交片时就把每个平台的发布时间定好。时间只是建议，没人确认，到点也不发。先拆插件文件（split-01），再做其余几条。

- [ACC-maker-split-01] 作品数据部分拆成单独的文件，用到作品数据的命令时才加载，共用的能力由主文件传入。每个文件各自可读、不压缩、不超过 256 KiB，文件头带两种 SHA-256，构建两次结果相同；扫描断言、版本记录和发布包都包含全部文件；不新增运行时依赖。删掉这个文件后，交付、登录和提问题的命令仍能运行，作品数据命令说明缺了文件。拆分前后各命令的输出一致。
- [ACC-publish-at-01] 清单可选字段 `cuts[].publish_at`，键为平台，值为带时区偏移的 ISO 8601 时间；`schema` 仍为 `hifabu.delivery/1`。缺时区、日期不存在（如 2 月 30 日）、平台不认识或不在这支的 `platforms` 里时，预览和正式交付都报 `invalid_publish_at`，写明成片和平台，不上传。不带该字段的清单，排期结果和改动前一致。有测试。
- [ACC-publish-at-02] `project prepare` 把 `publish_at` 原样写进清单；`cuts[]` 里有不认识的字段时报错并列出位置，不静默丢掉。有测试。
- [ACC-publish-at-03] 入库时，写了时间的平台稿以它为建议时间，不叠加方案延迟，状态仍是待确认。同平台多个账号各自按这个时间排。有测试。
- [ACC-publish-at-04] 和已有稿的最小间隔冲突时，从指定时间往后找，不提前。当天数量已满时，顺延到下一个可用日期的同一钟点，再按间隔往后找。测试：20:05 已有一条、指定 20:00、间隔 10 分钟，排到 20:15；当天已满 10 条、指定 20:00，排到次日 20:00。
- [ACC-publish-at-05] 起点取「指定时间」和「现在 + 1 分钟」里较晚的那个，收到时已经过去的也照常生成平台稿。排期范围里确实没有空位时才报排满。用假时钟覆盖过去 1 分钟和 5 天。
- [ACC-publish-at-06] （12-26 改：建议时间由系统排的稿不写「原定…」，见 ACC-user-time-01；交片时指定了时间的稿仍按本条）顺延过的待确认稿，网页、飞书卡片和 `delivery show` 都写「原定…」。人改过时间后不再显示，所有改时间的命令都算，包括 `publish.reschedule`，撤销改期则恢复原来的来源、交片指定时间和「原定…」（12-26 改，见 ACC-user-time-03）。过了指定时间才确认的，沿用现有规则，确认前显示实际会发的时间。有测试。
- [ACC-publish-at-07] 重复交付不改已有平台稿的时间，不论人有没有改过；回报写明这次的时间没用上、现在排在什么时候。平台稿确实被删掉后再加回来，算新建，用新的时间；普通复交不能靠先删后建绕过这条。同一投递重复拉取不新建、不改时间。有测试。
- [ACC-publish-at-08] 发布机声明能力 `publish-times`，没声明时照常交付和入库，不等更新。预览分清三种情况：明确不支持，写「发布机版本旧，不会按你定的时间排」；查不到能力，写「暂时无法确认发布机是否支持指定时间」；入库后回报里没有 `summary.schedule`，`delivery show` 写明没有采用。还没入库时不说时间没用上。经中转交付的同一份清单不报错、不丢稿、不阻塞，不为它单独加功能。测试模拟旧发布机，覆盖交付时在线和离线排队。
- [ACC-publish-at-09] 回报 `summary.schedule[]` 对清单里每个写了时间的「成片 × 平台 × 账号」给出想要的时间、实际建议时间和结果（按时、顺延、保留原时间、没生成）及原因；没有对应账号的平台也列出。有测试。
- [ACC-publish-at-10] 时间按时刻比较，每日上限按发布机本机自然日算；制作机显示时间时带时区。测试：制作机 +08:00、发布机 -05:00，指定时刻不变；跨夏令时那天的同一钟点按发布机时区算。
- [ACC-publish-at-11] 用户用一句话说规律（如「每天晚上八点一期」）时，技能先列出每支每个平台的具体日期、时刻和时区，用户同意后才交；规律不写进项目约定。离线评测覆盖同意和不同意。

### 改稿和队列领取同时发生（2026-12-26，#1216 核对时发现）

来由：队列领走任务后，稿件还要过一会儿才从「排队中」变成「正在发」。这段时间里改时间、改文案照样保存成功，页面显示新的，平台却按旧的发。

- [ACC-edit-race-01] `schedule.move`、`cut.edit`、`publish.edit` 在同一个立即写事务中重新读取稿件、版本和对应的发布任务，按原有命令范围确定这次实际受影响的稿。任一受影响的稿，发布任务已被领取，即使稿件仍是 `queued`，也整次拒绝，指出具体平台；稿件、任务、版本和业务事件都不变。修改先提交的，领取方按新时间和新内容执行。`force` 不能绕过领取检查。原有状态、权限和冲突规则不放宽，不统一三个命令的可编辑状态。测试用两个进程，分别覆盖三个命令「修改先提交」和「领取先提交」。
- [ACC-edit-race-02] 没受这次修改影响的平台稿正在发，不阻止其他原本允许的独立编辑。测试：只改 B站专属标题时 YouTube 已被领取，照常保存；改通用标题、已被领取的 YouTube 稿继承它，整次拒绝；已被领取的 YouTube 稿有自己的标题、有效内容不变，通用标题照常保存；批量修改里有一条受影响的稿已被领取，全部不保存。

### 整张卡一起改发布时间：命令部分（2026-12-26，#1216）

来由：一张日历卡可能包含多个平台、多支成片，现有命令不能保证要么全改、要么全不改。这里只写命令，界面口径见下一节 ACC-cal-edit-*。

- [ACC-reschedule-01] `publish.reschedule` 一次修改同一账号组、同一作品下的一条或多条平台稿，允许跨成片，平台稿编号不得重复。只改时间，不改确认状态，不能强制跳过冲突。可以整组平移天数和小时，也可以逐条给精确的目标时间，二选一。平移按发布机本机时区的钟面计算，保留各条的分钟；目标钟点因夏令时不存在，整次拒绝并给建议；同一钟点出现两次时取第一次；没有实际移动时保留原时刻，不写库、不加版本、不产生改期事件（12-26 改：时间没动、但来源由系统排的变成人选的，要更新版本并留事件，见 ACC-user-time-03）。网页调用必须带时区，命令行没给时区时按发布机本机时区计算；带了时区、算出的钟点和发布机不一致时拒绝。测试覆盖洛杉矶、伦敦的拨快日和拨回日，以及上海。
- [ACC-reschedule-02] 只能改待确认的稿，和还没到点、还没开始执行的定时待发稿。待发稿最近一次进入排队的原因必须是人确认（`approved_by_operator`），记录缺失不当作没执行过；自动发布的定时待发稿必须恰好有一个活动发布任务，状态为 `queued`、`attempts=0`、`last_error` 为空；任务缺失、重复、已领取、重试过、正在等待配额或网络恢复的都不能改。手动发布的稿只豁免「必须有排队任务」这一条，而且不能有意外的活动任务。账号因位置、风控、手动暂停或登录失效停着时，已确认的稿不能改；待确认的稿可以改，但不因此解除暂停或自动确认。命令逐条核对调用方看到的时间、状态和版本，任何一条变了就整次拒绝，不悄悄少改几条。日历读数给出每条能不能改和原因，和命令的判断一致。有测试。
- [ACC-reschedule-03] 校验、平台稿时间、任务开始时间、成片版本、请求记录和业务事件在同一个立即写事务里，任何一步不符全部回滚。任务已被领取就整次拒绝。改期成功后，任务的开始时间等于新时间，不能留空，也不能被迟到的确认、补排或其他旧操作覆盖；任何情况下不因为改期提前公开。同一成片的多条稿在同一次改期中只增加一次成片版本。重复请求先核对请求编号和请求内容，再检查稿件的版本、状态和时间，不能因为第一次已经改期成功就把相同的请求判为冲突。同一请求编号、同样内容重复提交，返回第一次的成功结果，不再平移；同一编号用于不同内容时拒绝；撤销和接受建议用新编号。测试用多个进程覆盖：改期和领取的两种先后、两端同时改、重复提交、第二条写入失败、提交后响应丢失，以及 YouTube 确认已提交、还没放行提前上传时发生改期。
- [ACC-reschedule-04] 先排除这次移动的稿原来占用的时段，再检查其他稿和本批内部的每日上限、最小间隔，以及目标时间是否已过；冲突时整次拒绝，写明具体平台和原因。建议时间对整组成立：任一目标因当天已满排不进时，优先处理每日上限，整组按发布机本机日历一起向后平移整数天，从次日开始，保留各条的目标钟点，在第一个整组满足每日上限的日期组合上再按间隔往后找，不提前到前一天，也不因跨日直接建议零点。只有不涉及每日上限的冲突，才从目标时间前后找整组都可用的最近时间，距离相同取较晚的。最多前后各找 14 个自然日，整组没有解就不给建议。建议只供选择，不自动保存，接受时重新校验。测试：间隔 10 分钟，周一 20:00 当天已满，建议周二 20:00；周二 20:05 又有稿，建议周二 20:15；当天没满、19:55 有稿，建议周一 20:05；一组 20:00 和 21:30 里第一条当天已满，建议整组周二同一钟点；间隔和每日上限同时违反时按每日上限处理；搜索跨夏令时那天仍保留钟点。
- [ACC-reschedule-05] 撤销用同一个命令，逐条恢复精确的原时间，不用反向天数推算；同时核对移动后的时间、状态和版本。原时间已过、被占，或之后又被改过，整次拒绝并说明原因，不覆盖后来的修改。命令行和 HTTP 都能看到冲突明细和建议时间。有测试。

### 日历上改发布时间：界面部分（2026-12-26，#1216）

来由：一次交很多期时要一条条点开改时间，日历卡片又只剩一排平台标志，分不出是哪个作品。所有者 12-26 定：同一个作品在各平台按同一时间发，日历上能直接看到作品名，能改到具体几点几分。参照物是可点预览 `docs/design/preview/calendar-drag-2026-12-26.html`，和下面文字不一致时以文字为准。改时间一律走 `publish.reschedule`（ACC-reschedule-01 至 05），网页不自己判断能不能改。

- [ACC-cal-edit-01] （12-26 改：没人定过时间的卡写「建议 <时间>」，见 ACC-user-time-03）同一作品没发的平台稿（`pending_confirm`、`queued`）里，日历读数写明可以改时间的合成一张卡，放在其中最早的时间；各条时间不同就在卡上写「各平台时间不同」。已发布、正在发、出了问题的留在各自的时间，单独成卡，不能改。因账号停着等原因暂时不能改的，也留在原处单独成卡并写明原因，其他平台照常能改。原因用日历读数给的，不另写一套判断。合卡以同一账号组、同一作品的完整可改期集合为准，不受当前周、月或查询日期范围截断，也不因条数上限截断。卡片只在最早时间所属的位置出现。开始拖动或打开改时间小窗时固定目标稿集合和各条原时间、状态、版本；保存时其中任何一条已不能改，整次拒绝，不自动缩小集合。测试覆盖：时间相同、时间不同、混有已发布和出了问题的、混有账号停着的、跨周、跨月、跨年，以及操作期间一条稿刚被领取。
- [ACC-cal-edit-02] 同一作品有两支或以上没发的成片要发到同一平台的同一账号时，这个作品改为一支成片一张卡，卡上写作品名和版本名，每张卡只改自己那支成片的平台稿。是否需要拆卡按实际平台账号判断，不按平台显示名称或账号昵称判断。拆卡后的每张可改期卡，同一个账号最多包含一条平台稿。移动其中一张时，另一张仍按原时间参加间隔和每日上限检查。测试：两支成片同一账号出两张卡，移动一张，另一张时间不变；两支成片发到不同账号时仍是一张卡。
- [ACC-cal-edit-03] 卡片内容的顺序固定：作品名（最多两行，放不下的有完整写法可看）、时间、平台标志。周视图和月视图相同，任何宽度都不隐藏作品名和时间。641 到 860px 的月视图保留七列，640px 以下按天列出、过去已发布的先收起；都没有横向滚动。月视图每天最多三张卡，先留出了问题和等确认的，其余写「还有 N 个」并能看到全部。测试在 1360、800、390 三种宽度断言作品名和时间可见。
- [ACC-cal-edit-04] 拖动：周视图改日期和钟点，保留卡片上显示的分钟；月视图只改日期，保留钟点和分钟。只认鼠标和触控笔，触屏滑动仍是滚动。放下后卡里每一条都改到同一个时刻，一次命令提交。不能改的卡拖不动，并说出原因。拖动结束不会误点进作品页；按 Esc 或放到日历外面，什么都不改。有测试。
- [ACC-cal-edit-05] 点时间：周、月、手机都可用，就地打开小窗，填日期和精确到分钟的时间，保存后卡里每一条都改到这个时刻；键盘能走完整个过程，回车保存，Esc、取消、点外面关闭，焦点回到原来的时间上。640px 以下是底部面板，触控目标不小于 44px。有测试。
- [ACC-cal-edit-06] 改完说清新的日期和时间，仍要确认的写明还要确认；原来各平台时间不同的，点名哪些平台原来不同、现在都是这个时间。确认状态不变。新时间不在当前这一周或这个月，就翻到那里让人看到结果。结果里有「撤销」，各条回到各自原来的精确时间；撤销被拒绝时说明原因。有测试。
- [ACC-cal-edit-07] 冲突、时间已过、稿件刚被改过或已开始发时，一条都不改：拖动的卡回到原位，小窗里的错误写在输入框下面、已填的保留，写明是哪个平台、什么原因。命令给了建议时间就有「改到最近可用时间」按钮，点了才提交，提交时重新校验；没给建议就不显示按钮。提交期间不能重复提交。连不上或回执丢失时，保留原请求编号和完整请求内容，用同一编号、同一内容重试，不重新读取时间后计算改期目标，不生成新编号。已保存的返回第一次成功结果，未执行过的按原请求重新校验并执行。明确拒绝才写「没有存上」；仍无法确定时写「还不确定有没有存上」，允许继续核实，不能显示成已经改好。结果未查清之前，不能对同一批稿再次改期或撤销。测试覆盖请求未送达、提交成功后回执丢失、重复核实和核实期间稿件又发生变化。
- [ACC-cal-edit-08] 拖动和点时间保存，均把同一个精确目标时刻逐条作为 `to` 交给 `publish.reschedule`，不使用整组天数或小时平移。按 ACC-reschedule-04 检查其他稿和本批内部的冲突。建议时间也必须让整张卡的所有平台稿处于同一时刻且全部合规；找不到共同可用时间就不提供建议，不得分别顺延。原来各平台时间不同的卡，即使用户选的是卡片当前显示的最早时间，其他稿时间发生变化，也算有效改期；只有全部目标时间都没变才算没有移动。有测试。
- [ACC-cal-edit-09] 周视图、月视图和精确时间小窗提交时都带上浏览器时区。浏览器和发布机对原时间或目标时间算出的钟点不一致时，整次拒绝，写明「这台设备和发布机显示的时间不同，请核对时区后再改」，保留原时间，不自动换算后保存。夏令时不存在或重复的钟点按 ACC-reschedule-01 处理；小窗要保留用户输入的钟面时间去校验，不能先由浏览器把不存在的 02:30 转成 03:30 再提交。撤销恢复精确原时间。有测试。

### 用户反馈第二批（2026-12-26，#1283 至 #1290）

来由：用户试用后提了 7 条反馈，所有者 12-26 全部同意做。

**没发出去的稿写明原因（#1283）**

- [ACC-fail-row-01] 作品页里没发出去、暂时发不了或过期的平台稿，行上直接写原因（用已记录的失败原因，不带错误码、文件路径和网址参数），不再只写「出了问题」。没有记录原因的写「没发出去，原因没记下来」。原因太长时行上最多两行，全文在详情里能看到。已用另一支成片发了的仍写「已用另一支发」。测试覆盖：有原因、没原因、长原因、已用另一支发。
- [ACC-fail-row-02] 同一行给出下一步，只按已记录的状态说：确定没有提交给平台的，写「平台上没有这条，可以再试」并直接给「再试一次」；已经点过平台的发布按钮、或无法判断有没有提交的，写「平台上可能已经有了，先去看一眼」，给去平台核对的入口，行上不直接给「再试一次」。结果待确认的稿沿用原有核对流程，不改状态、不自动重发。测试覆盖三种状态，断言第二种的行上没有「再试一次」。

**打开登录窗口有时限（#1284）**

- [ACC-login-open-01] 点「登录」或「在发布机上打开登录窗口」后，从点击起最多 60 秒必须有结果，等浏览器名额的时间也算在内。因名额满在排队时，页面写「正在等其他账号用完浏览器」。到时限仍没打开，卡片写明卡在哪一步（等浏览器名额、启动浏览器、打开登录页）和用户能做的下一步，给「重试」，不显示退出码和文件路径。命令行同样有时限和原因。测试用假时钟覆盖三个步骤各自卡住。
- [ACC-login-open-02] 取消和超时都真的结束这一次：排队的位置让出，迟到才打开的窗口立刻关掉，这一次的结果不再改账号状态，也不覆盖后来的登录。重试是新的一次，不复用上一次没结束的打开过程。同一个账号同时点两次只开一个窗口。测试：第一次卡住后取消再重试能成功；第一次的窗口迟到时被关掉，第二次的窗口不受影响。60 秒只限制打开窗口，不缩短后续扫码和验证的时间。取消、超时、迟到的结果都要核对是不是这一次登录，不能关掉后来打开的窗口、覆盖凭证或重复让出浏览器名额；测试覆盖旧的取消请求晚于新登录到达。
- [ACC-login-open-03] 不为腾出名额关掉正在发布、采集或正在登录的浏览器。取消一个账号的登录，不影响其他账号的窗口和排队顺序。有测试。

**收不下的投递可以不收（#1285）**

- [ACC-relay-dismiss-01] 每轮拉取时，发布机核对本机「等发布机处理」的投递。上游明确回答已被收下、或明确回答没有这一期的，去掉本机提示和重试记录，留一条事件。网络失败、没有权限、服务出错或答复不完整时，提示原样保留。按投递编号、用原来的接入身份单独查；待拉列表里没有这一期、普通接口的 404、返回内容不完整，都不能当成投递不存在，只有明确针对这条投递的不存在答复才算。测试覆盖已收下、不存在、列表里没有、断网、401、500 六种情况。
- [ACC-relay-dismiss-02] 每条等处理的投递有「不收了」，点了要确认一次，写明「这台发布机不再收这一期，制作机会看到没收下」。命令 `relay.dismiss` 三端都有，只接受本机处于等处理状态的投递。先在本机记下不收，之后拉取和重启都不再收这一期、也不再提示；回报上游沿用 `failed` 状态，错误码 `publisher_declined`，断网时留着，连上后补报。本机的不收记录和待补报记录一次保存，保存失败就不回报。入库和写回等处理状态前再核对一次本机记录，正在下载的任务和迟到的重试结果都不能让已拒收的投递重新入库或重新提示。待拉列表里已经没有这一期时也能补报；补报后核对上游的实际状态，已经收下的以收下为准，迟到的不收不能覆盖它。不收只记在做选择的这台发布机上，不替别的发布机记；别的发布机能不能再看到这一期，沿用等处理投递现有的 `failed` 规则，本条不改传片服务。重复执行结果相同。直接交付和经传片服务的投递规则一致。不删已入库的作品。测试覆盖断网后重启补报、拒收和入库同时发生、另一台已经收下、直接交付和传片服务的同一期同时到达。
- [ACC-relay-dismiss-03] 制作机的 `delivery.list` 和 `delivery show` 对被拒收的投递写「发布机选了不收这一期」，下一步是「需要的话重新交一次」。重新交是新的投递，发布机照常能收。有测试。

**没人定过时间就不显示发布时间（#1286）**

- [ACC-user-time-01] 每条平台稿记下时间的来源：系统排的、交片时指定的、人在 Hifabu 里选的。待确认的稿，来源是系统排的，作品页、今天页、成片面板、飞书卡片和制作机的交付进度都不写「几点发」，也不写「原定…，已顺延」，作品页写「还没定时间」。后两种来源照旧显示时间，顺延了照旧写「原定…」。升级前的稿逐条判断，以最后一次能证明时间来源的有效操作为准：明确由人改过发布时间的算人选的，仍有有效交片指定时间的算交片时指定，其余算系统排的。只改过文案、系统自动顺延、当前时间恰好等于某个值，都不能当成人选过的证据。迁移重复执行不覆盖已有来源，不改变已确认稿的时间、状态和任务。测试覆盖三种来源、五个地方和三种旧数据。
- [ACC-user-time-02] 稿件的时间来源是系统排的时，点「按时间发」先出现选时间的小窗，和日历上的同一个，预填建议时间，精确到分钟；点确认才按这个时间排上，来源改成人选的，取消就什么都不变。一次确认多条平台稿时共用一个时间；其中已经有人定过时间的保持各自的时间，小窗里写明是哪几条。时间有冲突时按 ACC-reschedule-04 给建议，一条都不排上，重新选。飞书和命令行没有小窗，按钮或命令的提示里写出具体时间（「按建议时间发 · 今天 21:11」），由人看着这个时间确认；确认时能用的时间已经变了，就不排上，改为给出新的时间再确认一次。时间、来源、确认状态和发布任务在同一事务里保存，确认时重新核对各条稿的版本、状态、来源和用户看见的时间，飞书和命令行也一样。两支成片用同一个账号、排不进同一个时间时，整次不确认，提示分开选时间，不偷偷错开。系统排的待确认稿通过 `next_available` 确认时，同样要先返回具体时间供人确认，不得直接排上。带 `seen` 的整批确认逐条核对原始目标集合；原来能确认的稿消失、被阻断或实际显示的发布时间改变时，整批不确认，返回最新读数。没有带标记的旧入口仍可确认已定过时间的稿。有测试。
- [ACC-user-time-03] 日历仍把系统排了建议的稿放在建议时间上，方便拖动，卡上写「建议 <时间>」和「还没定」，不写「发」。拖动或点时间保存后，来源改成人选的，去掉「建议」；即使选的时间和建议一样也算选过：这属于只改来源的有效操作，更新版本并留事件；时间和来源都没变时仍不写库。撤销按原改期记录逐条恢复精确时间、来源和交片指定时间，包括原来的顺延提示；原值由服务端记录，不由客户端指定，并照旧核对版本、状态和排期冲突。升级前打开的页面发来的撤销，能可靠认出时，证据不足就拒绝并提示刷新页面；和普通改期分不清时按普通改期处理，在代码和 PR 里写明这个兼容边界，以及避免旧页面误操作的升级措施，不算作撤销成功。有测试。
- [ACC-user-time-04] 时间来源只影响显示和确认前要不要选时间，不改变「没有人确认就不发」，也不改变已确认的稿。系统排建议时间、占位和顺延的规则不变。有测试断言三种来源的待确认稿到点后都没有发布尝试。

**在 Hifabu 里改过再发的，不误报（#1287）**

- [ACC-edit-base-01] 已发出的平台稿，用户发布前在 Hifabu 里改过的字段，重新交片时先和制作机的基准值比：制作机这次交的值和基准值一样，就不算不一样；变了，并且和发出去的也不同，才记 `pendingEdit`。没在 Hifabu 里改过的字段照旧和发出去的比。话题只是顺序不同不算不一样。基准值是应用 Hifabu 本地修改之前制作机给的原值，按平台稿、按字段在发布时存下，连续重交不覆盖。点「我已在平台上改好」只把这次确认的字段的基准换成那次的新值；确认期间又收到新交片的，不清掉后来的改动。测试：改话题后发布，同文案重交三次都没有提示；第四次制作机改了话题才提示；再交回原来的话题，提示消失。
- [ACC-edit-base-02] 升级前发出、没有基准值的稿：只有能从历史交片记录证明发布时制作机原值的字段才补写基准，不能证明的保留未知，不用当前文案冒充。已有的 `pendingEdit` 只有能证明是误报的字段才自动去掉并留事件，字段全部去掉后提示消失；证据不足的保留提示，后续相同文案重交也不能把它自动清掉，由用户点「我已在平台上改好」或「不改了」处理。已发出记录不动，迁移重复执行结果相同。测试覆盖：制作机原值 A、本机改成 B 发出、制作机后来改成 C，提示保留；制作机一直没改过，提示去掉。
- [ACC-edit-base-03] 真有不一样时，卡片写明「上次发出或确认改好的内容」和「制作机后来交的是」两边的内容，说明「已经发出去的不会自动改」，下一步是去平台上改，或点「不改了」保留平台上的。作品页和今天页说法一致。有测试。

**抖音数据自动收，不再请用户取样本（#1288、#1289）**

- [ACC-sample-done-01] 系统页和命令行都不再请用户取 B 站、抖音的样本，视频号的保留。本机已有、还没发送的 B 站和抖音样本仍能看、发送和删除。直接用命令取这两个平台时，回答「这个平台的样本已经够了，不用再取」，不打开浏览器。有测试。
- [ACC-douyin-data-01] 抖音账号登录正常时，由现有的每日账号巡检自动打开作品管理页，只读页面自己发出的 `creator.douyin.com` 作品列表请求，靠滚动翻页，不自己拼请求、不点按钮、不抢焦点。播放、点赞、评论、分享、收藏、转发和发布时间按作品存进现有的作品数据，响应里没有的不写键、不补 0。不是从 Hifabu 发的作品也收，规则和小红书一致。用 fixture 测两页翻页、缺字段、最后一页。
- [ACC-douyin-data-02] 沿用现有每日账本，不加新的定时器，按北京时间计算采集日。每个账号每天最多一次列表会话、最多 12 页，自动巡检、手动刷新、补采和重试共用；普通登录检查不占掉这一次机会，现有其他采集总量限制仍有效。打开列表前先记账，首页也算一页；中途失败、重启和换入口都不能重新拿到额度。后台执行和页面显示用同一份额度规则。账号暂停、出口检查要求暂停、浏览器被发布或登录占用时不打开列表。只有平台明确退出登录才标成要登录；验证页、风控页按 ACC-douyin-06 立即停止、不重试，暂停到发布机本地次日零点并留事件，提示用户去验证。作品列表返回非零业务码时立即停止本次采集，明确属于风控的按风控处理，其余只留错误码和事件，不打扰用户，也不把账号标成登录失效。已收到的数据保留。测试覆盖手动和自动同时触发、检查先于列表、失败后重启、第 12 页停止、跨日、出口暂停、明确风控、普通业务错误和登录失效。
- [ACC-douyin-data-03] 数据页里抖音和其他平台一样出现在筛选、合计和作品表里，不再说「还没有接上数据采集」。抖音不给的涨粉、完播率等列按 ACC-bi-08 处理。有测试。

**选平台能看到标志（#1290）**

- [ACC-add-logo-01] 「接入账号」选平台的列表里，每个平台前面有它的标志，选中后按钮上也有。已接入的仍列出、写「已接入」、不能选。没有可选平台时的文字和禁用按 ACC-v2-sys-12。1360 和 390 两种宽度不溢出，触控目标不小于 44px。有测试。
- [ACC-add-logo-02] 键盘和读屏能用：Tab 到达，回车、空格或方向键打开，上下键移动并跳过不能选的，回车选中，Esc 或点外面关闭且不改选择。按 Esc 或点空白处，焦点回到按钮；点到另一个能操作的控件（如账号名输入框），焦点留在那个控件上，不抢回来。读屏能读出平台名、是否选中、是否已接入，标志本身不重复朗读。有测试。

**确认发布时发布机正忙（#1306）**

- [ACC-confirm-busy-01] 点「按时间发」「现在发」或用命令确认时（`publish.approve` 整批和单条、`publish.now`），数据库正被别的写操作占着，就先等，最多 500 毫秒，等到了照常确认。只在取得写锁这一步等，不循环重试，不改数据库连接的默认设置；取得写锁后立即恢复原来的等待设置，再重新取当前时间，核对版本、状态、时间来源、排期冲突和看过的标记。改期（`publish.reschedule`）用同一个等锁函数，仍是最多 5 秒，行为不变。等锁函数只接受同步操作，成功、出错、回滚都恢复原设置；嵌套调用不延长外层的等待期限，也不重复开事务。测试用两个真实的数据库连接，覆盖短暂占锁后确认成功、等锁期间时间过期、设置恢复，以及两边同时确认只生成一个发布任务。
- [ACC-confirm-busy-02] 等不到锁时返回 `publish_busy`，提示「发布机正忙，这次什么都没排，请再点一次」，网页、飞书、命令行都一样；稿件、任务和发布事件都没有写入。事务里或提交时才遇到锁冲突的，不自动重做确认，确认已经回滚才能这样提示；回滚失败或结果不明的，提示先刷新核对，不能说没有排。只有数据库被占（`SQLITE_BUSY`）算忙，磁盘错误、约束错误、`SQLITE_LOCKED` 照原样报错。已经提交成功后，附带的登录检查、提前上传、审计失败，不能改报为确认失败。有测试。
- [ACC-confirm-busy-03] 飞书上确认时发布机正忙：不占用按钮的幂等键，卡片上的按钮留着，锁释放后点原来的按钮能确认成功；审计写不进去时，仍显示原来的忙碌提示。确认成功后重复点，照旧不会新增发布任务。有测试。
