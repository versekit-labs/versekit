# 适配器契约（Adapter Contract）

**依据**：本机视频工厂的已验证实现（`codes/trustbridge/videos/factory/publishers/`，其中 TikTok 151 行、小红书 194 行、B站 65 行、YouTube 143 行）+ Chrome CDP 驱动（`browser.mjs`，121 行）。
**用途**：Hifabu 的每个平台适配器都必须满足这份契约；也是 code review 的检查表。

---

## 1. 三层结构

```
内核（vs core）            队列 / 状态机 / 快照 / 事件
   │  通过适配器契约调用
   ├─ PlatformAdapter        login · check · publish · collect · verifyPublish（+ capabilities）
   │     │  两个实现后端任选
   │     ├─ ApiBackend       官方 API（YouTube）
   │     └─ WebBackend       浏览器自动化（TikTok / 小红书 / 抖音 / B站）
   │            │
   └────────────┴─ BrowserDriver   持久化 Chrome + CDP（单实例，多 tab）
```

**关键判断**：`BrowserDriver` 是**共享基础设施**，不是适配器内部实现。抖音、小红书、TikTok 必须共用一个 Chrome 实例和一套 tab 工具，否则每个平台各写一套 CDP 逻辑 = 三份 bug。

---

## 2. 接口

```ts
interface PlatformAdapter {
  platform: string;
  capabilities: Capabilities;
  ready(): string | null;                 // null = 可用；否则返回「人能看懂」的缺失原因
  login?(ctx): Promise<void>;             // 扫码/授权，落到 Web 页；走平台自带 CLI 登录时可为 null
  loginQr?(ctx): Promise<QrLoginResult>;  // 无头扫码：开始或换码，返回内存中的二维码
  qrLoginStatus?(ctx): Promise<QrLoginResult>;
  cancelQrLogin?(ctx): Promise<void>;
  check?(ctx): Promise<AccountHealth>;    // 主动探测登录态；缺省时靠发布/采集失败反向驱动
  publish(input: PublishInput): Promise<PublishResult>;
  verifyPublish?(input: PublishVerificationInput): Promise<{ id: string; url: string } | null>;
  collect?(input): Promise<Metrics>;
}

interface PublishInput {
  publishId: string;
  covers?: Partial<Record<CoverRatio, string>>; // core 为这条平台稿选好的本地文件路径
  dryRun?: boolean;
  signal?: AbortSignal;                   // 内核判超时后 abort；适配器据此停止轮询并关闭浏览器或子进程
  onStep?: (step: string) => void;         // 进入新步骤时上报，供空闲计时与超时提示使用
  onUploadProgress?: (percent: number | null) => void; // 上传百分比变化或无百分比时的上传中信号
}

interface PublishVerificationInput {
  publishId: string;
  accountId: string;
  copy: { title: string; body: string; tags: string[] };
  sinceMs: number | null;                 // 本轮开始发布的时间；旧记录可能缺失
}

type CoverRatio = "3:4" | "4:3" | "9:16" | "16:9" | "1:1";

interface Capabilities {
  publish: "api" | "web" | "cli" | "none";
  //   api = 官方接口；web = 浏览器自动化；cli = 借助平台生态的 CLI（biliup → cli）
  collect: "api" | "web" | "cli" | "none";
  verifyPublish?: true;                   // 声明后须提供 verifyPublish()
  visibility: Array<"public" | "private" | "friends">;
  //   必填数组，不写 null。[] = 发布时不能选（平台自己决定，如 B站先审后公开）
  //   非空 = 这些值可以在发布时指定
  draft: boolean;                          // 能否存平台草稿箱（决定 draft 模式是否可用）
  cover?: { slots: CoverRatio[] };         // 实际可设的封面比例，按优先级排序，[] 表示平台默认
  requiresQualification: boolean;          // 只有官方 API 路线为 true
  minScheduleLeadMs?: number;              // 平台对定时发布的最小提前量（B站 4h）
  maxFileSizeMb?: number;
  assetTypes?: Array<"video" | "image">;   // 能发的素材类型；不写 = 不限制（旧适配器兼容）
  //   写出来才能让发布台在「创建 publish 之前」拦住发不了的素材（ACC-publish-04）。
  //   空数组不合法：不支持任何素材的平台不要声明。目前小红书只声明 ["video"]。
}
// 缺省规则（core/src/contract.mjs 的 normaliseCapabilities）：没写 publish/collect 时，
// 有 publish() 就按 "web"，否则 "none"；draft 默认 false，visibility 默认 []，assetTypes 默认 null。
// cover 默认 null（旧适配器未声明）。旧声明 true 使用该内置平台已知的比例，false 等价于 slots: []。

interface AccountHealth {
  state: "ok" | "expiring" | "expired" | "banned" | "manual";
  expiresAt?: number;      // 能探到就给
  detail?: string;         // 人话，直接进账号墙
}

interface PublishResult {
  id: string;                              // 平台作品 id（发布后回读核实得到）
  url: string;
  visibility: "public" | "private" | "friends";
  state: "published" | "published_limited" | "draft_pending" | "notify_pending";
  //   published / published_limited / draft_pending / notify_pending 四选一。
  //   失败不是结果——抛错，见下方「错误约定」。
  followups?: Followup[];                  // 见下
  evidence?: { screenshot?: string; log?: string };
}

interface Followup {
  kind: "declare_ai_generated" | "upload_captions" | "add_to_collection" | "set_visibility_public";
  hint: string;                            // 卡片上给人看的一句话
  verify?: "collection" | "captions" | "visibility";  // 有则系统自己核实（见 ARCHITECTURE §4.1）
}
```

