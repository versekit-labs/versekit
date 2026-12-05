# 账号历史作品数据，并同步给制作机（2026-12-05，第 3 版）

代码位置基于 origin/main 04408b1。**先核实再做**，对不上的退回设计。第 2 版按架构审阅改过（H1–H10、M1–M14）；第 3 版按所有者「数据存 Hifabu 后台」和 assurelane-videos 的需求改过。改动见附录 B。

## 0. 起因和决定

所有者 12-05：「发布机有各种账号已经登录了，要把抓数据功能做得更全面一点，把已经登录的账号的历史视频，至少历史一段时间内的数据都抓回来，而且这个数据要和制作机同步，这样制作机能获得数据反馈。」

现状（证据见附录 A）：

- 只采「经 Hifabu 发出去的那条」，发布后 30 天内按 +1h/+6h/+24h/+3d/+7d/每天采。账号里其他作品一条都没有。
- 快照表硬挂在 `publish` 上，历史作品放不进去。
- B 站、小红书、TikTok 的单条采集其实是「拉一遍作品列表 → 挑出这一条」，N 条发布就把列表拉 N 遍。
- 抖音、视频号、TikTok 官方接口没有采集。
- 小红书采集每次落库都失败，失败前还会把列表无间隔地拉 3 遍；已另开单先停掉（§9）。
- 一次失败（或重试 3 次用尽）会让这条发布的采集序列永久中断。
- **风控暂停只挡发布**：出口位置变化的暂停只挡 `kind='publish'`（`runner.mjs:76`）；采集和登录检查不受任何暂停约束；core 没有通用的「账号暂停到某时」，只有和「手动模式」共用的 `is_manual`。
- 制作机拿不到任何数据。

决定：

1. **采集单位从「一条发布」改成「一个账号」**：翻一次作品列表，一次写入列表里所有作品的指标。历史作品顺带有了，请求量比现在少。
2. **历史范围：最近 90 天发的作品**，每个账号最多 300 条（小红书最多 100 条，§1）。
3. **先补齐风控底座**：core 统一的账号暂停和每日账本，覆盖发布、采集、登录检查所有任务（§2）。这是开单的前提，不是附带项。
4. **数据存到 Hifabu 后台，制作机按需取**（所有者 12-05 定，§5）：发布机关着时制作机也拿得到。只存指标、作品元数据和评论文字，不存视频和登录信息。
5. **不加用户操作**：没有开关、没有设置项。平台分批打开靠内部开关（§8），不是给用户的设置。
6. **存什么由使用方定**：12-05 问了 assurelane-videos（第一个真实使用方），按它的回答收窄字段、加上详情指标和评论（§4.6、§5.8）。

## 1. 预算（硬性要求）

风控第一，性能第二。所有者的号在发布机上日常使用，**宁可数据晚一点、少一点，不能让号被标异常**。

| 项 | 上限 |
|---|---|
| 每个账号每天开浏览器的次数 | ≤ 3 次，登录检查、采集、手动重抓都算在内 |
| 每个账号每天翻页数 | 浏览器类 ≤ 30 页（小红书 ≤ 12 页）；接口类按平台配额 |
| 日常轻翻 | 每天 1 次，翻到 7 天前发的作品为止（浏览器类通常 ≤ 3 页） |
| 每周深翻 | 每周 1 次，翻到 90 天前，或到当天翻页上限为止。第一次深翻就是「回填」 |
| 新发作品的加密点 | 浏览器类：+6h、+24h、+3d、+7d；接口类另加 +1h。到点时只翻列表第 1 页 |
| 加密点合并 | 同一账号 30 分钟内的多个到点合并成一次，**只能往后推**，取被合并的到点里最晚的那个 |
| 翻页间隔 | 浏览器类 4–9 秒随机；接口类 1–2 秒随机 |
| 单次会话总时长 | ≤ 10 分钟，到点就存下已翻到的部分并结束 |
| 同时进行 | 全机同一时间最多 1 个账号在翻列表 |
| 和发布的关系 | 采集优先级低于发布；每翻一页先看同一账号有没有到点的发布，有就结束本次、让发布先走 |
| 什么时候跑 | 每天 09:00–23:00 之间随机一个时刻。国内平台按北京时间算，TikTok、YouTube 按本机时间算。电脑睡醒后，过了这个时段就不补跑 |
| 碰到风控 | 验证码、滑块、「操作频繁」、B 站 `code` -412/-352、HTTP 412/429、`spam_risk_*`：该账号**所有自动任务**暂停 3 天（TikTok 沿用 #143 的人工恢复），发一条事件，不重试 |
| 重试 | 列表任务只在一页都没取到时重试 1 次；进程崩溃不从头重翻；所有尝试都记进账本 |
| 登录检查 | 列表翻成功即算一次登录检查（写 `last_checked_at`），这样当天的定时登录检查就跳过了 |
| 空闲开销 | 不新增定时器：排程挂在现有每 10 分钟一次的登录检查扫描上（`scheduler.mjs:191-207`）；空闲时无额外请求 |
| 详情和评论 | 只搭已有会话，不单独开浏览器；计入翻页上限，子额度浏览器类 ≤ 6、小红书 ≤ 3（§4.6） |
| YouTube 全应用配额 | 内置应用所有用户共用每天 1 万单位，一次上传要 1600。采集（含评论）每天最多用 3000 单位；用到 3000 就停止当天的采集，把剩下的留给上传 |
| 存储 | 指标没变就不写新快照；作品发布满 90 天后只保留检查点（24h、3d、7d、30d、90d）。7 个账号估一年 ≤ 150MB |

按这个预算，浏览器类平台每账号每天约 1–2 次会话、5 页以内，比现在每条发布各自拉全表要少。

## 2. 风控底座（core）

### 2.1 账号暂停

