# 部署 Hifabu 账号服务

部署日由协调器和所有者在 seoul-vps、volc1 及两台自用机器上执行。开发机只跑下面的离线预览和测试。

```bash
repo="$PWD"
preview="$(mktemp -d)"
(cd "$preview" && "$repo/deploy/hifabu/deploy.sh" --dry-run)
rmdir "$preview"
node --test packages/core/test/hifabu-deploy.test.mjs packages/cloud/test/feedback-integration.test.mjs
npm run ci
```

## 1. seoul-vps 上部署账号服务

部署前确认 `/usr/local/bin/node` ≥ 22.13，并准备 Git、OpenSSL（支持 Ed25519）、curl、nginx 和 systemd。Google OAuth 客户端的授权回调填 `https://hifabu.com/login/google/callback`。在 seoul-vps 上以 root 准备已审阅提交的 Git checkout，记录当前版本和已启用的 nginx 配置。

从 seoul-vps 的 root 终端运行 `deploy/hifabu/deploy.sh`。首次输入 Google OAuth 客户端密钥，输入不回显。环境文件 `/etc/hifabu-cloud/cloud.env` 为 root 持有，权限 600。部署日可在服务器上编辑其它字段，例如把 `HIFABU_OWNER_EMAIL` 设置为所有者的已验证邮箱、填写可选的 `HIFABU_MAC_DOWNLOAD_URL`，再重跑脚本。原密钥继续使用。端口 8791、公开来源、密钥路径及数据目录与部署材料对应。

签名私钥首次在服务器生成，放在 `/etc/hifabu-cloud/machine-signing-key.pem`，由服务用户持有，权限 600。签名私钥要单独备份和保管，权限 600。恢复时沿用同一把私钥，因为 volc1 已安装对应公钥。

systemd 以 `hifabu-cloud` 用户运行 `packages/cloud`，在 `127.0.0.1:8791` 监听。脚本在现有的 `/etc/nginx/conf.d/hifabu.conf` 的 server 块内管理带标记的账号路由和 `.ps1` 下载规则。该块继续只监听 `127.0.0.1:8081`，cloudflared 继续转到这个入口，静态文件由 `/var/www/hifabu` 提供。首次采用托管的 `.ps1` 规则时，由协调器在部署前移除线上手工添加的 `location ~ \.ps1$` 规则。脚本预检既有监听和静态根目录。遇到不匹配的配置，协调器先核对这个站点实际使用的 server 块再续跑。

脚本先检查 `nginx -t`，再检查 assurelane.ai 与 hifabu.com 首页均为 200、公开公钥与服务器私钥对应，以及 `/login` 的表单请求返回 303 到 `https://accounts.google.com`，其 `redirect_uri` 为已注册的回调。自检也对 `/download/install.ps1` 和 `latest.json` 指向的版本安装脚本发出 HEAD 请求，两者都须返回 200 和 `Content-Type: text/plain; charset=utf-8`。检查只读取 OAuth 跳转地址。所有者另用浏览器登录一次，并确认回到「我的 Hifabu」，如配置了中转，再从「管理」核对该账号的传片状态。

