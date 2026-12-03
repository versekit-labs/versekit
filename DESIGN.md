---
name: versekit
description: 安静的工作台：把 Claude 做完的内容确认、发出去、看懂数据；黄色只叫你处理，红色只报出了问题，绿色只说比平时好。
colors:
  ground: "#fafaf8"
  paper: "#fffffe"
  sidebar: "#f1f1ee"
  hover: "#f3f3f0"
  nav-hover: "#e8e8e4"
  nav-current: "#e3e3df"
  line: "#e5e6e3"
  line-soft: "#eeefec"
  control-line: "#d3d5d1"
  ink: "#1a1c1f"
  ink-hover: "#0b0c0e"
  ink-secondary: "#5f656c"
  ink-faint: "#8d9399"
  on-ink: "#fffffe"
  track: "#e7e8e5"
  track-fill: "#a9aeb3"
  attention: "#ffd84a"
  attention-bg: "#fff8dc"
  attention-line: "#e6c84f"
  attention-edge: "#b99700"
  attention-ink: "#6b5d1c"
  problem: "#c4321c"
  problem-bg: "#fdf3f0"
  problem-line: "#edc3b9"
  better: "#0f7a4a"
  better-bg: "#edf7f1"
  better-line: "#bfdccb"
  video-ground: "#111214"
  chat-ground: "#eff0f2"
  chat-line: "#dcdee2"
  chat-head-neutral: "#e4e6ea"
  placeholder-ground: "#dcdcd8"
  placeholder-glyph: "#9a9a95"
  pf-xhs: "#ff2442"
  pf-douyin: "#010101"
  pf-shipinhao: "#fa9d3b"
  pf-bilibili: "#00a1d6"
  pf-tiktok: "#010101"
  pf-youtube: "#ff0000"
  pf-web: "#55606b"
  pf-mp: "#07c160"
typography:
  display:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "24px"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  panel-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "18px"
    fontWeight: 700
    letterSpacing: "-0.01em"
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "17px"
    fontWeight: 700
    lineHeight: 1.35
    letterSpacing: "-0.01em"
  brand:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "15px"
    fontWeight: 700
    letterSpacing: "-0.01em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  body-strong:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.5
  section:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.5
  body-small:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  meta:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
  table-head:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.5
  badge:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif"
    fontSize: "11px"
    fontWeight: 700
  code:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  xs: "3px"
  sm: "4px"
  pf: "5px"
  md: "6px"
  control: "7px"
  seg: "8px"
  step: "9px"
  panel-inner: "10px"
  table: "12px"
  panel: "14px"
  full: "50%"
spacing:
  x1: "4px"
  x2: "8px"
  x3: "12px"
  x4: "16px"
  x5: "20px"
  x6: "28px"
  x7: "40px"
  gap-tight: "6px"
  gap-row: "10px"
  gap-card: "14px"
  pad-panel: "22px"
  gap-col: "28px"