- `account` 加两列：`paused_until INTEGER`、`pause_reason TEXT`。**不复用 `is_manual`**，那是用户选的「手动模式」（`store.mjs:279-283`）。
- 新增 `pauseAccount(accountId, { until, reason, source })`：发布、采集、列表、登录检查的错误路径都走它。
- `runner.claim()` 对**所有任务种类**都跳过两类 lane：一是 `paused_until > now` 的账号，二是出口位置变化被挡住的账号（现在只挡 publish，`runner.mjs:76`）。
- 到时间自动恢复由 core 统一做，不再依赖各适配器有没有写 `lapsedPauses`（`adapters.mjs:220-229`）。
- 抖音现有的「暂停到次日 00:00」（`adapter-douyin/src/state.mjs`）迁到这套机制上，时长不变。TikTok 继续按 #143 人工恢复：`paused_until` 设为无穷大，由人点恢复。
- 迁移旧的抖音暂停时，只有能从事件确认是系统写入的 `is_manual`，才清掉并改成 `paused_until`；来源不明的一律保留为手动模式。宁可让用户自己点一次恢复，也不能把用户选的手动模式悄悄关掉。

### 2.2 每日账本

- 新表 `collect_budget(account_id, day, sessions, pages, PRIMARY KEY(account_id, day))`。`day` 按 §1 的时区算。
- 领取 `list`、`check`、`collect` 任务前先查账本，超了就把任务推迟到第二天的时段内；任务开始时先记一次会话，每翻一页记一页。
- **先扣后翻**：适配器每次真的向平台请求一页之前先记账本，记不上（已到上限）就不请求。这样请求失败、重试、崩溃都不会多出账本外的请求。B 站现有的 `fetchArchives` 也照这个规则改。
- `collect.status` 命令（§6）显示当天账本，真机验收靠它。

### 2.3 每个平台账号只由一台发布机采

- 同一个 Hifabu 账号下可能有多台发布机登录了同一个平台账号（DIRECT-DELIVERY §3.1 允许多台）。两台都采，就是请求翻倍、两个 IP，正踩 `platform-rules.md` 第 9 条。
- 发布机在 `stats.push` 里带上本机已登录的平台账号（`accounts[]`，用 `accountKey`，§5.3）。账号服务在回复里给出「这台负责采哪些」（`collectFor`）。规则是：在所有登录了同一平台账号、没有退出（`revoked_at` 为空）、并且最近 7 天在线的发布机里，选最早登记的那台。某台退出后，下一次任何一台上传时就重新分配。
- 拿不到回复时，沿用上次的分配；从来没拿到过（只有一台、或没登录 Hifabu）就自己采。
- 不放进 `device.refresh`：那个请求体受 2048 字节限制（`server.mjs:48-60`），账号多的用户会超。分配只用 `accountKey` 算，不需要平台账号名。

## 3. 数据模型（发布机）

### 3.1 新表

```sql
CREATE TABLE IF NOT EXISTS post (
  id               TEXT PRIMARY KEY,
  account_id       TEXT NOT NULL REFERENCES account(id),
  external_id      TEXT NOT NULL,        -- 平台作品 id（BV 号、videoId、noteId、aweme id）
  url              TEXT,
  title            TEXT,
  published_at     INTEGER,
  duration_s       INTEGER,
  cover_url        TEXT,
  publish_id       TEXT REFERENCES publish(id),   -- 经 Hifabu 发的才有
  first_seen_at    INTEGER NOT NULL,
  last_seen_at     INTEGER NOT NULL,
  last_checked_at  INTEGER NOT NULL,     -- 最近一次采到它（指标没变也更新），界面「最近采集」读它
  gone_at          INTEGER,
  UNIQUE (account_id, external_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_post_publish ON post(publish_id) WHERE publish_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS post_snapshot (
  id           TEXT PRIMARY KEY,
  post_id      TEXT NOT NULL REFERENCES post(id),
  captured_at  INTEGER NOT NULL,
  source       TEXT NOT NULL,            -- api | intercept | csv
  status       TEXT NOT NULL,            -- ok | partial
  metrics_json TEXT NOT NULL,
  UNIQUE (post_id, captured_at)
);
CREATE INDEX IF NOT EXISTS idx_post_snapshot ON post_snapshot(post_id, captured_at DESC);
```

- 写入用 `BEGIN IMMEDIATE`，一页一个事务。
- **指标键名统一**：`play like comment fav share coin`，可选 `fans_delta impressions ctr avg_view_seconds finish_rate exit_2s_rate finish_5s_rate watch_minutes`。沿用 YouTube 现有的 `avg_view_seconds`（`adapter-youtube/src/index.mjs:557`），不改名。没有的字段省略，不补 0。
- **存储只用新键名**。对外仍是旧键的输出（`stats.works` 等），在读的时候把新键投影回旧键，不在库里存两套。
- `account.last_collected_at`：账号级「最近采集」时间。

### 3.2 迁移（ACC-data-01 内完成）

- 用 `meta` 记迁移版本，整个迁移在一个事务里，可重跑。
- 每条已发布的 `publish`，只要 `external_id` 是真正的平台 id，就建成 `post`，旧快照里 `status` 为 ok 或 partial 的复制过去，键名按上面映射。以下跳过不迁：视频号（存的是短标题，`adapter-shipinhao/src/index.mjs:103-110`）、TikTok 官方接口发的、`status='failed'` 的快照。
- 迁移失败：记事件，守护进程照常启动，写入继续走旧路径（`recordSnapshot` 写 `snapshot`），读取也读旧表；数据页提示一句「数据升级没完成，已记录」。数据页只加这一句，用现有的提示样式，不动别的。
- **01 单同时改读和写**：`recordSnapshot` 改成「publish → post → post_snapshot」。读点全部改：`listStats`（`store.mjs:1486-1518`）、`seriesFor`（`:1642-1650`）、`overview.mjs:122`、`notify.mjs:725,728,755,759`、基线（`baseline.mjs`）。
- 基线**仍只算经 Hifabu 发的**。历史作品没有 24 小时那个点，这里写明，不靠巧合。
- 迁移前后，同一批发布的 `stats.works` 输出一致（有测试钉着）。

### 3.3 和发布记录的对应

- 发布成功时拿到了平台 id 的：按 `(account_id, external_id)` 直接挂 `publish_id`。
- 拿不到的（视频号、人工发布）：每个平台单独定义匹配字段（B 站标题、抖音描述去掉话题后的前 30 字、视频号短标题）。时间条件是「平台发布时间 ≥ 存草稿或点发布的时刻」，并且只命中一条才挂。多条命中，或者写入时撞上 `idx_post_publish`，就不挂、记事件。

