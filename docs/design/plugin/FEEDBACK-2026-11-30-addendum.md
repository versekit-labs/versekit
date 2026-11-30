# 插件反馈补充：回报里每支成片的 platforms 不能是空（2026-11-30）

修订对象：`packages/core/src/handlers.mjs` 的 `applyDeliveryDrafts` 中 `cutReports`，以及 ACC-plugin-fb-09 里「回报里按成片列出生成了哪些平台的稿」。

## 起因

assurelane-videos 用插件 0.3.0 和发布机 0.3.4 交了 `dl_8012e335fd7fa9c3`，整体符合预期。只有一处不对：「中文竖屏」那支清单里写的是 `platforms: ["xiaohongshu","douyin"]`，dry-run 的回显也是这两个，但投递回报的 `summary.cuts[0].platforms` 是 `[]`。

在 origin/main 上核实，原因是 `cutReports` 的 `platforms` 取自**这次还在等确认**的平台稿：`[...r.created, ...r.skipped].filter(state === "pending_confirm")`。这支的小红书、抖音已经发出或已确认，所以算出来是空数组。读的人会以为这支没指定平台。

## 改法

回报里每支成片（`summary.cuts[]`）的字段分开写：

| 字段 | 含义 |
|---|---|
| `platforms` | 这支成片的去向。清单写了 `cuts[].platforms` 就原样回显（顺序和清单一致）；没写就是按发布方案算出来的平台。和 dry-run 回显的是同一个东西。 |
| `pending` | 这次交完之后，这支成片还在等确认的平台（就是现在 `platforms` 的算法）。 |
| `kept`、`removed` | 不变。 |

- `platforms` 永远不是空数组。清单没写、发布方案也没有覆盖这支的时候，不出现这个字段。
- 制作机 `hifabu delivery show` 和技能的回报话术：用 `platforms` 说「这支发哪些平台」，用 `pending` 说「还有哪些等你确认」。全部已发出或已确认时说「这支要发的平台都已经确认或发出了」，不说「没有平台」。

## 验收口径

- **[ACC-plugin-fb-19]** 投递回报的 `summary.cuts[]`：`platforms` 等于清单里这支的 `cuts[].platforms`（没写时等于按发布方案算出的平台），和 `--dry-run` 回显的一致；另有 `pending` 列出这次交完后还在等确认的平台。测试：一支成片写了 `["xiaohongshu","douyin"]`，两条平台稿都已确认后再交一次，回报里这支的 `platforms` 是 `["xiaohongshu","douyin"]`，`pending` 是 `[]`，`kept` 里有这两条；`hifabu delivery show` 显示「这支要发的平台都已经确认或发出了」。