**回退。** 脚本失败会尝试还原原来的 nginx 文件和服务。首次部署后需要回退时，从脚本输出的 `hifabu.conf.pre-hifabu.*` 备份还原原站点配置，跑 `nginx -t && systemctl reload nginx`，再执行 `systemctl disable --now hifabu-cloud.service`。升级后回退时，优先用原 Git 提交重新执行部署脚本，或将 `/opt/hifabu-cloud/current` 原子切回原发布目录并重启服务。回退后复核两个首页都返回 200。保留数据目录、环境文件和签名私钥。用户反馈开放后按[反馈关闭与回退](#关闭与回退)执行。

### R7 部署窗口

seoul-vps 的 `hifabu-cloud.service`、`/opt/hifabu-cloud`、`/var/lib/hifabu-cloud` 与 nginx 的 Hifabu 站点沿用现有部署。协调器在 volc1 切换之前和之后，从 seoul-vps 上的 R7 checkout 运行 `deploy/hifabu/check-rename.sh`。命令只检查本机服务和登录页、公开 HTTPS 登录页、中转鉴权入口及 assurelane 首页。切换步骤、投递和 blob 数量核对表见[中转运维手册](deploy-relay.md#r7-服务器改名)。

服务器管理命令的新名称为 `hifabu-cloud`，从仓库可运行 `node packages/cloud/src/cli.mjs --help`。已安装 workspace bin 时，`vk-cloud` 在两个小版本内仍可调用，并在 stderr 提示改名。

### 删除账号和保留删除记录

所有者可以从 `/admin` 输入账号的完整邮箱确认删除，也可以用 `hifabu-cloud user delete <账号 id> <完整邮箱>`。两种入口都会删除反馈、截图、样本、同步作品数据，以及账号库里的身份、会话、设备、收件和传片开通记录。若中转返回正在传片，待传完后重试。中转不可用时，账号照常删除，旧中转文件由所有者照[清理步骤](deploy-relay.md#清理旧传片服务器上的账号目录)在 30 天内处理。

`$HIFABU_DATA_DIR/account-deletions.json` 独立于 SQLite 数据库，权限为 600。它以 `{"version":1,"deletions":[...]}` 保存记录，每条包含随机 `accountId`、毫秒 UTC 时间戳 `deletedAt` 和布尔值 `relayCleaned`。旧中转确认删除或人工确认清理后，`relayCleaned` 为 `true`，记录继续保留。账号服务确认删除后，先记录 `localCleanupPending: true` 并屏蔽此账号的反馈读写，清理完本地反馈、样本、作品和账号后才移除该字段并返回成功。清理失败时服务返回错误，在每次启动和之后的每分钟继续清理，也可以重试原删除命令。恢复时保留当前删除记录文件，恢复命令会把记录重放到账号和作品库，再开放服务。

### 用户反馈

`HIFABU_FEEDBACK_POLICY_VERSION` 默认为空，关闭新提交和补充。开放时先核对已上线的隐私页及其 `feedback-policy-version` 标识，再设置环境变量并重启账号服务。第一批服务只接受 `2026-12-24.1`。客户端提交或补充时也要传入已向用户展示的同一版本。留空或填写不匹配的版本会返回「反馈功能还没开放」。查询、撤回、删除和到期清理照常。nginx 精确匹配我的反馈、所有者反馈页和已注册的反馈命令。截图上传使用单独路由，每次最多 4 MiB，读取客户端请求体、发送请求及读取上游响应的间隔超时均为 15 秒。两个样本管理接口继续只允许回环访问。

本人命令使用 `HIFABU_DEVICE_CREDENTIAL`（制作机）或 `HIFABU_SESSION_TOKEN`（网页会话）。所有者命令使用所有者会话。用 `HIFABU_ORIGIN` 指定账号服务来源。提交、补充、提问、改进度和改回上一步从 stdin 读取 JSON。以下是提交用的演示数据：

```sh
hifabu-cloud feedback submit <<'JSON'
{"clientId":"demo-feedback-01","body":"演示反馈","policyVersion":"2026-12-24.1","environment":{"pluginVersion":"0.4.22","os":"macOS"}}
JSON
```

- 本人可用 `feedback list [条数] [偏移]`、`feedback show <反馈号>`、`feedback withdraw <反馈号> <修订号>` 和 `feedback erase <反馈号>`。补充时从详情取 `id`、`revision`、`activeRound`（作为 `round`），连同本次的 `clientId`、`body` 和 `policyVersion` 传给 `feedback reply`。回执丢失时可用原请求号和原参数重试。
- 所有者可用 `feedback admin list` 和 `feedback admin show <反馈号>`。提问传入 `id`、`revision`、`body`。改进度传入 `id`、`revision`、`status`，按目标状态填写 `evidence`。`scheduled` 填 `basis`，`declined` 填 `reason`，`released` 填 `components`（键为 `plugin`、`executor` 或 `website`，每项填写版本或上线时间）和 `confirmation`。改回上一步传入 `id`、`revision`、`reason`。

### 诊断样本

账号服务启动时将旧 `control.db` 中的样本复制到同一数据目录下的 `samples.db`。新库核对行数和内容并提交后才删除旧样本表。升级中断后再次启动会自动核对并继续迁移。样本库无法打开时，登录、机器刷新和直接交付照常。检查数据目录的文件权限和剩余空间，并查看服务日志中的样本错误码。

每个账号每天最多上传 20 份（UTC 日界线），同一账号累计最多 40 MiB，所有账号合计最多 1 GiB。存量按样本响应 JSON 的 UTF-8 字节数计算。超限时发布机保留待发样本，已经上传的样本在 30 天后清理。总量导致拒收时，服务日志记录 `samples_total_quota`，管理页显示本次服务启动以来最近一次拒收的时间。样本库独立于每日账号和作品备份。

### 用户反馈存储

账号服务在独立数据目录创建 `feedback.db`（权限 600）和 `feedback-files/`（权限 700）。截图按账号分目录，文件名随机，权限 600。避免把这个目录加入 nginx 静态根目录或备份任务。第一批反馈材料不进入每日备份，也不随账号和作品数据库的恢复写回。隐私页由 #1127 更新并由协调器核对上线后，才开放提交、回复和补传。

默认限额集中在 `packages/cloud/src/feedback-store.mjs` 的 `feedbackQuotas`，服务初始化可覆盖这些值。每个账号每滚动 10 分钟 3 条、每 UTC 日 10 条、未处理 20 条，全站每日 200 条，每条最多 4,000 字。每条反馈的原提交和补充共用 3 张图，每张最多 4 MiB、每账号 100 MiB、全站 2 GiB。

提交成功后即计入次数额度，同一请求重试只计一次。撤回、删除材料和到期清理不退次数。删号时清除个人用量记录，当天已发生的次数仍计入全站日额度。全站只保存按 UTC 日期汇总的次数，不记录账号，隔日清理旧计数。未处理额度在结案或撤回后释放。

反馈原文、补充和截图在处理完 90 天或提交满一年时到期，以较早者为准。未结案也有一年上限。撤回时隐藏反馈，删除材料或到期时仍可保留进度。服务先屏蔽材料再删文件，在启动时和之后每分钟清理一次。待清理文件仍占额度，删完才释放。

看到 `feedback_unavailable`、`feedback_cleanup_failed` 或 `account_feedback_cleanup_failed` 时，检查数据目录权限和磁盘余量，核对服务活动日志。修复后服务会继续清理。回退时应保留能处理反馈到期和删号清理的服务版本。

### 每日备份和恢复

部署脚本启用 `hifabu-cloud-backup.timer`，每天 03:15 UTC 运行。服务器关机漏跑时，timer 启动后补跑一次。服务在线时用 SQLite `VACUUM INTO` 保存已提交数据，两个库各自取一致快照，通过 `integrity_check` 后一起发布。目录 `/var/lib/hifabu-cloud-backups` 权限 700，库文件权限 600。签名私钥、样本、反馈库、截图和账号删除记录各自独立管理，均不纳入数据库备份。备份和原库在同一台机器，能防误删和库损坏，整台服务器坏掉时也可能一起丢失。

第一批用户反馈的独立数据库和私有截图目录不纳入每日备份，也不会随账号和作品库恢复。

每日任务清理年龄达到 13 天加 5 分钟的日备份、恢复前另存的库和故障隔离件，避免再等一天超过 14 天。准点生成的备份通常在第 15 天清理，补跑或手动生成的备份可能在第 14 天清理。只有最近一次成功的日备份可以超期保留，直到产生新备份。这份备份到期后，即使当天备份失败，也要按删除记录每天清除其中的已删除账号。如果清理失败，则删除那份过期快照。保留 `account-deletions.json`，直到所有早于该删除记录的日备份、恢复前另存库及故障隔离件都已清理。本实现持续保留删除记录。

部署后由协调器跑一次备份，并预演恢复。输出中的 `accounts` 和 `posts` 分别是两个库的账号行数和作品行数，使用备份时相同的数据时间点核对。管理页显示最近成功的备份时间，超过 36 小时会标黄。运行失败时查看以下命令输出的结构化事件和原因。

```bash
systemctl start hifabu-cloud-backup.service
journalctl -u hifabu-cloud-backup.service -n 30 --no-pager
systemctl list-timers hifabu-cloud-backup.timer
```

在 seoul-vps 的 root 终端运行下列命令。若运维配置过数据或备份目录，替换为实际路径，并为备份单元放行该备份目录。

```bash
cloud_backup() {
  runuser -u hifabu-cloud -- env \
    HIFABU_DATA_DIR=/var/lib/hifabu-cloud \
    HIFABU_BACKUP_DIR=/var/lib/hifabu-cloud-backups \
    /usr/local/bin/node /opt/hifabu-cloud/current/packages/cloud/src/cli.mjs backup "$@"
}
backup_id='从备份日志中取 daily-… 或 before-restore-… 的完整 id'
cloud_backup restore "$backup_id"
```

预演在私有临时目录解出两个库，重放删除记录并回读完整性和行数。确认后再停服替换。替换前另存的库编号在 `previousId` 字段，到期前可用同一流程回退。恢复时重放最新的删除记录，确认完成后才重新启动服务。

```bash
systemctl stop hifabu-cloud.service
cloud_backup restore "$backup_id" --confirm && systemctl start hifabu-cloud.service
```

当前库损坏到无法另存时，命令默认停止并保留原件。核对故障和预演结果后，可追加 `--quarantine-damaged`。确认恢复仍要求停服。命令把现有数据库及其 `-wal`、`-shm` 原件移到备份根目录中的 `damaged-…` 隔离目录。跨文件系统时先复制并逐字节核对，再删除原件。隔离件可能包含样本或已删除账号的数据，目录权限 700、文件权限 600，到期后由同一 timer 清除。隔离件无法作为恢复源。

异常或断电后如果数据目录还有 `.restore-pending`，服务会拒绝启动。先保持停服并查看其中的 `restore.json`。其中 `files` 是替换前存在的文件清单，原件可能还在数据目录、`originals/` 或 `quarantineId` 指向的隔离目录。先保留这些文件现场并核对两个库及其 WAL 文件，再由协调器完成原件回退。确认回退后将 `.restore-pending` 移出数据目录，重新预演并恢复。回退到尚未支持备份的旧代码时，同时停用 `hifabu-cloud-backup.timer`，升级后重新启用。

### 上线并核对用户反馈政策

`site/privacy/index.html` 的 `<head>` 中只有一个 `<meta name="feedback-policy-version" content="2026-12-24.1">`。`content` 的格式是 `YYYY-MM-DD.N`，日期用 ISO 生效日，`N` 是从 1 开始的当日修订号。新生效日从 `.1` 开始，同日修订递增。页面中英文的生效日须与版本中的日期一致。提交入口使用完整的 `content` 字符串做精确匹配。

以下步骤由协调器执行并记录，开发机仅检查仓库里的静态源码。

1. 从已审阅的提交按静态站发布流程部署 `site/privacy/index.html` 到 seoul-vps 的 `/var/www/hifabu/privacy/index.html`。核对通过前保持新提交、回复和补传关闭。
2. 从公开 HTTPS 地址获取用户正常访问时看到的页面，核对 HTML 与已审阅提交中的源文件一致。可用下面的命令。

   ```bash
   (
     set -e
     policy_html="$(mktemp)"
     trap 'rm -f "$policy_html"' EXIT
     curl --fail --silent --show-error -H 'Cache-Control: no-cache' \
       --output "$policy_html" https://hifabu.com/privacy/
     cmp site/privacy/index.html "$policy_html"
     grep -F '<meta name="feedback-policy-version"' "$policy_html"
   )
   ```

   如公开地址仍返回旧版，清除该路径的 CDN 缓存后重新请求同一地址。以返回的 HTML 内容和唯一的版本标识为准。
3. 在无痕窗口打开公开页面，逐项核对中英文的收集范围、用途、人工查看和 AI 告知、存放地点、保留期、撤回和删除、每日备份范围、公开问题单边界和生效日期。核对原有删号承诺和账号数据备份保留说明。
4. 留存公开地址、部署提交、已核验的生效版本、生效日期、UTC 核对时间及每项内容的核对结果。全部通过后，把该版本用于后续提交入口的配置核对。页面缺少标识、返回旧内容或与配置版本不一致时，保持新提交、回复和补传关闭。

### 分步开放用户反馈

以下操作由协调器执行，开发机只跑本页开头的离线检查。联验使用演示账号、演示截图和假时钟。公开证据只记提交号、配置版本和核对结果。

1. **先部署关闭入口的版本。** 在 `/etc/hifabu-cloud/cloud.env` 保持 `HIFABU_FEEDBACK_POLICY_VERSION=`，用本节的部署脚本更新账号服务和 nginx。核对部署脚本自检通过。自检确认反馈路由到达账号服务并要求对应身份，样本管理接口仍返回静态站的 404，登录、统计、配对和下载入口可达。再用演示制作机直接调用提交接口，确认收到 `feedback_closed`，所有者列表中没有新增记录。
2. **核对开放条件。** 按[上线并核对用户反馈政策](#上线并核对用户反馈政策)部署并核对公开政策，记录已验证的版本。核对离线联验中的删号与重启结果、线上数据盘和 inode 可用量，并为反馈图片的 2 GiB 上限、反馈库和其他服务预留空间。记录当前服务和 nginx 的提交、允许恢复的版本及下方关闭步骤。将结果和计划开放时间告知所有者。
3. **最后开放。** 在环境文件中将 `HIFABU_FEEDBACK_POLICY_VERSION` 设置为已核验的版本，重启 `hifabu-cloud.service`。从 seoul-vps 重跑 `/usr/local/bin/node deploy/hifabu/verify.mjs /etc/hifabu-cloud/machine-signing-key.pem`。在装有反馈入口的已打包插件里，用演示制作机先预览再提交，核对反馈号及截图回执，在我的反馈和所有者页核对同一条记录。用演示账号撤回，确认原文和截图不可再访问。发现异常立即关闭新写入。

#### 关闭与回退

1. 清空 `HIFABU_FEEDBACK_POLICY_VERSION` 并重启账号服务。用演示身份确认提交、回复、补传返回 `feedback_closed`。保留反馈代理路由和现有数据目录，核对已收记录可查、可撤回或删材料，删号与到期清理仍能运行。
2. 如需退回代码或代理，选择已验证同时保留反馈读删路由、删号清理和到期清理的服务与 nginx 版本。部署脚本出错会自动尝试恢复前一版，所以开放后升级前先核对当前版本具备这些能力。禁止切回缺少反馈删号清理的旧发布目录和会移除反馈读删路由的 nginx 备份。找不到同时满足条件的版本时，保持入口关闭，在具备清理能力的版本上修复。
3. 保留 `feedback.db`、`feedback-files/` 和账号删除记录。修复并通过联验后，重新核对公开政策和配置版本，按分步开放流程恢复提交。

## 2. volc1 接入中转

无需中转的部署可以省略 `HIFABU_RELAY_URL` 或留空。关停前按[中转关停步骤](deploy-relay.md#关停旧中转)操作。仍使用中转时，按 [中转部署和 Hifabu 迁移](deploy-relay.md#hifabu-机器令牌与迁移) 更新中转与验签配置。核对服务器时钟同步，且 `relay.allow_legacy_tokens` 为 `true`。在所有者账号的「我的 Hifabu」核对传片用量可读，确认已登录的所有者可以在「管理」看到该账号的开通状态和用量。验证管理查询即可。

**回退。** 暂停账号令牌投递后，还原更新前的中转配置备份并重启 `hifabu-relay`。需要回退中转代码时，使用上一个已知正常的提交重跑中转部署。不清理原固定令牌队列或新增的按账号目录。

## 3. 制作机、发布机在系统页登录

先暂停用固定令牌新建投递，传完并拉取旧队列，确认没有已下载待入库的投递。两台机器升级后在各自的「系统」页登录同一个 Hifabu 账号。制作机选择「制作机」，发布机选择「发布机」。浏览器中核对六位确认码并允许接入。回到系统页核对邮箱、机器角色与传片开通状态。CLI 可用 `hifabu cloud status` 复核。切换完成前妥善保管两台机器原来的固定令牌及中转地址。

**回退。** 在两台机器的系统页退出 Hifabu，再按 [旧固定令牌](deploy-relay.md#旧固定令牌) 恢复原中转连接。曾启用账号令牌的设备也可在「我的 Hifabu」中撤销。

## 4. 核对一次传片

选一份所有者确认用于测试的作品。从制作机交付到默认账号组，核对制作机的投递状态、发布机拉取和文件校验、作品入库及平台稿进入「等确认」，最后核对制作机收到入库回报。记录成片大小、下载耗时和平均速度。

**回退。** 暂停新投递，保留投递号和错误信息，查清失败处在哪个阶段。确实需要走旧通道时，先按第 3 步恢复固定令牌连接，再从制作机重新交付未入库的作品。用发布机的已入库记录核对哪些作品已经收到。

## 5. 由所有者决定何时关闭旧令牌

确认两台机器和传片均稳定后，由所有者择日把 `relay.allow_legacy_tokens` 改为 `false` 并重启中转。复核旧固定令牌请求返回 401、账号令牌仍能传片。确认迁移结束后再清理两端留存的旧令牌和原中转目录。

**回退。** 把 `relay.allow_legacy_tokens` 改回 `true` 并重启。旧令牌或其队列如已清理，从安全备份恢复；令牌无法恢复时按旧令牌流程生成并重新连接。

## 6. 发布插件

插件源目录为 `plugins/hifabu`。插件内容变更后，先提升 `plugins/hifabu/.claude-plugin/plugin.json` 的语义化版本号，再运行 `node plugins/hifabu-src/version.mjs --print-hash`，把新版本和哈希追加到 `plugins/hifabu/version-lock.json`，然后提交插件变更。发布脚本会校验插件内容与版本记录是否一致。

从仓库检出目录运行以下命令预览。需要 Node.js 22.13 或更高版本、Git 和 `zip`。脚本查询 `origin` 的源码 tag。若 tag 缺失、内容不一致或无法核验，`--dry-run` 会打印提醒并继续生成文件。省略 `--output-dir` 时，脚本打印四个文件的名称和 SHA-256，随后清理暂存文件。

```bash
preview="$(mktemp -d)"
node deploy/hifabu/publish-plugin.mjs --dry-run --output-dir "$preview"
```

第一次发布某个版本时，确认 `HEAD` 包含要打包的插件内容，再创建并推送源码 tag。

```bash
version="$(node -p "require('./plugins/hifabu/.claude-plugin/plugin.json').version")"
git tag "hifabu--v$version" HEAD
git push origin "refs/tags/hifabu--v$version"
```

协调器发布时传入有写权限的 SSH 主机别名。服务器的 nginx 静态根目录为 `/var/www/hifabu`。上传前，脚本确认 `origin` 上存在 `hifabu--v<版本>`，并逐个比对 tag 中的打包文件与 zip 暂存文件的内容和可执行权限。校验失败会终止发布。若已有 tag 的内容不同，可以检出该 tag 重新打包，或提升版本后发布当前内容。

```bash
node deploy/hifabu/publish-plugin.mjs --host seoul-vps
```

脚本将文件上传到 `/var/www/hifabu/plugin/` 下的暂存目录，先公开 `hifabu-<version>.zip` 和 AI 助手安装说明 `install.txt`，最后切换 `marketplace.json`。旧版 zip 继续可用。同一版本重复发布时，只有服务器上的 zip 与本地构建字节一致才更新清单。

发布后用一个新的 Claude Code 用户环境实测安装。安装成功后，在现有会话运行 `/reload-plugins` 或重开会话。

```bash
claude plugin marketplace add https://hifabu.com/plugin/marketplace.json && claude plugin install hifabu@hifabu
claude plugin list
```

已有用户升级时先刷新市场清单，再更新插件。Claude Code 2.1.332 的插件更新命令会使用已缓存的市场清单。

```bash
claude plugin marketplace update hifabu && claude plugin update hifabu@hifabu
```

## 7. 发版

协调器在一批改动合并并验收后发版。首发时先就位并验证正式版，再切换 main 上的旧安装入口与后台更新。发版使用含本版 `package.json` 的 `app-v<版本>` tag，由协调器检出干净的 tag。版本日期取 tag 日期（UTC）。程序包直接读取 Git 中的字节，固定归档元数据，保留可执行位，并限制在 5 MB 内。包内文件包括各工作区的运行代码和包元数据、Web 静态文件、`bin/`、演示数据入口及许可文件。

准备本版发版说明，通过 `--installer-template` 指定 Bash 模板，通过 `--windows-installer` 指定 PowerShell 模板或已渲染脚本。发布脚本把清单嵌入两个模板，并对 Bash 安装器执行 `bash -n`。PowerShell 模板以 UTF-8 保存，发版时连同含中文说明的清单包装为无 BOM 的 ASCII 安装脚本。Windows PowerShell 5.1 在运行时还原 UTF-8 内容，因此通过无编码声明的 HTTP 管道执行或保存后用 `powershell -File` 执行，都能正确读取中文。已渲染的 ASCII 脚本按原始字节发布，Unicode 脚本接受 UTF-8 或带 BOM 的 UTF-16 并使用相同的包装。两份安装脚本都列在 `SHA256SUMS` 中，历史版本页 `/download/versions/` 提供安装脚本和校验和链接。说明见[发版说明骨架](../CHANGELOG.md)。模板见 [Bash 模板](../deploy/hifabu/install-template.sh)和 [PowerShell 模板](../deploy/hifabu/install-template.ps1)。

### 准备上游文件与离线预览

在协调器的发版环境，从同一 tag 运行两次下载命令，分别使用两个不同的网络出口。两个参数都指向尚不存在的目录。

```bash
node deploy/hifabu/publish-release.mjs --fetch-deps /path/to/upstream-a
node deploy/hifabu/publish-release.mjs --fetch-biliup /path/to/upstream-b
```

清单覆盖 macOS 和 Linux 的 arm64、x64 包，以及 `win32-x64`。Windows 的 Node、biliup-rs `v0.2.4` 和 lark-cli `v1.0.97` 都使用上游 ZIP 包。Node 对照上游 `SHASUMS256.txt`，lark-cli 对照上游 `checksums.txt`。biliup-rs 要求两个网络下载的压缩包 SHA-256 相同，并与该 tag 的 GitHub 发布资产摘要一致。镜像均保留原包字节。 [biliup-rs 发布资产](https://github.com/biliup/biliup-rs/releases/expanded_assets/v0.2.4) · [lark-cli 发布资产](https://github.com/larksuite/cli/releases/expanded_assets/v1.0.97)

如果上游的 GitHub 发布资产中没有某个可选组件的 Windows x64 包，发版照常进行，组件清单记为 `missing.win32-x64: "upstream-unavailable"`。正式发布会重新获取上游资产和校验数据。已发布的包缺少下载文件、缺少上游校验和或校验失败时中止发版。lark-cli 的原包含 MIT 许可。biliup-rs 同样采用 MIT，发布时将带原版权声明的完整许可作为 `deps/` 同版文件公开，清单的 `licenseUrl` 指向它。 [biliup-rs 许可](https://github.com/biliup/biliup-rs/blob/v0.2.4/LICENSE) · [lark-cli 许可](https://github.com/larksuite/cli/blob/v1.0.97/LICENSE)

下面的命令从本地输入生成预览，输出待发布的相对路径和 SHA-256。可选的 `--output-dir` 指向尚不存在的目录，省略时仅打印校验和。历史列表的预览默认只列候选版本。可以通过 `--publish-dir` 读入本机已有的版本目录。正式激活时，历史列表从目标机上的版本目录生成。开发机可运行 `node --test packages/core/test/publish-release.test.mjs`，用临时 Git 仓库和本地上游替身复现。

```bash
release_inputs=(
  --deps-dir /path/to/upstream-a
  --biliup-second-dir /path/to/upstream-b
  --installer-template deploy/hifabu/install-template.sh
  --windows-installer /path/to/versioned/install.ps1
  --changelog /path/to/release-notes.md
)
preview="$(mktemp -d)"
node deploy/hifabu/publish-release.mjs --dry-run "${release_inputs[@]}" --output-dir "$preview/download"
```

### 就位、验证与切换

协调器从本机的干净 tag 检出目录运行。SSH 别名须指向具备 `/var/www/hifabu/download` 写权限且已安装 Node.js 22.13 或更高版本的 seoul-vps 账号。首次运行先校验上游数据，再通过 SSH/SCP 将候选版本和依赖上传到目标机的暂存目录。目标机重新计算每个文件的 SHA-256，校验通过后将版本目录一次改名就位。同名文件仅接受完全相同的字节。`SHA256SUMS` 记录版本目录内其余每个文件的哈希。

```bash
node deploy/hifabu/publish-release.mjs "${release_inputs[@]}" --host seoul-vps
```

使用候选版本固定地址 `/download/<版本>/install.sh`，在临时 HOME 中各演练一次全新安装和从上个正式版升级。两次通过后，以相同输入再运行一次并加 `--activate`。目标机核对已就位的文件，刷新 `versions/index.html`，最后原子替换 `latest.json`。

```bash
node deploy/hifabu/publish-release.mjs "${release_inputs[@]}" --host seoul-vps --activate
```

同机部署时，把 `--host seoul-vps` 换成 `--publish-dir /var/www/hifabu/download`。

### 发布机安装

使用固定版本的安装地址，例如 `https://hifabu.com/download/0.3.0/install.sh`。系统需有 Bash、curl、tar、Perl（含 JSON::PP）与 shasum 或 sha256sum。首次安装只下载锁定的程序和私有 Node。升级沿用 `~/.versekit` 和原数据目录，同时用清单版本更新已装在 `~/.versekit/bin` 的 biliup 和 lark-cli。安装器先校验本次下载的每个文件，再替换程序文件。它在注册前显示服务名称、用途和日志路径。

正式版安装和升级都会把本版的 `manifest.json` 原样落盘为 `~/.versekit/app/release-manifest.json`，与 `packages/` 同级，供按需安装组件时读取。

旧 GitHub 安装地址通过 HTTPS 读取 `latest.json`，下载指定版本的 `SHA256SUMS` 和 `manifest.json`。先确认 `SHA256SUMS` 中登记的清单哈希等于 `latest.json`，再校验 `manifest.json` 和 `install.sh` 的实际哈希，通过后才运行安装脚本。仅在离线测试中，可同时设 `HIFABU_INSTALL_TEST=1` 和 `HIFABU_DOWNLOAD_URL`，改用回环 HTTP 地址或本地文件目录。

仍在运行的旧更新程序可以继续提交 `file://` 本地源码包用于升级，保留 `app.prev` 供原有自检和回滚处理。

### 撤回和清理

在下载目录所在的服务器上，用干净的 tag 检出执行维护。历史版本目录一直保留。附 `--publish-dir /var/www/hifabu/download --withdraw <版本> --reason '<原因>'` 可在历史列表标注撤回原因。撤回当前版本并且有可用旧版本时，附上 `--replacement <已验证旧版本>`，脚本最后原子切换 `latest.json`。

用 `--publish-dir /var/www/hifabu/download --prune` 预览超过 90 天且没有任何保留版本引用的镜像文件。协调器核对列表后，按命令输出附上 `--confirm-prune <清单哈希>` 重新执行。