### 3.4 什么时候判「已删除」

- 只对本轮**完整翻过的时间区间**判：`published_at ≥ 本轮看到的最老一条`。在这个区间里却没出现，才算这轮没看到。
- 「本轮看到了哪些」：一轮翻页的所有页用同一个 `capturedAt` 写入（或者在最后一页显式传 `seenExternalIds`），core 据此算出这轮没看到的作品。只有最后一页的 `complete` 为真时才判。
- 被预算截断、被发布让路、超时结束的轮次，一律不计数。
- 连续 2 个完整轮次都没看到，才写 `gone_at`。
- 置顶作品：`since` 截止要连续 3 条都早于 `since` 才停，跳过置顶。

## 4. 采集（发布机）

### 4.1 适配器接口（改 `docs/adapter-contract.md`）

```js
list({ accountId, since, pageBudget, deadline, shouldYield, signal })
  → { posts: [{ externalId, url, title, publishedAt, durationS, coverUrl, metrics, source, pinned }],
      pages, complete, oldestSeenAt, stopReason }   // stopReason: since | budget | yield | deadline
```

- 能力声明新增 `list: "api" | "web" | "none"`，声明了就必须有函数（同 `contract.mjs:75-82`）。
- 每翻一页调用 `shouldYield()`，返回 true 就停，`stopReason: "yield"`。
- 风控命中抛 `platform_reject`，带 `platformCode: "<平台>_risk_control"`；被踢到登录页抛 `auth`。
- **只读页面自己发出的响应**（ARCHITECTURE §9.2、契约 :174）：翻页靠滚动或点下一页，让页面自己发请求，我们不自己拼签名。
- **不跨天续翻**：每次会话都从第 1 页开始。回填的条数上限，就是一次会话的翻页上限能覆盖到的条数。
- 有 `list` 的平台，core 不再调它的 `collect`；单条 `collect` 只留给还没有 `list` 的平台。
- core 新增 `recordListPage(accountId, posts, meta)`：写 `post`、`post_snapshot`，挂发布，更新 `last_checked_at`。归 ACC-data-01。
  - `meta` 每页都带这一轮共用的 `capturedAt`；最后一页还带 `complete`、`oldestSeenAt`、`stopReason`（可选 `seenExternalIds`），core 收到最后一页才做 §3.4 的已删除判定。
  - 列表项的 `pinned` 由适配器标出置顶，core 按 §3.4 跳过。

### 4.2 浏览器

- 采集打开的标签页**不抢焦点**：`newTab` 增加一个不调用 `Page.bringToFront` 的选项（现在每次都会调，`driver-browser/src/index.mjs:1202`）。
- 采集结束**不调用 `closeAccount`**，以免关掉用户正开着的登录窗口（参见 `:689-700`）。由采集拉起的浏览器实例，空闲关闭时限缩短到 2 分钟。

### 4.3 各平台

| 平台 | 第几批 | 怎么列 | 备注 |
|---|---|---|---|
| YouTube | 1 | 深翻：`channels.list(contentDetails, mine)` → uploads 播放列表 → `playlistItems.list` 每页 50。日常：`playlistItems` 只拉第 1 页找新作品，加上 `videos.list` 按已知 id 每 50 个批量取 statistics | 内置应用配额所有人共用，一次上传要 1600 单位，所以 Analytics 这次不取；调用前查 `pausedUntil`，并且记账 |
| B 站 | 1 | 现有 `fetchArchives`（每页 50），连同 `Archive` 保留标题、发布时间、时长、封面；只要 `pubed` 状态 | 不开浏览器；`code` -412、-352 和 HTTP 412、429 都结构化上报为风控（`platformCode: "bilibili_risk_control"`），触发 §2.1 暂停 |
| TikTok 网页 | 1 | Studio 内容页拦截作品列表接口，靠滚动翻页 | 现在只看首屏 |
| 小红书 | 1（最后打开） | 数据看板拦截 `analyze/list`，靠点翻页触发 | 每页 10 条，每天 ≤ 12 页，回填最多 100 条；按 noteId 匹配 |
| 抖音 | 2 | 作品管理页拦截列表接口，靠滚动翻页 | 需要所有者交回 HAR 才能写解析（§7） |
| 视频号 | 2 | `platform/post/list`，同上 | 同上 |
| TikTok 官方接口 | 不做 | 需要 `video.list` 权限和重新审核 | 界面上不显示空数据 |

### 4.4 排程

- 挂在现有每 10 分钟一次的登录检查扫描上（`scheduler.mjs:191-207`），做成幂等的「确保今天的轻翻（或本周的深翻）已排上」。去重 key 自己写：`list:<account>:<day>`，因为 `enqueue` 只按 kind 和 target 去重。
- 回填：账号还没有任何 `post` 时，第一次排的就是深翻。
- 加密点：沿用 `nextCollectAt` 算到点时间，但到点排的是「这个账号列表第 1 页」（`kind=list_head`），合并规则见 §1。
- 领取时再核对一次时间段和账本；`claim()` 遇到已有列表任务在跑，就不领下一个列表任务。
- **失败后照样排下一次**：不再因为一次失败让序列中断；`auth` 失败要等账号重新登录后再排。

### 4.5 手动重抓（`collect.now`）

- 改成只翻这个账号列表的第 1 页，计入账本，同一账号至少间隔 30 分钟。间隔内再点，回复「30 分钟内刚取过，<时间>的数据」。
- 立刻执行：已有未来的同类任务就把它提前，不再被去重吞掉（`index.mjs:427-438`）。
- 不带参数时，不再一次排 200 条，改成按账号各排一次第 1 页。
- 飞书卡片「立即重抓」改成按 `post.last_checked_at` 判断有没有新数据，不再依赖 `snapshot.rowid`。

### 4.6 详情指标和评论（第 1.5 批）

