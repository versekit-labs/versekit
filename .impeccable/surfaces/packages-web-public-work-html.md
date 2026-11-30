---
version: 1
slug: "packages-web-public-work-html"
primary_target: "packages/web/public/work.html"
related_targets: ["docs/design/work.html"]
---

# 作品与日志（实现版）

- **Scope**：`packages/web/public/work.html`，线上路径 `/works`。
- **Audience**：一个人管多个平台账号的创作者；在这里做判断，不在这里做配置。
- **Data**：只来自 `/api`（bootstrap / publishes / runs / schedule），不引用原型 `store.js`。
- **Constraints**：导航来自 `/shell.js` 单一来源；数字带口径；空态必须说明下一步；不伪造平台授权。
- **Finish**：`npm run ci` 全绿 + 对该路由的运行时冒烟。

## 封面（#608，设计见 docs/design/COVER-2026-11-30.md）

- **谁、解决什么**：确认之前，创作者要看清「这支会用哪张封面发」；没交封面时要写明会用什么。
- **成功长什么样**：播放器带 poster；播放器下「封面」一行（96px 原比例缩略图、看大图、按平台稿现算三组文案、首帧角标、比例提示、封面没设上红字）；平台稿详情有「封面」及来源。
- **不做**：不在发布机换封面、不做平台裁切预览、不改飞书卡片。
- **数据**：版本 `cover/coverWidth/coverHeight`、平台稿 `cover{source,url,reason}`、`coverWarning`，全部来自成片读取结果。
