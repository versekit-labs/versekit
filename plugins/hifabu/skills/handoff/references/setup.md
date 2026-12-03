# 首次使用和恢复

## 运行时和登录

- `runtime_required`：从结果读取需要的 Node 版本、下载大小、安装位置和 `installCommand`。说明来源是 nodejs.org，安装到插件数据目录，系统和 PATH 不受影响。明确同意后才按参数数组运行返回的本地安装器。工具权限提示保留。校验失败时报告错误，停在这一步。
- `cloud status` 未登录时，运行 `cloud login` 并等待用户在打开的浏览器核对 6 位码。及时把核对码给用户，等浏览器授权和小程序返回成功后接着当前请求。登录码和状态来自工具；只走 Hifabu 的浏览器授权流程。
- 登录失败时按小程序返回的原因处理。`cloud_credential_store_failed` 表示无法保存本地登录资料，按错误提示检查插件数据目录权限或刷新登录状态。
- `relayEnabled` 为 false 时，本期照常预览、登记、排队。带着投递号回复「传片还没开通：到 hifabu.com 的「我的 Hifabu」点「申请开通」，通常一个工作日。开通后会自动接着传，不用再说」。
- 用户说退出 Hifabu 时用 `cloud logout`。若服务端未能注销，指向「我的 Hifabu」里的设备移除入口。

## 自动更新

- 小程序会检测是否开启自动更新。交付期间照常处理交付，首次交付后可顺带提 `/plugin` 里的自动更新设置。
- 小程序报告有新版时，完成当前请求后只问「Hifabu 插件有新版本，要我现在更新吗？」。收到同意后，Claude 依次运行固定命令 `claude plugin marketplace update hifabu`、`claude plugin update hifabu@hifabu`，成功后在 Claude Code 重新加载插件并报告实际结果。工具权限提示照常处理，全程由 Claude 执行。