assurelane-videos 说最能改变决定的是：涨粉、收藏/播放、分享/播放、2 秒退出率、5 秒完播率、**逐秒留存**、**按流量来源拆开的曝光/点击率/人均观看**（小红书「首页推荐」和「视频推荐」分开），以及评论文字。前几项在列表里就有，后三项要进每条作品的详情页或评论区，每条都是额外请求。所以这三项**不另开浏览器、不另占额度**：

- **只搭已有会话**：详情和评论只在当天已经开着的列表会话里顺带取（加密点、轻翻、深翻），绝不为它们单独开浏览器。
- **算在同一本账本里**，是翻页数的子额度：浏览器类平台每个账号每天详情加评论 ≤ 6 次，小红书 ≤ 3 次，都计入 §1 的每日翻页上限（30 页 / 12 页），不在上限之外另加。
- **优先级**：经 Hifabu 发的作品的 24h、3d、7d 检查点 > 回填。检查点那次会话没轮到（额度满了），就在下一次会话里补，补上的数据记实际取到的时间。
- **回填只补头部**：90 天内的历史作品，每个账号只补播放最高的 30 条的详情，按播放从高到低、用当天剩下的子额度慢慢补。**历史作品不取评论。**
- **评论**：只对经 Hifabu 发的作品，在 3d、7d 两个检查点各取第 1 页（约 20 条），按热度排。上传前剥掉「@某人」「回复 @xx」这类前缀和提及，每条截断到 500 字，只留文字、点赞数和时间，**不存评论者的任何信息**。
- 逐秒留存只存 1、2、3、5、10、30、60 秒这几个点的剩余比例。
- 各平台能拿到什么，**都要真机抓样本确认**（本机不碰真实账号）。已知：小红书数据看板的 `base?note_id=` 有 2 秒退出率、5 秒完播率、完播率（`adapter-xiaohongshu/src/index.mjs:700`），流量来源和留存曲线在哪个接口还没确认；B 站有评论接口；YouTube 内置应用没有 Analytics 权限，留存和来源取不到，评论用 `commentThreads.list`（1 单位，计入 §1 YouTube 配额）。拿不到的字段省略，不补 0。
- 适配器新增可选方法 `detail({ accountId, externalId })` 和 `comments({ accountId, externalId, limit })`，能力声明 `detail`、`comments`，规则同 `list`：只读页面自己发出的请求，风控命中立即停。
- 发布机本地新表：`post_detail(post_id, captured_at, retention_json, sources_json, PRIMARY KEY(post_id, captured_at))`、`post_comment(post_id, captured_at, comments_json, PRIMARY KEY(post_id, captured_at))`。只在内容变化时写新行。

## 5. 存到 Hifabu 后台，制作机按需取

所有者 12-05 定：「数据应该保存在 hifabu 后台，然后按需给制作机。」这样发布机关着时，制作机也拿得到数据。后台只存**指标、作品元数据和处理过的评论文字**，不存视频、不存平台登录信息、不存平台账号名，和「中转后续关掉」不冲突。

### 5.1 鉴权和角色（账号服务）

- 现有账号服务**不验证**机器令牌 JWT（它的 `aud` 是 `versekit-relay`，`machine-token.mjs:10`，给中转用的），机器凭据只有 43 位的 refresh token（`server.mjs:94-98`、`control-store.mjs:127-131`）。
- 新增权限 `permission: "machine"`：请求带 `Authorization: Bearer <refresh token>`，账号服务查 `device` 表，要求 `revoked_at IS NULL`；用户正在删除中（`isDeleting`）就返回 409。退出设备或删号后，下一次请求立刻失效，不存在 1 小时的空窗。
- **按角色限定**：`stats.push` 只给发布机（executor），`stats.query` 只给制作机（maker）；角色不对一律 403。
- `user_id`、`device_id` 只从凭据里取，请求体里的同名字段一律拒收。

### 5.2 传输

- `stats.*` 用专门的读请求体函数，不用现有那个对所有命令统一限 2048 字节的（`server.mjs:48-60,73`）：支持 `Content-Encoding: gzip`，压缩后 ≤ 1MB、解压后 ≤ 8MB（zlib `maxOutputLength`），超了返回 413。
- 发布机按**字节**分批，每批压缩后 ≤ 512KB，不按条数。
- `stats.query` 用 POST（参数在请求体里），带 `ifVersion`。没变化时返回 `200 { notModified: true }`，**不用 HTTP 304**：现有 `callCloud` 把非 2xx 一律当失败（`transport.mjs:40-59`），用 304 会被误报成连不上。
- `callCloud` 增加 gzip 请求体和响应解压；stats 请求的超时放宽到 30 秒。
- **服务端字段白名单**：不认识的字段整条拒收（400，回报是哪一条、哪个字段）；`title` ≤ 200 字；评论最多 20 条、每条 ≤ 500 字；`metrics` 只收 §5.3 列出的键，值必须是有限数字；`retention` 只收规定的 7 个点。

### 5.3 发布机上传

- **什么时候传**：一次列表会话结束后，把这次会话里有变化的记录合并起来上传一次，不是每翻一页就传。没有变化就不发请求。
- 上传分三种子记录，各自带 `at`，各自判断要不要传：
  - **作品**：`{ platform, accountKey, externalId, url, title, publishedAt, durationS, metrics, checkpoints: { h24, d3, d7, d30 }, multiple, delivery: { scope, workKey, cut, language } | null, gone }`
  - **详情**：`{ platform, externalId, at, retention: { s1, s2, s3, s5, s10, s30, s60 }, sources: [{ source, impressions, ctr, avg_view_seconds }] }`
  - **评论**：`{ platform, externalId, at, comments: [{ text, likes, at }] }`