core 按 `COVER_SPECS` 和适配器实际支持的比例挑封面。`PublishInput.covers` 有值时，适配器使用对应比例的路径。某比例缺失时使用平台默认。`COVER_SPECS` 中有但适配器尚未支持的比例会提示用户，例如 B 站已支持 4:3，16:9 暂时传不上去。

发布空闲时限默认 5 分钟，可用 `publish.timeout_ms` 或 `HIFABU_PUBLISH_TIMEOUT_MS` 配置。`onStep` 和 `onUploadProgress` 每次上报都重新计算空闲时限。绝对上限自发布尝试开始计时，默认 60 分钟，可用 `publish.max_ms` 或 `HIFABU_PUBLISH_MAX_MS` 配置。两个时限均以环境变量优先，超时提示使用最后一次 `onStep` 上报的步骤。

读取视频上传状态时，百分比变化才上报数字（0–100）。页面持续显示正在上传或处理、但没有数字时，每分钟上报一次 `null`。页面状态不明或百分比停在同一个值时不报告进展。B 站使用 biliup 子进程，默认非交互输出没有百分比时，仅在执行上传命令期间上报 `null`。适配器同时收到 `signal` 和 `onUploadProgress` 时，视频上传等待由内核控制时限，收到中止信号后应停止后续动作。

`verifyPublish` 为结果待确认的稿提供一次只读核对。仅在能力声明为 `true` 时由 core 调用。用 core 提供的账号、文案和本轮时间识别平台作品。明确命中时返回平台 ID 和链接，未找到唯一匹配时返回 `null`，核对失败时抛 `AdapterError`。该方法不提交、编辑或重发作品，也不迁移发布状态。

**错误约定**：适配器只抛 `AdapterError(code, detail)`（`core/src/errors.mjs`），`code` 只能是
`auth` / `platform_reject` / `quota` / `flaky_ui` / `asset_invalid` / `timeout` / `unknown` 之一。
人话、重试策略、卡片按钮由核心按这张表生成——适配器拼文案是反模式。`timeout` 由内核在空闲时限或绝对上限到达时产生，适配器响应 `signal` 并关闭浏览器或上传子进程。
普通 `Error` 会被归为 `unknown` 并保留原文，不会丢失。

