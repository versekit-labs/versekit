# 账号只露一个名字：人起的账号名（2026-12-01）

## 0. 起因

assurelane-videos 在交付回报里看到：小红书账号 `account` 是「@AssureLane」、`handle` 是「@AI」；抖音 `account` 是「AssureLane」、`handle` 是「bu xi bu xi」。所有者回复：「这个我已经改了啊，估计你这边没有同步过来，或者在发布机改只是改了显示。」

所有者的判断是对的。在 origin/main 上核实到的情况：

- 账号表有两个名字字段。`display_name` 是账号名；`handle` 在接入时填进去（`account.add` 里写的是 `handle ?? 账号名`），之后再也不变，因为它是 `UNIQUE (platform, handle)` 的内部键。
- `account.rename` 只改 `display_name`，并会把账号组同步给中转。所以「@AssureLane」「AssureLane」就是所有者改过的名字，已经同步过来了。「@AI」「bu xi bu xi」是接入时的旧名字，不是平台昵称，也不会跟着改名变。
- 但是 `handle` 仍然出现在给人看的地方：交付回报的 `drafts`、`problems`、`rejected`，`vk` 的十几处输出（`vk account list`、`vk today`、预演、冲突提示等），以及确认面板里 TikTok 官方接口块的标题「TikTok · @<handle>」。所以人会看到一个自己早就改掉、而且改不了的名字。
- 另一个问题更严重：`account.connect`（TikTok 官方接口、YouTube 的授权）完成后，`applyAccountConnection` 会用 `COALESCE(平台昵称, display_name)` 写回 `display_name`。也就是说，**重新登录会把人起的账号名覆盖成平台昵称**。所有者这几天要重新登录 TikTok、YouTube，正好会撞上。

## 1. 设计

1. **账号名只有一个，只由人改。** `display_name` 只在两处写入：接入时填的名字，以及改名。授权、重新登录都不再改它。例外：`display_name` 为空的老账号，授权时用平台昵称补上一次。
2. **平台昵称另外存。** 账号表加一列 `platform_name`，授权完成时写入平台返回的昵称或频道名，也只在这时写入。它只用在两个地方：
   - 确认面板 TikTok 官方接口块的标题：TikTok 审核要求显示的是**创作者在 TikTok 上的昵称**，所以这里写 `platform_name`；没有时退回账号名。
   - 系统页账号卡片：账号名下面加一行灰字「平台上叫 <platform_name>」，和账号名一样时不写。
3. **`handle` 只当内部键用，不出现在给人看的地方。**
   - 交付回报的 `drafts`、`problems`、`rejected` 每项都带 `account`（账号名）和 `accountId`。`handle` 再保留一个版本，给 0.3.5 及更早的插件用，文档里标成「已废弃，下个版本删掉」。插件显示用 `account`。
   - `vk` 所有输出里原来打印 `handle` 的位置，都改成打印账号名（`display_name`，空的时候才用 `handle`）。`--json` 照旧带 `handle`。
   - web 页面上不出现 `handle`（现在只有 TikTok 块标题这一处，按第 2 条改）。
4. **不改 `handle` 的值，也不让人改它。** 它是唯一键，用来认出「这是不是同一个号」。改它有撞号风险，而且人也看不到它，没有必要改。

## 2. 明确不做

- 不从小红书、抖音、B 站、视频号的网页登录里抓平台昵称：本机不碰真实平台页面。这几个平台的 `platform_name` 先留空，系统页那行灰字就不出现。
- 不做「把平台昵称一键设成账号名」。

## 3. 验收口径

- **[ACC-acctname-01]** `account.connect` 完成后，`display_name` 不变，平台返回的昵称写进新列 `platform_name`；`display_name` 为空时才用平台昵称补上。测试：账号名「主号」的 YouTube 账号授权后返回频道名「AssureLane」，账号名仍是「主号」，`platform_name` 是「AssureLane」；账号组快照里的名字仍是「主号」。migrate 给老库加上这一列，有测试。
- **[ACC-acctname-02]** 交付回报 `drafts`、`problems`、`rejected` 每一项都带 `account`（账号名）和 `accountId`；插件显示 `account`，不显示 `handle`。测试：账号接入时叫「AI」、后来改名「AssureLane」，回报和插件输出里只出现「AssureLane」。`handle` 字段仍在，接口文档标为已废弃。完整版插件和小程序一致。
- **[ACC-acctname-03]** `vk` 的人话输出（不带 `--json`）里，原来打印 `handle` 的地方都改成打印账号名。字面检查：`grep -n "\.handle" packages/cli/src/vk.mjs` 剩下的只用于 `--json` 或者作为账号名为空时的后备，并在测试里覆盖改名之后的 `vk account list`、`vk today`。
- **[ACC-acctname-04]** 确认面板 TikTok 官方接口块的标题写 `platform_name`，没有时写账号名，不写 `handle`。系统页账号卡片在 `platform_name` 存在、而且和账号名不同时，加一行灰字「平台上叫 <platform_name>」。有测试。
- **[ACC-acctname-05]** `account.rename` 不改 `handle`、`platform_name`，也不动登录状态，这是现有行为，补一条测试钉住；改名后发布机向中转同步账号组，插件下一次读到的是新名字（已有的同步路径，补测试）。