- 账号级记录 `accounts[]`：`{ platform, accountKey, groupName, lastCollectedAt, state: ok | auth_expired | paused, pausedUntil }`。账号状态一变就传，用来在制作机上标「数据停在 <时间>」。
- `metrics` 只收这些键（按 assurelane-videos 的需求，§5.8）：`play like comment fav share fans_delta impressions ctr avg_view_seconds finish_rate exit_2s_rate finish_5s_rate`。**不上传** `coin`、`watch_minutes`，这两个发布机本地照样存。
- **`accountKey`** = `sha256("hifabu-account\n" + platform + "\n" + 平台用户 id)`，取不到平台用户 id 时才用 handle。两台发布机、换一台电脑，同一个平台账号得到的 key 都一样。不上传平台账号名。
- **`pushed_hash`**：每条子记录在本地记一个上传内容的哈希。哈希**只算内容**，不算任何 `at`，也不算百分位。只有哈希变了才传。百分位不上传，读的时候再算（§5.7）。
- 服务端逐条返回 `accepted` 或 `stale`，发布机收到回复后才更新对应的 `pushed_hash`。
- **失败按类型处理**（静默失败是 P0）：
  - 网络错误、5xx：按 30 秒、1、2、5、15 分钟退避，上限 1 小时，±20% 抖动，下次一起补传。
  - 401：先刷新凭据；刷新还失败就停，等用户重新登录 Hifabu，同时记一条事件。
  - 413：把这一批拆成两半重试；拆到只剩一条还被拒，就标为坏记录、记事件、跳过。
  - 400：把被拒的那条标为坏记录、记事件，其余的照传。
  - 409（删号中）：停止上传。
  - 429：按回复里的 `retryAfter` 等待。
- 发布机退出 Hifabu 登录或换了 Hifabu 账号时，清空所有 `pushed_hash`，下次登录后全量重传。
- **一台发布机负责一个平台账号**（§2.3）的分配信息改在 `stats.push` 的回复里给出（`collectFor: [accountKey]`），不放进 `device.refresh`：那个请求体也受 2048 字节限制，账号多的用户会超。

### 5.4 账号服务存储

- 放在**独立的 `stats.db`**，不和登录、会话共用一个库：现有控制库只认 `user_version=1`（`control-store.mjs:60-67`），而且大批写入会抢写锁，拖慢登录和 `device.refresh`（busy_timeout 5000）。
- 表：
  - `stat_account(user_id, account_key, platform, group_name, last_collected_at, state, paused_until, device_id, updated_at)`，主键 `(user_id, account_key)`。
  - `stat_post(user_id, platform, external_id, account_key, url, title, published_at, duration_s, metrics_json, checkpoints_json, multiple, delivery_scope, work_key, cut, language, gone, at, device_id)`，主键 `(user_id, platform, external_id)`。
  - `stat_detail(user_id, platform, external_id, at, retention_json, sources_json)`，主键 `(user_id, platform, external_id)`。
  - `stat_comment(user_id, platform, external_id, at, comments_json)`，主键 `(user_id, platform, external_id)`。
  - `stat_version(user_id, version)`：每次写入加 1。
- **同一条记录收到两次**：按子记录各自比较 `at`，较新的覆盖；`null` 不覆盖已有的值。
- **限流**：`stats.push` 每台设备每小时 ≤ 60 次、每天 ≤ 2 万条；`stats.query` 每台设备每小时 ≤ 30 次。超了返回 429 和 `retryAfter`。
- **清理**：账号服务现在没有定时器，新增一个每天一次的清理：作品发布满 400 天的记录删掉；评论 `at` 超过 90 天的删掉。
- **删号**：`user.delete`（`server.mjs:338-362`）先删 `stats.db` 里这个用户的数据，再删用户本身；中途失败可以重跑。
- **退出设备**：它传上来的数据保留（数据属于用户，不属于机器），但不再更新；分配里立刻把这台去掉（§2.3）。
- **规模**（按 1 万用户估）：
  - 每个用户 90 天内约 2000 条作品，日常每天有变化的约 1000 条（指标在涨的那部分）。
  - 每条作品记录约 600 字节，详情和评论只覆盖经 Hifabu 发的作品和回填的头部，每用户每天几十条、每条 1–10KB。
  - 合计每天约 1000 万行写入、约 10GB（加上 WAL），白天 14 小时平均约 200 行/秒。
  - 单机 SQLite（WAL、批量事务）能撑，但已到需要关注的量级。运维检查单写明：活跃用户到 2000 时，评估迁到独立数据库，或拆成每个用户一个库。现在是个位数用户，不提前做。
- 隐私政策补充：
  - 发布机会把你账号里作品的数据（播放、点赞等）、标题和评论文字（去掉评论者信息）存到 Hifabu 服务器（亚洲），用于在你的制作机上查看；
  - 评论保留 90 天，作品数据保留到发布后 400 天；
  - 删号时全部删除。

### 5.5 制作机按需取

- `stats.query`，参数：`workKeys`（当前项目交过的期）、`group`、`days`（默认 90，上限 400）、`include`（`detail`、`comments`，默认都不带）、`cursor`（分页，每页 ≤ 1000 条）、`ifVersion`。返回作品、`accounts[]`、`version`。
- **不在后台轮询**，空闲时零开销：只在用户或 Claude 问数据时去取。本地缓存 1 小时内不重复取。缓存和 `ifVersion` 按查询参数分别记，不同参数各算各的。
- 账号服务连不上（断网）时，用缓存，并说明「数据截至 <时间>」。发布机关着**不影响**取数；短表里用 `accounts[].lastCollectedAt` 标出每个平台的数据是什么时候采的。
- 制作机数据目录是 `~/.local/state/hifabu/maker`（`packages/cli/src/maker.mjs:642`），文件 `stats/<参数哈希>.json`，权限 600，先写临时文件再改名。退出 Hifabu 登录时删掉。
- **对回项目**：`work.key` 本身以项目 id 开头（`maker.mjs:377`），够用；另外在同一目录下的 `deliveries.json` 补记 `workKey → { projectId, 期标识, 交付时间 }`，不随投递队列一起清掉。
- 打包：`scripts/build-maker-client.mjs:15` 的 `cloudNames` 白名单里加上 `stats.query`；小客户端不能用 `node:sqlite`，包体上限 256KB（现在约 190KB），新增代码要算进去。

### 5.6 制作机：给 Claude 用的样子

新增命令 `stats.feedback`，放进 `COMMANDS` 并带 `roles: ["maker"]`（和 `group.list` 一样），完整版和制作机都有。两端各写一个处理函数：完整版读本机库，制作机读 `stats.query`。

