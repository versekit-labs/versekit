# 查询投递

用本会话已登记的投递号或用户提供的投递号跑 `delivery show <投递号>`。没有投递号时用 `delivery list`，从本机队列和当前 Hifabu 账号的投递中，只列 `createdAt`（Unix 毫秒）距现在不超过 7 天的记录。按交付时间从新到旧列出选题、交付时间、投递号和状态。问了特定选题或期号时按它筛选。没有符合的记录就说明最近 7 天未查到，并转述查询警告（如有）。

| CLI 状态 | 对用户报告 |
| --- | --- |
| `pending`、`queued` | 按返回内容说明刚登记或正排队，后台会继续。断网时带上已传大小。 |
| `uploading` | 正在传。带上已传与总字节数、预计时间。 |
| `waiting` | `route: "direct"` 时说「已经直接交到<发布机名>。」其他情况按回报说明已交到 Hifabu、等发布机来取，超过 6 小时就请用户到发布机打开 Hifabu。 |
| `waiting_for_publisher_update` | 还在 Hifabu 上，等发布机更新后收下。请用户在发布机的「系统」页点「现在更新」，之后会自动收下。 |
| `downloading` | 按回报说明发布机在处理或下载，返回进度和预计时间时一并展示。 |
| `awaiting_confirmation` | 已交到发布机。按下面的逐支回报说明去向和确认状态，列出返回的待确认稿、账号、建议时间和未接收的平台及原因。待确认稿可在发布机「今天」页或飞书处理。 |
| `failed` | 没交成。给出该次的原因和下一步，参见 [errors.md](errors.md)。 |

以结果的 `message`、进度和回报为准。展示投递号。

交付回复说「改走 Hifabu 传片，正在后台上传」时，按返回文案说明现在走传片。回复说「先在这台电脑上排着」时，按返回文案说明恢复直连后会自动交过去。

直接交付的记录由小程序向原发布机查回报。回报显示暂时连不上时，转述最后一次查到的状态，并说「发布机现在连不上，连上后再看」。

有 `notice` 就转述，例如已自动改交到发布机唯一的组。`groupOptions` 非空时，请用户选择并用 `delivery retarget` 续传原投递。需要重新登录时保留投递号，登录后会继续。断网时按返回文案说明电脑重启后的恢复时机。

有 `summary.publishedChanged` 时，原样转述 `message` 里关于已发稿的句子，逐条展示返回的成片、平台、账号、改动字段、处理方式和作品链接（如有）。`how: "manual"` 表示要到对应平台手动编辑。

交付登记的 `problems`、`warnings` 和发布机回报的 `summary.problems`、`summary.warnings` 也要报告。`confirmBlocked` 大于 0 时先转述 `message` 的首句，再说明哪些问题带 `blocksConfirm: true`。遇到 `copy_has_link` 或 `copy_fallback`，按 [copy.md](copy.md) 处理。

发布机回报 `copy_too_long` 时，用 `overage.actual - overage.limit` 和 `overage.unit` 转述，例如「小红书标题超了 5 字，已经交过去，确认前在发布机上改短」。旧回报没有 `overage` 时转述原因与下一步。

展示 `summary.drafts`、`summary.problems` 和 `summary.rejected` 时，用 `account` 写账号名。旧回报没有 `account` 时只写平台。`accountId` 用于关联，`handle` 已废弃，保留一个版本供旧插件读取。这两个字段都无需转述给用户。

`summary.cuts[]` 有 `pending` 时，按 `platforms` 说明这支要发的平台，按 `pending` 说明哪些还等确认。`platforms` 有去向、`pending` 为空，且这些平台的稿在 `kept`（逐支回报或 `summary.kept`）里确实已确认或发出时，说「这支要发的平台都已经确认或发出了」。有跳过、取消或未生成的稿时，按回报说明实际情况。旧回报没有 `pending` 时，沿用 `summary.drafts` 和原有状态说明。

`work push` 预览和正式交付都返回 `files` 数组。每条包含文件名 `name`、大小 `size` 和是否需要上传 `upload`。有文件要上传时，用 `bytes` 和 `etaSeconds` 报告预计传输量和时间。`totalBytes` 是交付文件的总大小。

再交只改了文案且所有文件都标为 `upload: false` 时，告诉用户「这次只更新文案，不用重传视频」。清单照常保留成片和封面，不要建议用户为了省时间删掉文件。`delivery show` 没有进度时，按返回状态报告即可。

查看 `delivery show` 的 `summary.schedule` 时，按成片、平台和账号转述收到时的时间与结果。顺延时说明原定时间和原因，复交保留原时间时说明本次指定时间没用上。回报是收到时的记录，之后在发布机上改的时间以发布机为准。已入库的投递若明确提示未采用指定时间，照实转述；还在等待时按等待状态说明。