**可执行版本**：上面的形状不是靠文档自觉，`core/src/contract.mjs` 是唯一校验实现，
loader、`hifabu doctor`、契约测试共用它；`packages/core/test/contract.test.mjs` 钉住这些断言。

**`ready()` 的返回文案是产品的一部分**。工厂里的写法值得照抄：

```js
ready: () => !hasBiliup() ? 'B站 未配置：没有安装 biliup（见 README）'
        : !existsSync(COOKIES) ? `B站 未登录：biliup -u ${COOKIES} login，选"浏览器登录"`
        : null   // 可用
```

它同时是"账号墙 Why" 的数据源——**不要让用户看到"error code 403"**。

### 2.1 账号作品采集（分批实施）

[账号历史作品数据设计](design/ACCOUNT-DATA-2026-12-05.md) §4.1 定义账号级列表接口：

```text
list({ accountId, since, pageBudget, deadline, shouldYield, beforePage, onPage, signal })
  → { posts: [{ externalId, url, title, publishedAt, durationS, coverUrl, metrics, source, pinned?, description?, shortTitle? }],
      pages, complete, oldestSeenAt, stopReason }
```

- `capabilities.list` 为 `"api" | "web" | "none"`。声明 `api` 或 `web` 时须提供 `list()`，core 调它采集该账号。`collect()` 仅用于尚无 `list` 能力、仍支持单条采集的平台。
- 每次会话从第一页开始，遵守 `pageBudget`、`deadline` 和 `signal`。每翻一页调用 `shouldYield()`，返回 `true` 就停。`stopReason` 为 `since | budget | yield | deadline`；被预算截断、为发布让路或超时的轮次属于未完成。检查 `since` 时跳过置顶，连续 3 条都早于 `since` 才停止。
- 实现分页时，在每次发请求前调用 `await beforePage()`。core 在页间按平台随机等待、复查是否要让路，再扣账；返回 `false` 就结束，不发请求。收到一页后调用 `onPage(posts)`，空页传空数组；core 当场保存，后续超时或出错也能保住已收的页。返回值仍是整轮结果，core 用它记录停止原因和完整覆盖区间。只支持聚合返回的适配器仍须遵守 `pageBudget` 并逐页检查 `shouldYield()`；core 会在开始前预留整轮翻页额度。
- `source` 为 `api`、`intercept` 或 `csv`。指标键名为 `play`、`like`、`comment`、`fav`、`share`、`coin`，可选 `fans_delta`、`impressions`、`ctr`、`avg_view_seconds`、`finish_rate`、`exit_2s_rate`、`finish_5s_rate`、`watch_minutes`。缺失字段省略。
- 无发布回执时，抖音可传 `description`、视频号可传 `shortTitle` 供 core 匹配发布记录。这两个匹配字段不单独落库。
- 网页采集只读页面自身请求的响应，列表翻页用滚动或点击下一页。命中风控立即抛 `platform_reject`，附 `platformCode: "<平台>_risk_control"`；跳转到登录页抛 `auth`。采集标签页保持后台，结束时保留可能正被用户使用的账号窗口。
- core 通过 `recordListPage(accountId, posts, meta)` 按页写作品及快照、关联发布记录、更新最近采到时间；适配器只报告列表结果。同一轮每页传同一个毫秒时间戳 `meta.capturedAt`，最后一页再带 `complete`、`oldestSeenAt`（已覆盖区间内最早的非置顶作品发布时间，无则为 `null`）和 `stopReason`。置顶作品仍入库，在计算时间截止和最早时间时跳过；判断三条连续旧作品可复用 core 的 `listSinceReached`。只有完整区间内的作品才计漏看；重复提交同一轮不重复计数。

第 1.5 批按设计 §4.6 增加两个可选方法，通过 `capabilities.detail` 和 `capabilities.comments` 分别声明，遵守同样的只读和风控约定。各平台支持的字段由真机样本确认后开启。

