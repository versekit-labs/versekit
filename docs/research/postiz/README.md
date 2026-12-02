# 竞品研究：Postiz（2026-12-02）

所有者 12-02 指定的参考对象。以后的竞品研究都放在 `docs/research/<产品名>/`，一份 README 加截图，写明读了什么、没读到什么。

## 读了什么

- 官网首页 https://postiz.com/
- 文档 https://docs.postiz.com/ ：introduction、quickstart、where-things-live、concepts、composer/global-vs-per-channel、composer/links-and-validation、calendar/overview、calendar/moving-posts、channels/manage、approvals。文档索引在 https://docs.postiz.com/llms.txt 。
- 两张官方截图（本目录）：`calendar-week.png`（文档里的周视图）、`homepage-scheduling.png`（首页功能图）。
- 官方介绍视频 https://youtu.be/BdsCVvEYgHU ：**没看到内容**。只拿到标题「Grow your social media presence fast!」和频道 Postiz（@getpostiz）；页面抓取失败，本机没有取字幕的工具。首页给它的说明是「Watch how Postiz plans, schedules, and publishes your posts」。

## 它是什么

开源的社交媒体排期工具（AGPL-3.0，可自托管），支持 30 多个平台。首页标题「Run your social media on autopilot with AI agents」，副标题「AI agents plan, generate and schedule posts to 30+ networks, and you review everything in one visual calendar」。云版 $29 到 $99 每月，按频道数分档，没有永久免费档。

## 结构

- 左侧一条图标栏：Calendar、Agent、Analytics、Media、Plugs、Integrations、Settings。
- **日历就是首页。**频道列表、日历、写帖子都在这一屏：左边一列是频道，右边是日历。
- 顶栏只有：主题切换、语言、通知（发布失败在这里）。
- 加频道、频道菜单、写帖子、标签、统计都是弹层，不是单独的页面。

## 日历

- 四个视图：日、周、月、列表。选的视图会记住，也在网址里。
- **周视图：七列，24 行，每行一个钟点。**表头两行：星期、日期；今天的日期是强调色并带一个点。有「Today」按钮回到今天。过去的格子画斜纹、不能点。
- 日视图的行不是每个钟点，而是这个频道设好的发布时间点，「读起来像计划，不是一墙空格子」。
- 月视图是 6×7 的格子；一格超过三条时显示「+ Show more (N)」。
- 列表视图按日期分组，上面是状态筛选：All、Scheduled、Draft、Published。
- **一张卡**：顶上一条色带（来自帖子的标签），下面是频道头像（右下角叠平台标志）和一行正文开头。
- 状态靠很少的记号：草稿前面写「Draft:」；失败是红圈，原因在悬停提示里；已发布的卡点了能打开线上那一条。
- **一条内容发几个频道 = 每个频道一张卡**，它们之间有关联：点任何一张，打开的是带全部频道的编辑器。拖一张卡只改那个频道的时间。
- 点空格子就在那个时间新建。拖已发布的卡会问：只是整理日历，还是再发一次（「This post was already published. Republishing will publish it again」）。

## 频道（账号）

- 左列每个频道一行：头像、右下角的平台标志、名字、行尾「⋯」。
- 可以按客户分组（Customers），日历可以按客户筛选。
- 授权过期：频道上出现红色记号，点记号或菜单里的「Reconnect channel」重新授权。这个菜单项只在需要时出现。已经失败的帖子不会自动重发。
- 「⋯」里收着其余所有操作：新建帖子、重连、改设置、改发布时间点、移到分组、停用、删除。停用和删除分开；还有帖子的频道不让删。

## 写帖子

- 默认是 Global：一份正文发给选中的所有频道。每个频道有自己的标签页，点「Edit content」后这个频道脱离通用版，之后改通用版不再影响它；改回通用要确认，自己那一版会丢。
- 右边一列是各平台的预览，旁边是这个平台自己的设置（YouTube 的标题和公开范围等）。
- 底部三个按钮：Save as Draft、Add to calendar、Post Now。
- **校验是硬挡**：任何一个频道不过（空、超长、缺必填设置、媒体不对），整条都不保存，并跳到出错的那个频道。
- 给客户审稿：每条帖子有一个公开的预览链接，对方不用账号就能看和留言。**没有「批准后才能发」的状态**，文档原话是「Approval is a conversation, not a state」。

## 对 Hifabu 有用的

1. **周视图就是时间表**：七列、钟点行、今天有记号、能一键回到今天、过去的时间变暗。我们 12-02 的预览已按这个结构改；「回到今天」和「过去的时间变暗」值得加。
2. **卡片上的信息很少**：一条色带、一个带平台标志的头像、一行字。状态只在异常时才出现记号。这正是所有者说的「关键信息有没有展示出来」。
3. **平台一律用标志，叠在头像角上**，从不用文字代表平台。
4. **账号的次要操作全部收进「⋯」**，「重新连接」只在需要时出现。和我们系统 · 账号页的方向一致。
5. **频道就在日历旁边**。我们的账号在系统页里，日历上看不到账号有没有问题；可以考虑在作品页和日历上，让有问题的平台标志带红点并能直接点去重新登录。
6. 日视图按「设好的发布时间点」排行，不按 24 小时排。我们的发布方案里也有固定时间，将来做日视图可以借用。

## 不学的

- **配色**：近黑底加紫色强调。PRODUCT.md 明确不抄；我们是浅色的安静工作台。
- **一条内容每个频道一张卡**：它的对象是「帖子」。我们的对象是「一个视频发了哪些平台」，同一个钟点的几个平台合成一张卡，卡上排一排平台标志。
- **校验硬挡**：一个频道不过，整条都存不了。所有者 12-02 定的是相反的原则：只挡那一条，其余照常（ACC-partial-01）。
- **没有发布前确认**：它排上就发。我们发布前必须人确认，这条不变。
- AI 代理、自动点赞评论、Canva 式编辑器：和我们现在的定位无关。
