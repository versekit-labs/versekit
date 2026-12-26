# 首次使用和恢复

## 运行时和登录

- `runtime_required`：从结果读取需要的 Node 版本、下载大小、安装位置和 `installCommand`。说明来源是 nodejs.org，安装到插件数据目录，系统和 PATH 不受影响。明确同意后才按参数数组运行返回的本地安装器。工具权限提示保留。校验失败时报告错误，停在这一步。
- `cloud status` 未登录时，运行 `cloud login` 并等待用户在打开的浏览器核对 6 位码。及时把核对码给用户，等浏览器授权和小程序返回成功后接着当前请求。登录码和状态来自工具；只走 Hifabu 的浏览器授权流程。
- 登录失败时按小程序返回的原因处理。`cloud_credential_store_failed` 表示无法保存本地登录资料，按错误提示检查插件数据目录权限或刷新登录状态。
- 两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，就能直接传。同一台电脑上做片和发布无需额外设置。照常预览和登记，按小程序回报说明交到了哪台发布机，或正在本机排队。
- 用户说退出 Hifabu 时用 `cloud logout`。若服务端未能注销，指向「我的 Hifabu」里的设备移除入口。

## 插件更新

三个技能共用下面的步骤。在交付、查数据或产品反馈处理完成后，先报告业务结果，再处理小程序返回的更新字段。业务失败或仅预览时不询问。

- 返回 `update` 时，只问「Hifabu 插件有新版本，要我现在更新吗？」。同意后由 Claude 通过正常的 Bash 权限执行 `"${CLAUDE_PLUGIN_ROOT}/bin/hifabu" --data "${CLAUDE_PLUGIN_DATA}" _plugin-update install <latest> --json`，其中 `latest` 来自本次提示，只传语义化版本号。用户直接要求更新时，可省略版本参数。小程序会从官方地址核对目标版本，依次刷新市场、更新插件、核实实际安装版本。照实报告结果，包括是否需要用户在当前会话输入 `/reload-plugins` 或重开会话。命令由 Claude 执行。
- 返回 `autoUpdate.fingerprint` 时，用 `autoUpdate.message` 询问是否授权持续自动更新，说明能在 `/plugin` 关闭。只有收到明确同意，才通过正常的 Bash 权限执行 `"${CLAUDE_PLUGIN_ROOT}/bin/hifabu" --data "${CLAUDE_PLUGIN_DATA}" _plugin-update enable <fingerprint> --json`，只传本次返回的 64 位十六进制指纹。可执行文件用完整路径，让这个修改设置的命令走正常权限确认。用户拒绝时停止。Bash 权限被拒时，回复一句「Claude Code 拒绝了修改设置的命令，Hifabu 插件的自动更新设置未更改。」并停止，不重试，也不改用其他工具。组织策略限制时，用一句话说明原因并停止。
- 返回 `autoUpdate.error_code` 时，用一句话说明 `autoUpdate.message` 中的原因。只在小程序核对设置后报告已打开。询问记录由小程序保存，拒绝、权限被拒和用户后来关闭都不再主动问。
- 两种授权独立。有新版时先处理一次更新，再按返回的资格询问持续自动更新。一次更新的同意只授权本次升级。用户无明确回复时等待答复。