- `detail({ accountId, externalId })` 读取详情指标。留存只存 1、2、3、5、10、30、60 秒的剩余比例；按流量来源提供曝光、点击率和人均观看时长，缺失字段省略。
- `comments({ accountId, externalId, limit })` 读取经 Hifabu 发布作品的评论，在 3d、7d 各取热度排序的第一页（约 20 条）。上传前移除 `@` 提及和回复前缀，每条截断至 500 字，仅保留文字、点赞数和时间。
- 两个方法均复用已有列表会话，计入每日翻页额度及其子额度（浏览器类合计最多 6 次，小红书最多 3 次）。经 Hifabu 发的作品优先补 24h、3d、7d 详情；历史作品只补 90 天内播放最高的 30 条详情。

---

## 3. 从已验证实现里提炼的 14 条硬规则

| # | 规则 | 出处 |
|---|---|---|
| 1 | **复用持久化 Chrome profile**，不要每次新开无痕。登录态、代理、扩展、语言都在里面 | `browser.mjs` `PROFILE` |
| 2 | 启动时带 `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling`，否则后台窗口的定时器被节流，自动化会卡死 | `browser.mjs` |
| 3 | **用真实鼠标事件**（`Input.dispatchMouseEvent`），不要 `element.click()`——部分站点忽略合成点击 | `tab.click` |
| 4 | 点之前先 `scrollIntoView({behavior:'instant'})` 再量坐标：平滑滚动会让坐标与元素错位 | TikTok `at()` |
| 5 | **UI 文案中英双匹配**：`['显示更多','Show more']`。同一账号可能被平台切语言 | TikTok `T` 表 |
| 6 | **每步回读校验**，不信任 UI 反馈：填完读回文本、设完读回可见性、开关读回 `checked`、封面对话框要等到关闭 | TikTok 多处 `throw` |
| 7 | **清空富文本编辑器要断言**：Draft.js 在 macOS 上合成 Cmd+A 无效 → 用 `commands:['selectAll']`，清完 `innerText` 必须为空 | TikTok 描述框 |
| 8 | **话题输入后等 700ms 再打空格**，否则建议列表会吃掉回车/空格 | TikTok hashtag 循环 |
| 9 | **超时按真实耗时给**：视频上传 20 分钟、发布判定 3 分钟、封面处理 4 秒级 sleep | TikTok |
| 10 | **发布成功的判定靠结果状态，不靠"点了按钮"**：轮询 URL 进入作品管理页；弹出"内容检查中，仍要发布"要处理 | TikTok 末尾循环 |
| 11 | **发布后去平台核实**：跳主页取最新 `/video/` 链接得到 id/url，而不是相信返回页 | TikTok `@ACCOUNT` |
| 12 | **失败必须留现场**：截图 + 错误信息里带路径（`~/.config/…/tiktok-error.png`），否则无法远程排障 | TikTok `catch` |
| 13 | **dry-run 必须存在**，且产出截图：跑到"发布"前一步停下，截图存档 | TikTok `--dry-run` |
| 14 | **每个平台可独立运行**（`node publishers/tiktok.mjs <dir> --dry-run`）；对应到 Hifabu 就是 `hifabu publish --platform tiktok --dry-run` 能单独跑，不需要跑整条流水线 | 各 publisher 的 `import.meta.url` 入口 |

补充两条工程性细节：

- **封闭 Shadow DOM** 里的按钮（小红书 `xhs-publish-btn`）页面 JS 看不见，但 CDP 的 `DOM.getDocument({pierce:true})` 能看到 → 用 `clickInShadow()`，别去猜选择器（`browser.mjs`）。
- **每个平台的素材解析是独立函数**（`files.mjs` 的 `filesOf`）：TikTok 用英文竖版 + 9:16 封面，小红书用 16:9 + 3:4 封面当首帧。**素材差异属于适配器，不属于内核。**

---

## 4. 每个适配器必须回答的五个问题

