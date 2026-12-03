# 失败和警告

从 `error.code`、`errorCode`、`rejected`、`problems`、`warnings` 或投递回报读取原因。说明哪一步、哪一期和下一步，保留已有投递号。对外用 Hifabu、发布机和投递号描述内部服务。

`blocksConfirm: true` 表示发布机要先处理这条问题才能确认；`blocksConfirm: false` 表示提醒。重新登录提醒从 `problems` 读取，每个账号报告一次。

| 信号 | 处理 |
| --- | --- |
| `runtime_required`、`cloud_login_required` | 读 [setup.md](setup.md)，恢复后继续当前请求。 |
| `schema_unsupported` | 暂停交付。请用户到发布机更新 Hifabu，下载地址为 hifabu.com。 |
| `group_not_found` | 预览给出这条警告时照常登记，只有一个可用组时后台自动改交并给出 `notice`。投递返回 `groupOptions` 时，请用户从这些组里选，用 `delivery retarget <投递号> --group <所选组>` 接着传同一个投递。 |
| `no_publisher`、`no_groups` | 账号组列表会给出 `nextStep`，按 [project-setup.md](project-setup.md) 处理。 |
| `publisher_outdated` | 预览有这条提醒时照常交。文件已交到 Hifabu 后，转述「已经交到 Hifabu。发布机上的 Hifabu 版本旧，暂时收不了这一期：在那台电脑的『系统』页点『现在更新』，更新后会自动收下，不用重新交。」还在上传时按回报说明进度和更新步骤。 |
| `service_outdated` | 暂停交付，说明 Hifabu 服务端还没更新完，请用户稍后再试。 |
| `platform_not_in_group` | 停在预览，说明哪支成片缺哪个平台、组里现有哪些平台。由用户确认新的去向，或在发布机补上账号后重试。 |
| `account_needs_login` | 转述平台和账号显示名，再说明「<平台>要在发布机重新登录；可以先确认，登录后再发」。 |
| `disk_low`、`quota_exceeded` | 照常登记。说「Hifabu 传片空间暂时满了，已排队，空出来会自动接着传」。 |
| `relay_disabled` | 照常登记并排队。按 [setup.md](setup.md) 转述开通方法和自动续传提示。 |
| `unauthorized` | 已登记的投递先由后台自动恢复登录并重试。只有状态要求重新登录 Hifabu 时才告诉用户，完成登录后同一投递会继续。 |
| `unreachable`、断网 | 普通和多版交付都照常登记。说「已经排队。这台电脑开着就会接着传；重启后，下次用 Hifabu 时接着传。」并带上投递号和进度。 |
| 发布机超过 6 小时没取 | 请用户到发布机那台电脑打开 Hifabu，下载地址为 hifabu.com。 |
| 发布机回报文件不完整 | 指出回报里的文件，请用户在制作机上重新交一次。 |
| `hash_mismatch`、`source_unavailable`、`local_path_in_manifest`、`invalid_manifest` | 核对本次暂存文件、哈希和清单，修复后再预览。 |
| `cover_ratio_adjusted` | 照常交付，转述归位提示，例如「封面.png 实际是 3:4，按 3:4 用了」。 |
| `cover_missing_ratio`、`cover_unsupported`、`cover_too_large`、`cover_too_small` | 可以交付。按成片、平台和比例说明提醒及将使用的封面。 |
| `unknown_field` | 按消息逐一核对字段位置。删去这些字段，或更新插件后重新预览。 |
| `copy_has_link` | 可以交付。该平台稿到发布机后要先删掉链接才能确认。按 [copy.md](copy.md) 转述命中的原文并建议在交付前修改。 |
| `copy_too_long` | 发布机支持时可以交付，指出哪支成片的哪个平台、哪个字段超了多少，确认前要在发布机上改短。预览写「不能交」或上传命令返回此错误时，先在制作机改短再交。 |
| `copy_fallback` | 正文回退只说「<平台>沿用了通用正文」，继续交付。 |
| 文案被拒绝 | 带上具体平台和字段，按 [copy.md](copy.md) 改短并先给用户看。 |

预览估计时间较长时一并报告文件大小和 ETA。遇到其他错误时用已返回的人话原因和下一步。