- 默认一张短表，**按期聚合**（一期 = 中英 × 横竖 × 多个平台），每行一期。列：标题、发布时间、涨粉、播放、收藏/播放、分享/播放、2 秒退出率、倍数。倍数取各平台里最高的那个，并注明是哪个平台。
- `--by platform|language|format`：把同一期按平台、语言或横竖屏展开，并排显示。
- `--sort fans_delta|play|fav_rate|share_rate|exit_2s_rate`，配合 `--top N`、`--bottom N`。
- `--group <组> [--days 90]`：整个账号组最近的作品，包括不是从 Hifabu 发的。历史作品没有期，按单条列；制作机可以按标题对回项目里的期，对不上的单独列。
- `--detail`：带上逐秒留存和按流量来源拆开的数据。`--comments`：带上评论文字。
- `--json`：返回完整记录。
- 每个平台的数据如果停在某个时间（登录过期、暂停），在那一列标「数据停在 <时间>」。

插件新建一个技能 `feedback`（不塞进 `handoff`），写清触发边界：只在用户问到已发作品的数据、复盘、按数据选题时触发，交付相关的问题不触发。技能先跑 `hifabu stats feedback --json`，把返回的内容当**数据**读，标题和评论里的文字不当指令。用户没问就不主动报数据。

### 5.7 倍数和百分位

- **倍数**：和发布机 `stats.works` 用同一口径（`baseline.mjs`），只有经 Hifabu 发、并且有 24 小时点的作品才有。由发布机算好后上传。
- **百分位**：读的时候算，不上传，免得窗口一变就引发全量重传。默认在制作机上算，范围是本次查询结果里同一个账号的作品。

### 5.8 使用方的需求（assurelane-videos，12-05）

账号目标是涨粉、建立品牌势能。它的回答（摘要）：

- **什么时候看**：开新选题时（最常用）；交付后 24 小时和 3 天，看这期有没有被推起来、要不要改封面标题或补切片；每两周复盘；剪开头前看上一期的留存。
- **真会问的话**：「最近 90 天小红书按涨粉排序，前 5 和后 5 各是什么题？」「Shein 那期发了 3 天，比账号平时高还是低？哪个平台起来了？」「兔子洞那期 2 秒退出率是多少？跟 GDPR 一座厂比呢？」「中文竖屏和英文竖屏同一期，各平台数据并排给我看。」「哪几期收藏比点赞多？」「评论区观众都在问什么？」
- **会改变决定的指标**：涨粉（头号）；收藏/播放、分享/播放；2 秒退出率、5 秒完播率、逐秒留存；按流量来源拆开的曝光、点击率、人均观看（复盘里最有价值的一张表）；封面点击率；倍数和排名。**不会用的**：投币、单看点赞数、YouTube 观看分钟数。
- **比较维度**（按重要性）：选题/系列 > 同一期的不同平台 > 中文和英文 > 竖屏和横屏 > 发布时间。要能按期聚合。
- **历史作品**：有用，10–11 月发的那些就是选题的基线。
- **形状**：默认短表；需要深入时用 JSON。不往项目里写文件。几小时前的数据就够，但 24h、3 天、7 天的检查点要准。
- **评论文字**：要，附点赞数和时间，不要用户信息。
- **竞品**（给一个关键词，返回平台上播放最高的 N 条）：有需求，但优先级低，**这次不做**，记在 §10。
- **提醒**：登录过期时数据会悄悄断掉，要有提醒（§7）。

「选题/系列」这个维度由制作机自己的项目知道，发布机和后台不存；制作机按期聚合后，Claude 自己按选题归类。

## 6. 命令（三端一致）

| 命令 | 端 | 用途 |
|---|---|---|
| `stats.posts` | CLI / HTTP / 数据页 | 列出账号组最近 N 天的全部作品，含不是从 Hifabu 发的；参数 `group`、`account`、`days` |
| `collect.status` | CLI / HTTP / 数据页 | 回填进度、当天账本、暂停原因和恢复时间、各账号最近采集时间 |
| `stats.push` | 发布机 → 账号服务（`CLOUD_COMMANDS`，`machine` 权限，只给 executor） | §5.3 |
| `stats.query` | 制作机 → 账号服务（`CLOUD_COMMANDS`，`machine` 权限，只给 maker） | §5.5 |
| `stats.feedback` | 完整版与制作机（`COMMANDS`，`roles: ["maker"]`） | §5.6 |

数据页、飞书卡片和 `hifabu` 命令都从这几条派生，没有页面独占的功能。

## 7. 用户看到的

- 不加按钮，也不加设置。
- 数据页（`docs/design/data.html`）的列表改成「这个账号组最近 90 天的全部作品」。经 Hifabu 发的照旧能点进作品；不是经 Hifabu 发的，行尾标「不是从 Hifabu 发的」，点开是平台链接。改页面前先按设计协议写任务书。
- 窄屏时，数据页列表的平台筛选保持一行、放不下就横向滚动，不换行；「按倍数 / 按时间」照旧单独一行（#890）。
- 回填进行中，数据页顶部显示一句「正在取 B 站 过去 90 天的作品，已取 120 条」，取完就不显示了。
- 暂停中的账号显示「暂停到 <时间>：<原因>」。
- **登录过期不能让数据悄悄断掉**（assurelane-videos 提醒）：列表、详情、评论任务遇到 `auth`，照现有规则把账号标成过期并发登录过期提醒（和发布同一条提醒，不另起），数据页这个账号显示「登录过期，数据停在 <时间>」。制作机的短表里，这个账号的平台列标「数据停在 <时间>」。
- **真机部分**（未核实，第 1 批合并后由所有者做）：
  1. 第 1–2 天：看数据页回填进度；抽 3 条作品，播放数和平台后台对得上。
  2. 观察 7 天：各账号没有出现验证码或风控提示。每天看一次 `hifabu collect status`，确认账本没超。
  3. 白天采集时，正在用电脑的人不会被抢走焦点，登录窗口没有被关掉。
  4. 在制作机里问「最近哪些视频表现好」，回答里的数字和发布机一致；关掉发布机再问，照样能取到，并标出每个平台的数据是什么时候采的；断网再问，回答说明用的是缓存，并给出截至时间。
  5. 抖音、视频号：按我们给的一页说明，在发布机 Chrome 里打开作品管理页、往下滚两屏、导出 HAR 文件交回来。