components:
  nav:
    backgroundColor: "{colors.sidebar}"
    textColor: "{colors.ink-secondary}"
    width: "208px"
    padding: "18px 10px"
  nav-item:
    backgroundColor: "{colors.sidebar}"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.control}"
    height: "34px"
    padding: "0 10px"
  nav-item-hover:
    backgroundColor: "{colors.nav-hover}"
    textColor: "{colors.ink}"
  nav-item-current:
    backgroundColor: "{colors.nav-current}"
    textColor: "{colors.ink}"
  nav-count:
    backgroundColor: "{colors.attention}"
    textColor: "{colors.ink}"
    rounded: "9px"
    height: "18px"
    typography: "{typography.badge}"
  panel:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
    padding: "22px"
  table-wrap:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.table}"
  table-head-cell:
    textColor: "{colors.ink-secondary}"
    typography: "{typography.table-head}"
    padding: "10px 14px"
  table-cell:
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    padding: "10px 14px"
  button:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    height: "34px"
    padding: "0 12px"
    typography: "{typography.body-small}"
  button-hover:
    backgroundColor: "{colors.hover}"
    textColor: "{colors.ink}"
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.on-ink}"
    rounded: "{rounded.control}"
    height: "34px"
    padding: "0 12px"
  button-primary-hover:
    backgroundColor: "{colors.ink-hover}"
    textColor: "{colors.on-ink}"
  button-primary-large:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.on-ink}"
    rounded: "{rounded.control}"
    height: "42px"
    padding: "0 18px"
    typography: "{typography.body-strong}"
  link:
    textColor: "{colors.ink-secondary}"
    typography: "{typography.body-small}"
    height: "32px"
  segmented:
    backgroundColor: "{colors.paper}"
    rounded: "{rounded.seg}"
    padding: "2px"
  segmented-item:
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.md}"
    height: "32px"
    padding: "0 12px"
  segmented-item-pressed:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.on-ink}"
  field:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    height: "34px"
    padding: "0 9px"
  state-wait:
    textColor: "{colors.ink}"
    typography: "{typography.body-small}"
  state-done:
    textColor: "{colors.better}"
    typography: "{typography.body-small}"
  state-bad:
    textColor: "{colors.problem}"
    typography: "{typography.body-small}"
  platform-badge:
    textColor: "{colors.on-ink}"
    rounded: "{rounded.pf}"
    size: "20px"
    typography: "{typography.badge}"
  confirm-video:
    backgroundColor: "{colors.video-ground}"
    rounded: "{rounded.panel-inner}"
    height: "300px"
  platform-rows:
    backgroundColor: "{colors.paper}"
    rounded: "{rounded.panel-inner}"
  platform-row:
    textColor: "{colors.ink}"
    height: "44px"
    padding: "5px 12px"
  platform-row-problem:
    backgroundColor: "{colors.problem-bg}"
    textColor: "{colors.ink}"
  solo-block:
    backgroundColor: "{colors.attention-bg}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel-inner}"
    padding: "12px"
  confirm-footer:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink-secondary}"
    padding: "12px 0"
  done-note:
    backgroundColor: "{colors.better-bg}"
    textColor: "{colors.better}"
    rounded: "{rounded.panel-inner}"
    padding: "12px 14px"
  cut-step:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.step}"
    padding: "8px"
  cut-step-current:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
  cut-thumb:
    backgroundColor: "{colors.nav-current}"
    rounded: "{rounded.md}"
    size: "44px"
  typical-bar:
    backgroundColor: "{colors.track}"
    rounded: "{rounded.xs}"
    height: "6px"
    width: "120px"
  typical-bar-fill:
    backgroundColor: "{colors.track-fill}"
    rounded: "{rounded.xs}"
  typical-bar-marker:
    backgroundColor: "{colors.ink}"
    width: "2px"
  strip-dot:
    backgroundColor: "{colors.ink-faint}"
    rounded: "{rounded.full}"
    size: "11px"
  note:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel-inner}"
    padding: "12px 14px"
  note-problem:
    backgroundColor: "{colors.problem-bg}"
    textColor: "{colors.ink}"
  other-item:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.table}"
    padding: "12px 14px"
  toast:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.on-ink}"
    rounded: "{rounded.step}"
    padding: "10px 16px"
  mono-value:
    textColor: "{colors.ink-secondary}"
    typography: "{typography.code}"
  machine-line:
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "40px"
    typography: "{typography.meta}"
  editor-common:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel-inner}"
    padding: "14px"
  editor-row:
    textColor: "{colors.ink}"
    height: "44px"
    padding: "5px 12px"
  qr-box:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.seg}"
    size: "132px"
  say-box:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "6px 6px 6px 12px"
  lone-page:
    backgroundColor: "{colors.ground}"
    width: "440px"
    padding: "72px 16px 80px"
  chat-pane:
    backgroundColor: "{colors.chat-ground}"
    rounded: "{rounded.panel}"
    padding: "14px 12px 18px"
  chat-card:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel-inner}"
  chat-head-wait:
    backgroundColor: "{colors.attention}"
    textColor: "{colors.ink}"
  chat-head-problem:
    backgroundColor: "{colors.problem}"
    textColor: "{colors.on-ink}"
  chat-head-neutral:
    backgroundColor: "{colors.chat-head-neutral}"
    textColor: "{colors.ink}"
  chat-head-good:
    backgroundColor: "{colors.better}"
    textColor: "{colors.on-ink}"
  video-card:
    backgroundColor: "{colors.video-ground}"
    textColor: "{colors.on-ink}"
    rounded: "{rounded.panel-inner}"
    width: "210px"
  video-placeholder:
    backgroundColor: "{colors.placeholder-ground}"
    textColor: "{colors.placeholder-glyph}"