1. **登录态怎么来、怎么判断过期？** （`check()` 的探测点是哪个页面/接口）
2. **发布前需要哪些素材？** （视频/封面/文案/话题，尺寸与字数限制写进哪里）
3. **发布中哪一步最容易挂？** （上传？风控？编辑器？）→ 对应的重试与超时
4. **发布成功如何核实？** （必须有一个"回读"动作，不是点完就算）
5. **发布后有什么不完整？** （可见性、合集、话题审核 → `followup`）

五问答不全的适配器不允许合并。

---

### 网页扫码

支持系统页扫码的适配器在 `capabilities.qrLogin` 声明 `{ scanWith }`，并实现
`loginQr`、`qrLoginStatus` 和 `cancelQrLogin`。需要保留短信备用入口时可声明
`sms: true`。现有 `platform.list` 把能力交给系统页，`account.login.qr`
和 CLI 的 `--qr` 使用同一声明。

`driver-browser/src/qr-login.mjs` 统一清理当前账号的站点 cookie、管理无头会话、
取码和轮询、换码和关闭浏览器。适配器提供二维码识别、页面状态和平台特有的凭据保存步骤。
返回状态包括 `waiting`、`scanned`、`pending`（正在保存）、`expired`、`ok`
及 `failed`。遇到平台要求人工验证时返回 `verification_required`，扫码会话留在后台
直到打开窗口、取消、换码或超时。`takeQrVerification` 在发布机内部交接验证地址，
核对域名后正常关闭后台浏览器，再用同一账号的 profile 打开窗口并保留 cookie。
地址超出平台域名时打开该平台登录首页。二维码、验证地址与扫码会话在 Hifabu 进程内传递，
失败事件只记录 `error_code` 和人话。

## 5. 反模式（明令禁止）

| 禁止 | 原因 |
|---|---|
| 在适配器里直接写 SQLite / 飞书 API | 违反零后门律（PRD §5.3） |
| 用 `sleep` 代替 `waitFor` 作为主同步手段 | 慢且脆；只允许作为"过渡动画"级别的短等待 |
| 把平台 id 硬编码在业务逻辑里（如固定账号名） | 账号是数据，不是常量 |
| 静默 catch | 失败必须有 `error_code` + 人话 + 取证；抛 `AdapterError`，不要自己拼文案 |
| 自己迁移 `publish.state` | 状态机只有一个写入口（`transitionPublish`）；适配器只返回结果 |
| 用逆向签名调国内平台私有接口 | 合规红线 |
| 一个平台一份浏览器启动代码 | CDP 驱动必须共享 |

---

## 6. 目录建议

```
packages/
  core/                 内核：队列、状态机、快照、事件、命令注册表
  driver-browser/       Chrome CDP 驱动（tab/click/type/upload/shadow/screenshot）
  adapter-youtube/      API 后端
  adapter-bilibili/     biliup 后端
  adapter-tiktok/       Web 后端（TikTok Studio）
  adapter-xiaohongshu/  Web 后端（创作服务平台）
  adapter-douyin/       Web 后端（创作者中心，待建）
```

适配器是**独立包**，版本可单独发；契约测试（`contract.test.ts`）对每个包跑同一组用例：ready/login/check/publish(dry-run)/collect 的形状校验。

### 取样诊断（ACC-bi-13）

支持取样的平台提供可选的 `sample({ accountId, page, latestPost, hosts, limits, signal, onResponse, onDiagnostic })`。
取样只打开后台标签页并滚动，读取页面自己的请求。每个平台在适配器里定义作品或数据响应的识别规则。
作品或数据接口需返回 HTTP 2xx、显式的业务成功码和对应的作品或指标字段。接口名单以已有实现、夹具或文档为依据，避免用一段路径前缀放行。成功的作品列表可以为空。浏览器先按适配器的接口规则筛选要读取的响应体。未知接口和业务失败响应仍计入诊断，只有通过正文校验的数据响应占用样本数量和字节额度。