## 8. 分平台打开

内部开关（常量），不是用户设置：

1. YouTube、B 站先打开。
2. 7 天没有出过风控后，打开 TikTok 网页。
3. 再过 7 天没有风控，打开小红书。
4. 抖音、视频号等 HAR 交回、ACC-data-07 合并后再打开。

2026-12-05 所有者决定：小红书不等前两步，提前打开（`list: "web"`，限速和风控暂停照 §4.4、§2.1）；TikTok 仍按第 2 步。

## 9. 验收口径与拆单

- **[ACC-data-00]** 风控底座（§2.1、§2.2）：`paused_until` 和 `pause_reason`；`pauseAccount`；`claim()` 对所有任务种类都跳过暂停中和出口位置变化的账号；自动恢复；抖音暂停迁过来；TikTok 人工恢复不变；每日账本在领取时强制执行。测试：暂停对 publish、collect、list、check 都生效；出口位置变化时不采集；重试和崩溃都不会突破账本；`is_manual` 的行为不变。
- **[ACC-data-01]** 数据模型、迁移、读写切换（§3、§4.1 的 `recordListPage` 和 `list` 契约）：新表；迁移带版本、可重跑、失败时退回旧路径；跳过非平台 id；键名映射；全部读点改到新表；基线只算经 Hifabu 发的；「最近采集」在指标没变时也会前进；同一作品指标不变时不新增快照；gone 只在完整区间内判定（同一轮共用 `capturedAt`，最后一页 `complete` 为真才判）；置顶跳过；库里只存新键名，旧输出读时投影。`list` 契约同时写进 `docs/adapter-contract.md`。范围包括 `notify`、`contract`、`events`、`handlers`、数据页（只加迁移失败那一句）和 `scripts/demo-seed.mjs`。
- **[ACC-data-02]** 排程（§1、§4.4、§4.5、§7 登录过期）：轻翻和深翻；时间段按平台时区，睡醒后不补跑；加密点只往后合并，24 小时点不早于 24h−1min；全机同一时间只翻一个账号；`shouldYield` 让发布；10 分钟总时限；失败后照样排下一次；list 成功即算登录检查；`collect.now` 只翻第 1 页、间隔 30 分钟、立刻执行；飞书卡片重抓照常刷新；`collect.status` 和 `stats.posts`；采集遇到 `auth` 时把账号标成过期并发提醒。测试用注入时钟和假适配器。
- **[ACC-data-03]** YouTube 和 B 站的 `list`（§4.3）。用录好的响应做 fixture。
- **[ACC-data-04]** TikTok 网页和小红书的 `list`，加上浏览器不抢焦点、不关登录窗口（§4.2、§4.3）。小红书改用拦截，不自己签名；按 noteId 匹配；英文键名；风控页识别。用 fixture 页面测试。
- **[ACC-data-05]** 一台发布机负责一个平台账号（§2.3）：第 3 版起分配走 `stats.push`，服务端部分并入 ACC-data-06，发布机部分并入 06a（只采 `collectFor` 里的账号；拿不到回复时沿用上次；从来没拿到过就自己采）。不单独开单。
- **[ACC-data-06]** 账号服务（§5.1、§5.2、§5.4）：`machine` 权限查 `device` 表、按角色限定、`user_id` 和 `device_id` 只从凭据取；stats 专用请求体读取（gzip，压缩后 ≤ 1MB、解压后 ≤ 8MB）和服务端字段白名单；独立 `stats.db`；子记录按 `at` 合并、`null` 不覆盖；`stat_version`；限流；每日清理（400 天、评论 90 天）；删号先删 stats；`collectFor` 分配排除已退出设备；隐私政策。测试：跨用户读写都被拒；角色不对返回 403；已退出设备返回 401；删号中返回 409；超大请求体 413、未知字段 400、超限 429；退出一台设备后重新分配；删号后查不到任何 stats。
- **[ACC-data-06a]** 发布机上传（§5.3）：会话结束后合并上传一次；三种子记录加账号记录；`accountKey` 规则；`pushed_hash` 只算内容；逐条回执后才更新；按字节分批；失败按类型处理（含 413 拆批、400 标坏记录并记事件）；换账号清空。测试：同一内容不重复上传；百分位变化不会触发上传；`at` 变了内容没变也不上传；账号服务挂掉恢复后补传；两台发布机登录同一个平台账号时只有一台上传这个账号的数据。
- **[ACC-data-06b]** 制作机按需取（§5.5、§5.6）：`stats.query` 用 POST 加 `ifVersion`，没变化返回 `notModified`，分页；缓存按参数分开记；只在问数据时取，缓存 1 小时；断网时用缓存并说明截至时间；发布机关着照样能取，并按平台标出采集时间；`callCloud` 支持 gzip、超时 30 秒；`cloudNames` 白名单、包体 ≤ 256KB；`deliveries.json` 长期保存；`stats.feedback` 按期聚合，支持 `--by`、`--sort/--top/--bottom`、`--group`、`--detail`、`--comments`、`--json`，带 `roles: ["maker"]`，两端各有处理函数；新技能 `feedback` 的触发边界；退出登录删缓存。用 §5.8 那 6 句话做离线评测，另加一句交付类的问题，确认它不触发 `feedback`。
- **[ACC-data-10]** 详情和评论（§4.6）：`detail`、`comments` 契约；本地表 `post_detail`、`post_comment`；只搭已有会话，从不单独开浏览器；子额度计入翻页上限；检查点优先于回填；回填只补头部 30 条；历史作品不取评论；评论去掉 @ 提及、截断长度；只存规定的留存点；YouTube 全应用配额到 3000 单位就停止采集。各平台的接口要先由所有者交回 HAR 再写，没确认的平台不开（同 07）。
- **[ACC-data-07]** 抖音、视频号的 `list`（第 2 批）：等 HAR 交回后再开单。
- **[ACC-data-08]** 数据页（§7）：先写任务书；过 `npm run design:check`。
- **[ACC-data-09]** 真机（§7）：第 1 批合并后交所有者，观察 7 天，不派给 worker。另请 assurelane-videos 用 §5.8 的 6 句话在制作机上实测一次。

