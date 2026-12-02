# 平台标志图形（ACC-layout-01）

所有页面用通用的平台标志图形表示平台，不再用单个汉字或字母。徽章读 `packages/web/public/logos/<文件名>.svg`，通过 CSS `mask` 渲染品牌色 / 灰色 / 红底白色三态，因此每个文件都是单色路径 SVG（`viewBox="0 0 24 24"`）。

用通用的平台标志图形，来自 Simple Icons（CC0-1.0），以后也不换。抖音和 TikTok 共用同一个音符图形（Simple Icons `tiktok`），靠旁边的平台名区分。每个 SVG 文件头都标明来源、取得日期和许可。

**唯一例外：视频号。** Simple Icons 没有视频号图标，借公众号的 `wechat` 图形又会让两个平台长得一样，所以用 Remix Icon 的 `wechat-channels-fill`，版本固定在 **4.6.0**，许可 Apache-2.0，声明全文见本目录 [`LICENSE-remixicon-4.6.0-Apache-2.0.txt`](LICENSE-remixicon-4.6.0-Apache-2.0.txt)（取自 npm 包 `remixicon@4.6.0` 的 `License`），路径未改动。不要直接升级版本：Remix Icon 后续版本换成了自己的 License。

标志是各平台的商标，这里只用来指代对应平台。

| 文件 | 平台 | 来源 | 许可 | 状态 |
|---|---|---|---|---|
| `xiaohongshu.svg` | 小红书 | Simple Icons (`xiaohongshu`) | CC0-1.0 | 已就绪 |
| `douyin.svg` | 抖音 | Simple Icons (`tiktok`，与 TikTok 共用音符图形) | CC0-1.0 | 已就绪 |
| `shipinhao.svg` | 视频号 | Remix Icon 4.6.0 (`wechat-channels-fill`) | Apache-2.0 | 已就绪 |
| `bilibili.svg` | B站 | Simple Icons (`bilibili`) | CC0-1.0 | 已就绪 |
| `tiktok.svg` | TikTok（含 tiktok-api） | Simple Icons (`tiktok`) | CC0-1.0 | 已就绪 |
| `youtube.svg` | YouTube | Simple Icons (`youtube`) | CC0-1.0 | 已就绪 |
| `web.svg` | 官网 | 通用地球图形（自绘几何路径） | CC0-1.0 | 已就绪 |
| `gongzhonghao.svg` | 公众号 | Simple Icons (`wechat`) | CC0-1.0 | 已就绪 |

新增平台时把单色 SVG 放进本目录并把文件名（不带 `.svg`）加入 `index.json`，同时在 `panel.js` 的 `PF` 表与 `app.css` 的 `.pf.<类名>` 补齐对应映射和品牌色。