---

# Design System: versekit

## Overview

**Creative North Star: 「安静的工作台」 The Quiet Workbench**

versekit 是作者一个人每天打开的工具：Claude 做完内容，入库，这里确认、发出去、看懂数据。界面的全部工作是把「现在轮到你做什么」放在第一眼，其余一律退后。没有品牌色，没有插画，没有隐喻造型；亮色只出现在需要人看一眼的地方，所以它们才有意义。

参考的是三个同类工具的克制，而不是它们的外观：**Things 3** 的「今天」只放一件要紧事，做完才露出下一件；**Linear** 的密度与表格节奏，状态是一个小点加一个词，而不是彩色徽章墙；**YouTube Studio** 的作品为中心、数字总是对照这个频道自己的常态。三者共同点是：它们都相信用户是来办事的，不是来看界面的。

已确认的视觉拒绝：旧版「出港牌」深蓝导航与航班隐喻（业主已否决）、监控大屏、卡片墙、渐变与玻璃、装饰性比喻。

**Key Characteristics:**
- 暖灰白底（#fafaf8）+ 近白纸面（#fffffe）+ 墨色（#1a1c1f）；零阴影，层次只靠 1px 线与底色差。
- 一页一个任务；「今天」页一个要处理的作品一块，整页只有最早要发的那一块用墨色主按钮；看内容、改标题与时间回到作品页。
- 三种信号色各管一件事：黄 = 等你处理，红 = 出了问题，绿 = 比平时好 / 正常；正常态平时不标颜色和状态标签。
- 主按钮只有一种颜色：墨色。
- 数字永远与同一账号的平时对照，从不跨平台求和。
- 只为桌面设计；窄屏只保证不坏（1360 与 390 宽度均无横向溢出，触控目标宽、高均不小于 32px）。

## Cross-Page Rules（跨页面规则，2026-12-02 定稿）

以下七条规则适用于全部产品页面（今天、作品列表与周月视图、作品页、数据、系统各分段与侧栏）：

1. **只显示当前账号组。** 别的组只出现在左上角的切换菜单里。页面上不出现「账号组「X」里还有 N 件事」。
2. **平台用标志。** 统一的方形小标志，后面跟平台名；空间不够时只留标志，悬停和读屏有平台名。不再用单个汉字或字母代表平台。
3. **正常的不标。** 登录正常、已发布、已是最新，不带颜色、不带状态标签。黄色只给等人处理的，红色只给出了问题的。
4. **同样的内容只写一次。** 标题在页面顶上写一次；某个平台用的标题不一样，才在那一行注明。
5. **成片版本属于设置。** 横屏、竖屏、中文、英文哪一版发哪个平台，在「发布方案」里定。作品相关的页面不按版本组织，也不在每一行重复这些词。例外只有两处：作品页的「成片和封面」区里每支成片有自己的名字；同一个平台要发两条时，用小字注明是哪一版。
6. **内部信息收起来。** 位置库、线路类型、拉取间隔、提交号、组件清单，平时不显示。它们出了问题时，以一条带按钮的提示出现在页面上方。
7. **一台设备、一个对象不用表格。**

## Colors

墨色为主，三种信号色各有专责，其余都是中性灰。信号色一旦被用作装饰，整套系统就失效。

