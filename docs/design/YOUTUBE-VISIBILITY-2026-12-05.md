# YouTube 可以选「不公开」（2026-12-05）

代码位置基于 origin/main 8ef5d46。

所有者 12-05：Hifabu 发 YouTube 选不了「不公开」。核实：适配器支持公开、不公开、私享三种（`adapter-youtube/src/index.mjs:53`，平台稿 `visibility` 为 `friends` 时按不公开发），但作品页没有入口，平台稿一律按公开建（`handlers.mjs:482`）。录 Google 验证的演示视频需要发一条不公开的。

- **[ACC-ytvis-01]** 作品页 YouTube 那一行（待确认、已确认还没发的都可以改）的「改」里有「谁能看到」：公开 / 不公开（有链接的人能看） / 私享（只有你），默认公开。改了写进平台稿的 `visibility`（`public` / `friends` / `private`），发布时按它发。行上在不是公开时写出来（「不公开」「私享」），公开不写。预约发布时选不公开或私享，到点按这个可见性发（YouTube 的 `publishAt` 只配私享，适配器已经处理，核实后照现有逻辑）。命令行和飞书改稿表单有同样的选项。测试：选不公开后发布请求里 `privacyStatus` 是 `unlisted`；回读一致时不出「被设成私享」的提示。