driver 先校验顶层页面的域名，再识别登录路径和风控路径。适配器声明允许的登录域名和扫码请求路径。`loginRoutes` 也用于识别可见的扫码 iframe，driver 不读扫码请求的正文。整页登录、内嵌提示、二维码请求和扫码轮询共用一段从首条登录线索开始计算的宽限时间（默认 2.5 秒）。宽限内收到有效数据则保留样本。宽限结束仍无有效数据则抛出 `auth`，请求挂起或重复轮询都不会延长宽限。达到取样总时限时，core 优先保留已收集的有效数据。没有有效数据时，有登录线索就标记账号需要登录并记录登录原因，两种证据都没有才记超时。风控仍走已有暂停规则。

适配器可通过 `onDiagnostic(state)` 登记随取样更新的诊断，或把诊断放在抛出的错误的 `sampleDiagnostic` 字段里。
阶段只用 `open_browser`、`open_page`、`wait_for_api`、`read_response`。可以附最后页面 URL、固定的原因枚举和按域名、CDP 资源类型、HTTP 状态码统计的响应数。core 只将白名单字段写入 `component.failed`，去掉 URL 的查询参数和片段并遮盖路径里的标识符。页面文字、Cookie、请求头、响应内容和原始报错文字不进事件。系统页通过现有事件接口读取取样诊断。

## 海外发布的提交边界（ADR-0007）

YouTube、TikTok Studio 网页版与 TikTok 官方接口通过 core 的
`publishSubmissionLedger(platform)` 记录提交。分别在发送 YouTube 末片、实际按下
TikTok Studio 的发布按钮、发送 TikTok init 请求之前调用 `reserve`。占位失败或记录
已存在时停止提交。浏览器在 `beforePress` 内检查取消状态，落账后、鼠标按下前再检查一次。
上传会话 URL 只用于当前执行，账本只保存时间、标识与已返回的平台编号。

- `publishClickError(publishId)` 有记录时返回 `result_unconfirmed`；无记录时返回空值。
- `clearPublishClick(publishId)` 供 core 在人工核对并确认重发后清理。适配器只有收到平台明确拒绝或失败时才清理本次记录。TikTok 官方接口同时维护旧版布尔键。
- 可选的 `recoverSubmission({ publishId, accountId, signal })` 按平台编号只读查询一次，返回
  `{ status: "success" | "draft", result }`、`{ status: "failed", error }` 或 `{ status: "unknown" }`。
  回读异常视为未知。函数不上传、不点击、不初始化新的发布会话。core 在回读完成后核对稿件、领取和提交记录，才写入结果。

### 投稿线路指纹（ADR-0008）

当前程序沿用 `legacy`，测试可通过 `buildHandlers` 的 `resolveSubmissionRoute` 注入
`auto` 线路。core 先看提交记录，再决定是否解析线路。解析器拿到本机 32 字节随机盐，
返回 core 选路模块生成的固定线路。适配器在不可逆边界调用
`reserve(publishId, beforeSubmit, route)`，一次写入时间、占位标识和线路指纹。
更新平台编号与恢复权时沿用这条记录。B 站续期成功后、首次启动投稿命令前占位；
封面失败后按既有规则重启命令时沿用同一线路。旧时间戳记录继续有效。

恢复时，只有指纹相同、有平台编号且适配器支持只读查询，`auto` 才通过原线路的
匹配配置查询一次。B 站直接待确认。已有记录的恢复保留当前执行的重试次数，
包括原值为零或已达到上限的任务。`legacy` 按 ADR-0007 恢复，无需线路指纹和盐文件。
盐保存在发布机状态目录。所有平台都校验普通文件类型和 32 字节长度，macOS 和 Linux
另校验所有者及 `0600` 权限。Windows 沿用凭证文件的保护方式，依赖服务用户目录继承的
ACL。初始化后盐缺失、不可读或校验失败时，已有提交转待确认，新提交在占位前停止。
错误、日志和事件只使用固定提示，不记录代理地址和盐。