### Primary
- **墨 Ink** (#1a1c1f)：正文、主按钮底、选中的分段控件、toast 底、当前步骤描边、平时刻度线。它是唯一的主按钮颜色。
- **墨 hover Ink Hover** (#0b0c0e)：主按钮 hover。
- **纸上白 On Ink** (#fffffe)：墨色、平台色、红 / 绿卡片头上的文字；也是纸面本身（`paper`）。

### Signal
- **等你处理黄 Attention** (#ffd84a)：只表示「等你处理」。导航里的待办数、`.st.wait` 的点、飞书待确认卡片头、`::selection`。配套：淡黄底 (#fff8dc)、黄线 (#e6c84f)、黄点描边 (#b99700)、黄底上的次要字 (#6b5d1c)。
- **出了问题红 Problem** (#c4321c)：只表示「出了问题」。`.st.bad`、失败行底 (#fdf3f0)、线 (#edc3b9)、`.x.dn`（比平时差）、健康点异常。
- **比平时好绿 Better** (#0f7a4a)：只表示「比平时好」或「正常」。`.st.done`、`.x.up`、健康点、完成提示。配套：底 (#edf7f1)、线 (#bfdccb)。

### Neutral
- **底 Ground** (#fafaf8)：页面底色。
- **纸 Paper** (#fffffe)：面板、表格、控件底。
- **侧栏 Sidebar** (#f1f1ee)：导航底。
- **hover 灰** (#f3f3f0)：按钮、步骤行 hover。导航项 hover 为 (#e8e8e4)，当前项与封面占位底为 (#e3e3df)。
- **线 Line** (#e5e6e3)：面板、表格外框、导航分隔。**软线** (#eeefec)：行与行之间。**控件线** (#d3d5d1)：按钮、输入框、分段控件边框。
- **次要字 Ink Secondary** (#5f656c)：说明、表头、导航默认字。**弱字 Ink Faint** (#8d9399)：未选中的圆点描边、关闭态、示意图的点。
- **常态刻度** 轨道 (#e7e8e5)、填充 (#a9aeb3)：`.typ` 对比条的灰。

### Platform badges
`.pf` 是方形小标志（20px），里面是**通用的平台标志图形**（2026-12-02 所有者定，来自 Simple Icons，CC0-1.0，以后也不换；视频号因 Simple Icons 缺图标固定用 Remix Icon 4.6.0 Apache-2.0；官网用通用地球图形），不再用单个汉字或字母代表平台。小红书是红底 (#ff2442) 白标，抖音是黑底 (#010101) 白色音符，TikTok 是白底黑色音符，YouTube 白底红标 (#ff0000)，B站白底蓝标 (#00a1d6)，视频号白底橙标 (#fa9d3b)，公众号白底绿标 (#07c160)；白底的带 1px 控件线。标志后面跟平台名；空间不够时只留标志，悬停和读屏保留平台名。抖音和 TikTok 共用同一个音符图形，靠底色与旁边的平台名区分。颜色只用各平台的品牌色，仅用于这个徽章，不得借用于其他元素，也不表示状态。「还没发」是描边加灰色标志，「出了问题」是红底白色标志。

### Surfaces for media
- **视频底 Video Ground** (#111214)：视频播放框与飞书视频缩略图的黑底。
- **占位 Placeholder** (#dcdcd8 底、#9a9a95 播放三角)：`app.js` 内联 SVG 的空封面。
- **飞书会话** 底 (#eff0f2)、卡片线 (#dcdee2)、中性卡片头 (#e4e6ea)。

### Named Rules
**The One Meaning Rule.** 黄只说「等你处理」，红只说「出了问题」，绿只说「比平时好 / 正常」。一个颜色不得承担第二种意思；需要强调但不属于这三类时用墨色加粗。

**The Ink Button Rule.** 主按钮只有墨色这一种。一屏至多一个主按钮；它的文字说明点下去会发生什么。

**The Quiet Normal Rule.** 登录正常、已发布、已是最新、已核对都不带颜色、不带状态标签，退为默认字色。只有等人处理（黄）与出了问题（红）才配得上颜色。

## Typography

**Font:** 系统无衬线栈 -apple-system、BlinkMacSystemFont、"PingFang SC"、"Noto Sans SC"，不加载网络字体。数字一律 `tabular-nums`。**Mono:** ui-monospace，只用于 IP 地址和设备核对码（`.mono`）。界面上不出现命令行，所以没有行内命令样式。

**Character:** 中文为主、数字对齐、层级靠字重与灰度而不是字号跳跃。

### Hierarchy
- **Display** (700, 24px, 1.3, -0.02em)：页面 `h1`、飞书卡片里的大数字 `.x.big`。
- **Panel title** (700, 18px, -0.01em)：「今天」展开区的作品名。
- **Title** (700, 17px, 1.35)：`h3`，空状态与面板标题。
- **Brand** (700, 15px)：导航里的 versekit 字标。
- **Body** (400 / 600, 14px, 1.5)：正文、表格、输入框、飞书卡片正文。
- **Section / Body small** (600 / 400, 13px)：`h2` 分区标题（次要字色）、按钮、状态词、次要说明。
- **Meta** (400 / 600, 12px)：表头、图例、提示、示意标注。
- **Badge** (700, 11px)：平台徽章字、导航计数用 12px/700。
- 字重只用 400、600、700。

### Named Rules
**The Number Is Bold Rule.** 比较结果（如 `.x` 的「×1.8」）用 700 且带色，其余数字与正文同重。

## Layout

桌面优先：`.app` 为两栏网格，左侧 208px 粘性导航，右侧 `main`（内边距 28px 40px，最大宽 1240px；飞书页 1320px 居中）。页面内部用 14px 的间距排列面板，双栏页（今天、作品详情）用「主区 + 300px 侧栏」，间隙 28px，面板内边距 22px。表格行高由 10px 纵向内边距撑起，行内最小触控目标宽、高均不小于 32px。

**窄屏不专门设计，只保证不坏。** 860px 以下导航变成顶部横排、`main` 内边距收为 20px 16px、平台行折为三列；1040px 以下双栏页堆叠为单栏。不做手机版的二次构图，不隐藏数据换取简短。`npm run design:check` 在窄屏检查横向溢出与触控目标。

## Elevation & Depth

扁平。没有 `box-shadow`。层次由底色（ground → paper）、1px 线、与墨色选中态承担。唯一浮起的元素是 toast（固定于底部，墨底白字，`opacity` 0.2s `cubic-bezier(.16,1,.3,1)` 渐显）。确认面板的底栏用 `position: sticky` 贴在面板底，靠上边线分隔而非阴影。焦点环：2px 墨色实线，偏移 2px。

### Named Rules
**The Flat Rule.** 不加阴影、不加渐变、不加毛玻璃。需要分层时加一条线。

## Shapes

圆角随元素大小递进，没有胶囊：徽章与小方块 3–5px，按钮与输入框 7px，分段控件 8px（内项 6px），内嵌面板与提示 10px，表格 12px，大面板与飞书会话窗 14px，圆点 50%。边框一律 1px，虚线只用于二维码占位。所有圆角已在 frontmatter 的 `rounded` 中列出，新增圆角先加到那里。

## Components

### Shell nav
208px 粘性侧栏，从上到下依次为：品牌字标（Hifabu）、账号组切换（当前组名和「N 个账号」）、4 个主导航项（今天、作品、数据、系统）。项高 34px，圆角 7px；默认次要字，hover (#e8e8e4)，当前页 (#e3e3df) 加 600 字重。「今天」旁的黄色计数是导航区唯一的彩色。

**底部位置与异常入口**：底部常驻一行灰色小字显示出口所在的国家城市和 IP（现有行为，保留，窄屏同样保留）。它上面平时不显示任何正常状态，只在出现问题时多出一行，点了直达系统页对应位置：「N 个账号要重新登录」「位置变了，暂停发布」「有新版本」（「发布机不在线」照旧）。

**用户菜单 `.me`**：侧栏最底部，名字 + 邮箱，点开向上展开：我的资料和密码、导出我的数据、退出登录。

### Panel / Table
`.panel` 纸底 + 1px 线 + 14px 圆角；表格包在 `.tblwrap`（12px）内，表头 12px/600 次要字，行间软线，数字列右对齐。作品行点进详情，整行 `.wcell` 是链接。

### Segmented control `.seg`
筛选与版本切换。纸底、控件线、8px 圆角；选中项墨底白字 600。用 `aria-pressed` 表达状态。

### Buttons and links
`.btn` 34px 高、7px 圆角、控件线边框、hover 变 (#f3f3f0)。`.btn.pri` 墨底白字；`.btn.lg` 42px 用于「确认」这一个动作。`.link` 为无框下划线次要字（最小触控区域 32×32px），用于「先不发」「晚点」「取消」「恢复」类次要选择。禁用态 45% 不透明度。

### 今天页与作品页（2026-12-02 重排）
- **今天页**：一个要处理的作品一块（缩略图、标题、等确认的平台标志和时间，右边「确认，按时间发」与「现在就发」）。整页只有最早要发的那一块用墨色主按钮；出问题和要核对的平台在块下各占一行并带对应普通按钮，其余收进「⋯」。下方「看内容、改标题或时间」进作品页，不在今天页内嵌成片播放器和改内容面板。「接下来要发」只列已确认未发的，「最近发的」只列 2 倍以上或一半以下的（最多 3 行），无内容时整段不出现；都处理完时显示空状态引导。
- **作品页（方案 C：只按平台）**：顶部缩略图、标题（全页只写一次）、一句状态小结；标题下默认展开「成片和封面」区，列出这一期全部成片（含还没生成平台稿的），点一支展开播放器与各平台封面；确认条紧跟在下方、不吸底，1360 和 390 宽度下首屏都能看到主按钮。下面一行一个平台，按「要核对 → 等确认 → 已发布」排：平台标志、该平台用的封面小图、平台名、账号名、状态与操作；行上不写「横屏 / 竖屏」，除非同一平台有两条。次要操作收进「⋯」；「看经过」折叠在页面底部。
- **登录过期时允许确认**：平台账号登录过期（`expired`）不再挡确认，确认后进入已确认（`queued`），行上写「已确认，等你重新登录<平台>后发」并带「重新登录」入口；被平台封禁（`banned`）的照旧挡确认。
- **独立确认块 `.solo`**：淡黄底黄线，专给必须单独确认或设置的平台（如 TikTok 官方接口设置块，审核要求的内容一项不能少）。

### Typical bar `.typ`
120px × 6px 的对比条：轨道灰，填充为本条的值，2px 墨色竖线标记「这个账号的平时」（40% 处）。高于平时填充为绿，低于为红，接近为灰；旁边总有 `.x` 倍数。

### Strip plot（数据页）
顶部先给结论：「最好的一条」「最差的一条」两张卡，点了进对应作品。下方各平台一行：平台标志、平台名、横向一维点图（墨色竖线为平时，11px 圆点为单条作品，绿/红/灰按相对平时好/差/持平）、右边条数；历史不够的平台写「还不够比，要发满 5 条」，不画点。「平时」的口径说明只在段标题旁「和平时比」提示里出现一次。「每一条」默认只列能和平时比的，不够比的折成一行可展开；发布满 24 小时但没采到数据的单独列出并可展开。

### State vocabulary `.st`
8px 圆点 + 13px 词。正常态（登录正常、已发布、已是最新）平时不带颜色和状态标签；需要标记时点与词合起来才是状态，颜色只是附加：
- **wait 等你确认 / 要你核对**：黄点（描边 #b99700），墨字。
- **sched 已确认，等时间**：空心墨圈，墨字。
- **pub 已发布**：默认灰字，不标彩色徽章。
- **done 比平时好 / 确认完成**：绿点绿字。
- **bad 出了问题 / 要重新登录**：红点红字 600。
- 未命名的空心灰圈是「未编排 / 先不发」。

### Note `.note`
10px 圆角的说明块，纸底；`.note.bad` 为淡红底红线，写清「怎么了、影响什么、你现在能做什么」，下方动作按钮。失败现场的截图框 `.shot` 同用红线。

### Toast
墨底白字，9px 圆角，居中固定于底部 28px，点击动作后的一句确认，如「已确认 6 条，按时间发」。

### Feishu card mock
三列手机会话示意（#eff0f2 底，14px 圆角）：头像是墨色圆里一个黄点；卡片 10px 圆角，线 (#dcdee2)。卡片头颜色与主系统同义：黄 = 待确认，红 = 出了问题，灰 (#e4e6ea) = 通知，绿 = 已完成。卡片带 210px 视频缩略图（#111214 底，白色播放三角）、`.ln` 行列表、整行平分的按钮、76px 虚线二维码占位。卡片上能点的动作与 Web 完全一致，复杂编辑留给 Web。

## Do's and Don'ts

### Do:
- **Do** 只显示当前账号组的内容；切换、新建、改名账号组都在侧栏左上角的切换菜单里完成。
- **Do** 用统一的方形平台标志表示平台，后面跟平台名（空间不够时只留标志，悬停与读屏保留平台名）。
- **Do** 让按钮说清点下去会发生什么：「确认，按时间发」「现在就发」，而不是「确认」「提交」。
- **Do** 每个数字都带同一账号的平时：用 `.x` 倍数与 `.typ` 对比条，口径说明只在「和平时比」提示里写一次。
- **Do** 把所有新颜色、字号、圆角先加进本文件 frontmatter，再写进样式。
- **Do** 一页只有一个主任务和至多一个墨色主按钮。「今天」只有最早要发的那一块用墨色主按钮，其余动作都是普通按钮或收进「⋯」。
- **Do** 报错写在出错的那个字段下面（`.err`，红字 13px），说清是哪里、限多少、现在多少，并给一个能直接点的解决办法；不用 toast 报错。
- **Do** 需要人多做一步时在那一行下面展开（行内展开），带「取消」；不弹窗。
- **Do** 1360 与 390 宽度下均无横向溢出，所有触控目标宽、高均不小于 32px。

### Don't:
- **Don't** 在页面主区展示别的账号组的账号、作品或待办提醒（不出现「账号组「X」里还有 N 件事」）。
- **Don't** 用单个汉字或字母代表平台，也不用 emoji；平台品牌色仅用于平台标志，不得借作状态或装饰。
- **Don't** 给正常状态（登录正常、已发布、已是最新）加颜色或状态标签；只有等人处理（黄）和出了问题（红）才标色。
- **Don't** 在同一页重复写相同的标题，或在「发布方案」以外的页面按成片版本（横屏、竖屏、中文、英文）组织与重复标注（例外仅作品页「成片和封面」区和同平台发两条时的小字注明）。
- **Don't** 在平时展示内部信息（位置库、线路类型、拉取间隔、提交号、组件清单）；只有出问题时以页面上方一条带按钮的提示出现。
- **Don't** 为一台设备或一个对象画表格；不做卡片墙，面板不套面板。
- **Don't** 用装饰性隐喻（航班、仪表、船舶、游戏化）；不加阴影、渐变、毛玻璃。
- **Don't** 跨平台求和或排名。播放、点赞在不同平台含义不同，只与自己的平时比。
- **Don't** 加 eyebrow 小标签、大写字距小标题；分区标题就是 13px/600 的 `h2`。
- **Don't** 在界面上写命令行、配置文件名、内部标识（ISO 时间串、错误码、路径）。用户的所有操作在界面上完成。
- **Don't** 让保存顺带提交用户没动过的字段（改文案不提交时间）。
- **Don't** 为手机重新构图；手机上拍板走飞书卡片。

### 账号组切换（`.grp`）

侧栏顶部、品牌名下面的切换菜单：收起时显示当前账号组的名字和「N 个账号」；展开是组列表（当前组标「当前」，别的组有待办时带黄色数字）、改名与「新建账号组」入口（点入口直接可输入名字）。只用已有的颜色和圆角（8px 外框、10px 菜单、6px 菜单项），没有阴影。别的组只出现在这里，不进各页主区；飞书卡片标题前用一个描边小标签写组名。

### 改内容（`.edc`、`.erow`、`.eh`、`.eb`）

作品页里改文案与时间的状态，不另开页、不弹窗。标题换成「改内容」，右侧是语言版本的分段控件（只有一个语言时不出现）。

- **通用文案 `.edc`**：场地色底、1px 线、10px 圆角；标题、正文、话题三个字段，标签 12px 次要字。标题右边一句灰字说明谁跟通用、谁有单独写的。超过某个平台限制时，在字段下面出 `.err`，带「给<平台>单独写一个」。
- **各平台 `.erow`**：每个平台一行（`.eh`，44px）：平台标志、名称、摘要（「和通用一样」灰 /「标题、正文是单独写的」墨）、时间、展开箭头。展开区 `.eb` 里每个字段一行标签：左边字段名，右边「跟通用」（灰）或「单独写的」（墨 600）+「改回跟通用」。跟通用的输入框文字是次要字色，一打字就变成单独写的。
- **时间**：每个平台展开后只有一个时间输入，标签「按时间发的话，什么时候发」，旁边灰字「明天 20:00」。编辑里只改时间，「现在发还是按时间发」在确认时直接点对应按钮选，列表下面一句灰字说明这一点。
- **底栏**：左边一句状态（「改了 N 处」/「还有 N 处要先处理」红字），右边文字链接「取消」和墨色「保存改动」。改过之后点取消，底栏就地换成「放弃这 N 处改动？」+「接着改」「放弃改动」。Esc 等于取消。

### 确认动作的发布方式

不用「预约发 | 现在发」切换开关，直接并排给两个按钮：按时间发与现在就发。建议时间过了还没确认的，系统顺延到最近可用时间，作品页行内灰字写「原定昨天 20:00，已顺延」。

### 行内展开 `.subin`

某一行需要多说一句或多做一步时，在它下面展开一条：hover 灰底、1px 线、10px 圆角。三种底色：默认（说明、确认、填写）、`.bad` 淡红（出了问题）、`.wait` 淡黄（等你决定，如出口位置变了）。里面的动作靠右，至多一个墨色按钮。

### 二维码框 `.qr` 与一句可以复制的话 `.say`

`.qr` 是 132px 方块、虚线框、8px 圆角，用来放发布机取回来的登录二维码；过期时虚线变红、字变红；手机已确认正在保存登录时改为提示语，不再显示二维码。`.say` 是一行可以复制的话（纸底、控件线、7px 圆角），右边一个「复制」按钮；用于「把这句话发给 Claude」。

### 单列页 `.lone`

登录、接受邀请、允许设备接入三页没有侧栏：440px（接受邀请 560px）居中，上边距 72px；字标、`h1`、一个面板、一个墨色主按钮。接受邀请页的步骤（`.stp`）竖排：做完的收成一行并写出结果，绿色实心圆里一个勾；当前步展开；没到的是灰字。

### 作品：列表、周、月（2026-12-02 重排）

作品页顶部右侧一个分段「列表 / 周 / 月」，三个视图回答同一件事：哪个视频，发哪些平台，还差什么。点任意一行或一张卡进作品页；不要图例。

- **列表**：一行一个作品：缩略图、标题、一排平台标志、一句还差什么（与作品页同一套说法）。都发完的作品不写这一句、不带颜色；不出现「有 0 条出了问题」。去掉「入库」「最好的一条」列（数据在数据页看）。
- **周**：时间表。横向周一到周日，纵向钟点（默认 8 点到 22 点，本周有更早或更晚的发布时自动扩展）。一格放该视频在这个钟点要发的平台：时间、一排平台标志、标题一行。已发布为白底，等确认或要核对为黄底带黄点。今天列有浅底色，一条横线标出现在，过去钟点变淡。翻页用 ‹ › 加「今天」。390 窄屏改为按天列出（只列有内容的日子），没有横向滚动。
- **月**：七列月历。有发布的日子放一张小卡：标题一行与当天发的平台标志，有等人处理的是黄底；今天日期反白。翻页用 ‹ › 加「今天」。390 窄屏小卡只留平台标志。
- **超上限提示**：某个平台当天超过发布方案里的上限时，在那一天的表头上用红字提示（如「抖音超了 1 条」），平时不显示额度计数。

### 系统各分段（账号、发布方案、这台发布机、通知）

- **账号**：只列当前账号组的账号，标题「<账号组名> 的平台账号」，右边「接入账号」，不显示账号组表格。一行一个账号：标志、平台名、账号名；登录正常的什么都不标；要重新登录的行上有红字「要重新登录」与主按钮「重新登录」；改名、换号、移除收在行尾「⋯」（移除在网页上可用并二次确认）。
- **发布方案**：一行一种成片（小缩略图、成片名、目标平台标志加名称、节奏、「改」），不用表格和表头；「平台规则」默认收起可展开；横屏、竖屏、中文、英文只在这里出现；「入库」统一写作「送到」。
- **这台发布机**：一台设备不用表格。平时三行（这台发布机与登录账号、版本与「检查更新」、自动更新开关）加默认收起的「详情」。内部信息（线路类型、位置库、拉取间隔、提交号、组件清单）平时和展开「详情」后都不显示；只在有新版本、更新排队、位置变了、更新没成功等情况时，在三行上方给出一条提示和一个主按钮。
- **通知**：接好了不标状态标签，一行飞书说明配「发一张测试卡片」与「⋯」（重新接、断开飞书，断开前二次确认）；下面三类通知各一个开关（与「自动更新」同款开关，不写「发 / 不发」）；没接好和发不出去时顶部一条提示加主按钮。底部保留「看飞书卡片长什么样」链接。