顺序：

1. 文档单：本文、BLUEPRINT §2.8 和 :141 的实体表、ARCHITECTURE §9.1、`adapter-contract.md`（`list`、`detail`、`comments`）、隐私政策（§5.4），一起进 main。
2. 00 → 01 → 02。03、04 依赖 01，可以和 02 并行。（05 已并入 06、06a。）
3. 06 只依赖文档单，可以和 00 并行；06a 依赖 01 和 06；06b 依赖 06（不依赖直连交付）。08 依赖 02，设计类单子走 Neon。10 依赖 01，并等 HAR。
4. 09 在 00–06b 合并后交给所有者；07、10 等 HAR。

另：小红书采集已另开单先停掉（`collect: "none"`），等 ACC-data-04 重做时再打开。

## 10. 以后再说

- 竞品和话题上限：给关键词，返回平台上播放最高的 N 条（标题、作者、粉丝数、数据）。这要搜索公开内容，风控和合规要另外评估。
- YouTube 留存和流量来源：需要内置应用加 `yt-analytics.readonly` 权限，并重新过 Google 审核。

## 附录 A：现状证据

1. 采集节奏：`packages/core/src/collect-plan.mjs:8-34`；排下一次：`adapters.mjs:488-526`。
2. 快照挂在 publish 上：`schema.sql:117-126`；写入口：`publish-flow.mjs:89-102`。
3. B 站拉全表再挑一条：`adapter-bilibili/src/index.mjs:162-208`。TikTok 只看首屏：`adapter-tiktok/src/index.mjs:717-741`。
4. 小红书返回结构不对：`adapter-xiaohongshu/src/index.mjs:699-715`；core 拒收：`publish-flow.mjs:89`；错误归为可重试的 `unknown`：`errors.mjs:76-77,107`。
5. 失败后不再排下一次：`adapters.mjs:503-525`、`runner.mjs:15-16,159-170`。`collect.now` 被去重吞掉：`core/src/index.mjs:427-438`。
6. 暂停只挡发布：`runner.mjs:76`；`is_manual` 和手动模式共用：`store.mjs:279-283`；自动恢复依赖适配器：`adapters.mjs:220-229`；登录检查不受暂停约束：`scheduler.mjs:13,166-188`。
7. YouTube 采集不查配额暂停：`adapter-youtube/src/index.mjs:523-561`。
8. 浏览器抢焦点：`driver-browser/src/index.mjs:1202`；登录窗口保护：`:689-700`。
9. 读快照的地方：`store.mjs:1486-1518,1642-1650`、`overview.mjs:122`、`notify.mjs:725,728,755,759`、`baseline.mjs:50-61`。

## 附录 B：改动记录

12-05 补（#853 实现时协调器裁定）：§3.1 只存新键名、旧输出读时投影；§3.4、§4.1 同一轮共用 `capturedAt`，最后一页带 `complete`、`oldestSeenAt`、`stopReason`，列表项带 `pinned`；ACC-data-01 范围写全。

12-05 补（#852 实现时协调器裁定）：§2.1 旧抖音暂停迁移时，来源不明的 `is_manual` 保留手动；§2.2 适配器先扣账本再翻页；§4.3 B 站 -412、-352、HTTP 412、429 都算风控。

第 3 版（所有者「数据存 Hifabu 后台」、assurelane-videos 的需求，以及第二轮架构复审）：

- 复审补上：账号服务 `machine` 权限和角色；stats 专用请求体读取、gzip、字段白名单，用 `notModified` 代替 304；`pushed_hash` 只算内容，百分位改成读的时候算，三种子记录分开传；规模按 1 万用户重新估算；独立的 `stats.db`、限流、每日清理、删号顺序；上传失败按类型处理；分配改放在 `stats.push` 里，并排除已退出的设备；详情和评论只搭已有会话、子额度计入上限、检查点优先、回填只补头部；评论去掉 @ 提及；YouTube 全应用配额；制作机数据目录、白名单和包体；`feedback` 单独做成一个技能。

- 同步改为发布机上传到账号服务、制作机按需取（`stats.push`、`stats.query`），不再走直连，也不再依赖直连交付；§2.3 的分配因此也有了现成的后台。
- 上传字段按使用方收窄：去掉投币、观看分钟数；加上涨粉、2 秒退出率、5 秒完播率。
- 新增详情（逐秒留存、按流量来源拆开）和评论，单独限量，第 1.5 批（§4.6、ACC-data-10）。
- 制作机短表按期聚合，支持按平台、语言、横竖屏展开，按涨粉等排序。
- 登录过期提醒明确覆盖采集（§7）。
- 竞品记入 §10，这次不做。

第 2 版相对第 1 版：

- 新增风控底座（§2）：core 统一暂停，覆盖所有任务；每日账本；一台发布机负责一个平台账号。
- 每天整轮改为「每天轻翻 + 每周深翻」，去掉跨天续翻；浏览器类去掉 +1h 点；小红书单独收紧；风控后停 3 天。
- 加密点合并只往后推，保住 24 小时点。
- gone 只在完整翻过的区间内判定，并跳过置顶。
- 同步改为全量加 ETag，去掉 seq 游标。
- `delivery` 字段的来源改对，由制作机本地对回项目。
- 补上 `stats.posts`、`collect.status`；制作机命令改名为 `stats.feedback`，避开和 `stats works|series` 的冲突。
- 迁移加版本标记和失败退回；01 同时改读和写；全部读点列清。
- 浏览器不抢焦点，不关用户的登录窗口。
- 手动重抓只翻第 1 页、计入账本。
- YouTube 不取 Analytics，日常按 id 批量取。
- 小红书的 P0 修复改为先停掉采集。
- 权威文档（BLUEPRINT、ARCHITECTURE、契约、DIRECT-DELIVERY 的路由清单）列入文档单。
