# Hifabu Windows x64 release installer. The publisher embeds the manifest and wraps the UTF-8 source.
& {
    $ErrorActionPreference = 'Stop'
    $manifestText = @'
@HIFABU_RELEASE_MANIFEST@
'@
    $step = '检查系统和安装目录'
    $remedy = '请在 Windows x64 的 PowerShell 5.1 中重试，并确认安装目录可写'
    $stage = $null
    $lock = $null
    $lockAcquired = $false
    $oldService = $null
    $oldBuild = $null
    $oldStopped = $false
    $serviceTouched = $false
    $installMarker = $null
    $prefixCreated = $false
    $binCreated = $false
    $swaps = New-Object 'System.Collections.Generic.List[object]'
    $savedEnv = @{}
    $oldPath = $env:Path
    $oldEncoding = [Console]::OutputEncoding
    $oldTls = [Net.ServicePointManager]::SecurityProtocol
    $utf8 = New-Object System.Text.UTF8Encoding
    $success = $false
    $keepBackup = $false

    function Say($message) { [Console]::WriteLine("› $message") }

    function Get-AssetHash($file) {
        $stream = [IO.File]::OpenRead($file)
        $hasher = [Security.Cryptography.SHA256]::Create()
        try { return [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
        finally {
            $stream.Dispose()
            $hasher.Dispose()
        }
    }

    function Set-InstallEnv($name, $value) {
        if (!$savedEnv.ContainsKey($name)) {
            $savedEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        }
        [Environment]::SetEnvironmentVariable($name, $value, 'Process')
    }

    function Save-Asset($asset, $output, $name, $overrideUrl) {
        if (!$asset -or $asset.sha256 -cnotmatch '^[0-9a-f]{64}$') {
            throw "发版清单缺少 $name 的 SHA-256"
        }
        $address = if ($overrideUrl) { $overrideUrl } else { $asset.url }
        $uri = [Uri]$address
        $testSource = $env:HIFABU_INSTALL_TEST -eq '1'
        if (!$uri.IsAbsoluteUri -or $uri.UserInfo -or
            ($uri.Scheme -ne 'https' -and !($testSource -and ($uri.IsFile -or
                 ($uri.Scheme -eq 'http' -and $uri.Host -eq '127.0.0.1'))))) {
            throw "$name 的下载地址必须使用 HTTPS"
        }
        if ($env:HIFABU_OFFLINE -eq '1' -and !$uri.IsFile -and
            !($uri.Scheme -eq 'http' -and $uri.Host -eq '127.0.0.1')) {
            throw "离线模式只能从本机测试源下载 $name"
        }
        $size = if ($asset.size) { '（约 {0:N1} MB）' -f ($asset.size / 1MB) } else { '' }
        Say "正在下载 $name$size"
        for ($attempt = 1; $attempt -le 2; $attempt++) {
            try {
                if ($uri.IsFile) { Copy-Item -LiteralPath $uri.LocalPath -Destination $output -Force }
                else {
                    Invoke-WebRequest -Uri $uri -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 180 -OutFile $output
                }
            } catch {
                if ($attempt -eq 2) { throw "下载失败：$name（$address） $($_.Exception.Message)" }
                Start-Sleep -Seconds 1
                continue
            }
            $actual = (Get-AssetHash $output)
            if ($actual -ceq $asset.sha256) { Say "$name SHA-256 校验通过"; return }
            Remove-Item -LiteralPath $output -Force
        }
        throw "$name 的 SHA-256 校验不通过（期望 $($asset.sha256)，实际 $actual）"
    }

    function Expand-Package($archive, $destination, $strip) {
        $null = [IO.Directory]::CreateDirectory($destination)
        # The Windows tar build can lose non-ASCII characters in command-line paths.
        $arguments = @('-xf', (Split-Path -Leaf $archive), '-C', (Split-Path -Leaf $destination))
        if ($strip) { $arguments += '--strip-components=1' }
        Push-Location -LiteralPath $stage
        try {
            & $tar @arguments
            if ($LASTEXITCODE -ne 0) { throw "解压失败（tar.exe 退出码 $LASTEXITCODE）" }
        } finally { Pop-Location }
    }

    function Find-Executable($directory, $name) {
        $found = @(Get-ChildItem -LiteralPath $directory -Recurse -File -Filter "$name.exe")
        if ($found.Count -ne 1) { throw "压缩包必须包含一个 $name.exe" }
        return $found[0].FullName
    }

    # Upgrades and rollbacks replace the app directory, so resolve the entry on every call.
    # Releases before the rename only ship vk.mjs.
    function Get-HifabuCli {
        $current = Join-Path $app 'packages/cli/src/hifabu.mjs'
        $legacy = Join-Path $app 'packages/cli/src/vk.mjs'
        if (!(Test-Path -LiteralPath $current) -and (Test-Path -LiteralPath $legacy)) { return $legacy }
        return $current
    }

    function Invoke-Hifabu {
        # Windows PowerShell turns redirected stderr into ErrorRecords for native commands.
        $ErrorActionPreference = 'Continue'
        $result = & $node --no-warnings (Get-HifabuCli) @args 2> $cliErrors
        if ($LASTEXITCODE -ne 0) {
            $detail = @($result) + @(Get-Content -LiteralPath $cliErrors -ErrorAction SilentlyContinue)
            throw "hifabu $($args -join ' ') 失败（退出码 $LASTEXITCODE）：$($detail -join ' ')"
        }
        return ($result -join "`n")
    }

    function Swap-Path($path, $source, $backup) {
        if (Test-Path -LiteralPath $path) { Move-Item -LiteralPath $path -Destination $backup }
        $swaps.Add(@{ Path = $path; Backup = $backup })
        if ($source) { Move-Item -LiteralPath $source -Destination $path }
    }

    function Test-PortFree($port) {
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
        $listener.ExclusiveAddressUse = $true
        try { $listener.Start(); return $true }
        catch [Net.Sockets.SocketException] { return $false }
        finally { $listener.Stop() }
    }

    function Wait-Today($address) {
        $until = [DateTime]::UtcNow.AddSeconds(30)
        do {
            try {
                $request = [Net.HttpWebRequest][Net.WebRequest]::Create("$address/today")
                $request.Proxy = $null
                $request.AllowAutoRedirect = $false
                $request.Timeout = 1500
                $response = $request.GetResponse()
                try { if ([int]$response.StatusCode -eq 200) { return } }
                finally { $response.Dispose() }
            } catch [Net.WebException] {}
            Start-Sleep -Milliseconds 500
        } while ([DateTime]::UtcNow -lt $until)
        throw "$address/today 没有返回 HTTP 200"
    }

    try {
        if ($env:OS -ne 'Windows_NT' -or
            "$env:PROCESSOR_ARCHITECTURE $env:PROCESSOR_ARCHITEW6432" -notmatch '\bAMD64\b' -or
            $PSVersionTable.PSVersion -lt [Version]'5.1') {
            throw '需要 Windows x64 和 PowerShell 5.1 或更高版本'
        }
        [Console]::OutputEncoding = $utf8
        if ([Console]::IsErrorRedirected) { $ProgressPreference = 'SilentlyContinue' }
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $systemDir = if ($env:PROCESSOR_ARCHITEW6432) { 'Sysnative' } else { 'System32' }
        $tar = Join-Path $env:SystemRoot "$systemDir/tar.exe"
        if (!(Test-Path -LiteralPath $tar)) { throw '找不到 Windows 自带的 tar.exe，请更新 Windows' }
        $aliases = @{
            HIFABU_HOME = 'VK_HOME'; HIFABU_PREFIX = 'VERSEKIT_PREFIX'; HIFABU_PORT = 'VERSEKIT_PORT'
            HIFABU_SERVICE_LABEL = 'VERSEKIT_SERVICE_LABEL'; HIFABU_SERVICE_MANAGER = 'VERSEKIT_SERVICE_MANAGER'
            HIFABU_APP_URL = 'VERSEKIT_APP_URL'; HIFABU_APP_SHA256 = 'VERSEKIT_APP_SHA256'
            HIFABU_OFFLINE = 'VERSEKIT_OFFLINE'; HIFABU_NO_OPEN = 'VERSEKIT_NO_OPEN'
            HIFABU_APP_COMMIT = 'VERSEKIT_APP_COMMIT'; HIFABU_UPDATE = 'VERSEKIT_UPDATE'
        }
        foreach ($name in $aliases.Keys) {
            $legacy = [Environment]::GetEnvironmentVariable($aliases[$name], 'Process')
            if (![Environment]::GetEnvironmentVariables('Process').Contains($name) -and $legacy) {
                Say "$($aliases[$name]) 已改名为 $name"
                Set-InstallEnv $name $legacy
            }
        }
        $userHome = if ($env:HIFABU_HOME) { $env:HIFABU_HOME } else { $env:USERPROFILE }
        $prefix = if ($env:HIFABU_PREFIX) { $env:HIFABU_PREFIX } else { Join-Path $env:USERPROFILE '.versekit' }
        $prefix = [IO.Path]::GetFullPath($prefix).TrimEnd('\', '/')
        if (!$prefix -or $prefix -eq [IO.Path]::GetPathRoot($prefix).TrimEnd('\', '/')) {
            throw '安装目录不能是磁盘根目录'
        }
        Set-InstallEnv 'HIFABU_PREFIX' $prefix
        Set-InstallEnv 'HIFABU_HOME' ([IO.Path]::GetFullPath($userHome))
        $bin = Join-Path $prefix 'bin'
        $app = Join-Path $prefix 'app'
        $previous = Join-Path $prefix 'app.prev'
        $nodeDir = Join-Path $prefix 'node'
        $node = Join-Path $nodeDir 'node.exe'
        $state = Join-Path $env:HIFABU_HOME '.local/state/versekit'
        $metaFile = Join-Path $state 'service.json'
        $buildFile = Join-Path $app '.versekit-build.json'
        $stageName = [Guid]::NewGuid().ToString('N')
        $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $prefix))
        $hasher = [Security.Cryptography.SHA256]::Create()
        try { $lockName = [BitConverter]::ToString($hasher.ComputeHash($utf8.GetBytes($prefix.ToUpperInvariant()))) }
        finally { $hasher.Dispose() }
        $lock = [Threading.Mutex]::new($false, "Local\HifabuInstall-$lockName")
        try { $lockAcquired = $lock.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $lockAcquired = $true }
        if (!$lockAcquired) { throw "另一个安装器正在使用 $prefix，请等它结束" }
        $stage = "$prefix.install-$stageName"
        $null = New-Item -ItemType Directory -Path $stage
        $cliErrors = Join-Path $stage 'cli-stderr.txt'
        if (Test-Path -LiteralPath $buildFile) {
            $oldBuild = Get-Content -LiteralPath $buildFile -Raw -Encoding UTF8 | ConvertFrom-Json
        }
        if (Test-Path -LiteralPath $metaFile) {
            $oldService = Get-Content -LiteralPath $metaFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if (!(Test-Path -LiteralPath (Get-HifabuCli)) -or !(Test-Path -LiteralPath $node)) {
                throw "数据目录已登记后台服务，但 $prefix 中找不到原程序"
            }
            if (!$env:HIFABU_SERVICE_LABEL) { Set-InstallEnv 'HIFABU_SERVICE_LABEL' $oldService.label }
            if (!$env:HIFABU_SERVICE_MANAGER) { Set-InstallEnv 'HIFABU_SERVICE_MANAGER' $oldService.manager }
            if (![Environment]::GetEnvironmentVariables('Process').Contains('HIFABU_OFFLINE') -and $oldService.offline) { Set-InstallEnv 'HIFABU_OFFLINE' '1' }
        }

        $step = '读取锁定清单'
        $remedy = '请重新下载正式版安装脚本，仍失败请联系发布方'
        $manifest = $manifestText | ConvertFrom-Json
        $versionPattern = '^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$'
        if ($manifest.schema -cne 'hifabu.release/1' -or $manifest.version -cnotmatch $versionPattern -or
            $manifest.commit -cnotmatch '^[0-9a-f]{40}$' -or $manifest.node.version -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+$') {
            throw '发版清单格式无效'
        }
        if (($env:HIFABU_APP_SHA256 -and $env:HIFABU_APP_SHA256 -cne $manifest.app.sha256) -or
            ($env:HIFABU_APP_COMMIT -and $env:HIFABU_APP_COMMIT -cne $manifest.commit)) {
            throw '程序覆盖设置与锁定清单不符'
        }
        $wantPort = if ($env:HIFABU_PORT) { $env:HIFABU_PORT } elseif ($oldService) { $oldService.port } else { 8787 }
        if ("$wantPort" -notmatch '^[0-9]{1,5}$' -or [int]$wantPort -lt 1 -or [int]$wantPort -gt 65535) {
            throw 'HIFABU_PORT 必须是 1 到 65535 的整数'
        }
        $wantPort = [int]$wantPort

        $step = '下载与校验 Node'
        $remedy = '请检查网络、磁盘空间，再运行安装命令'
        $nodeArchive = Join-Path $stage "node-$($manifest.node.version)-win-x64.zip"
        Save-Asset $manifest.node.files.'win32-x64' $nodeArchive "Node $($manifest.node.version)"
        $step = '解压 Node'
        Say '正在解压 Node'
        Expand-Package $nodeArchive (Join-Path $stage 'node-files') $false
        # Node's official ZIP nests node.exe inside node-v<version>-win-x64.
        $nodeExe = Find-Executable (Join-Path $stage 'node-files') 'node'
        $nodeVersion = & $nodeExe -v
        if ($LASTEXITCODE -ne 0 -or $nodeVersion -cne $manifest.node.version) {
            throw '安装包中的 node.exe 版本不符或无法运行'
        }

        $componentFiles = @{}
        foreach ($name in @('biliup', 'lark-cli')) {
            $component = $manifest.components.$name
            if ($component.missing.'win32-x64') {
                Say "$name 在 Windows 上暂不可用，已跳过"
                continue
            }
            # Install biliup on Windows when available. Keep lark-cli opt-in.
            if ($name -eq 'lark-cli' -and !(Test-Path -LiteralPath (Join-Path $bin "$name.exe"))) { continue }
            $step = "下载与校验 $name"
            $archive = Join-Path $stage "$name.zip"
            Save-Asset $component.files.'win32-x64' $archive $name
            $step = "解压 $name"
            Say "正在解压 $name"
            $directory = Join-Path $stage "$name-files"
            Expand-Package $archive $directory $false
            $componentFiles[$name] = Find-Executable $directory $name
        }

        $step = '下载与校验 Hifabu'
        $appArchive = Join-Path $stage 'app.tar.gz'
        Save-Asset $manifest.app $appArchive "Hifabu $($manifest.version)" $env:HIFABU_APP_URL
        $step = '解压 Hifabu'
        Say '正在解压 Hifabu'
        $appStage = Join-Path $stage 'app'
        Expand-Package $appArchive $appStage $true
        $package = Get-Content -LiteralPath (Join-Path $appStage 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($package.version -cne $manifest.version -or
            !(Test-Path -LiteralPath (Join-Path $appStage 'packages/cli/src/hifabu.mjs')) -or
            !(Test-Path -LiteralPath (Join-Path $appStage 'packages/cli/src/vk.mjs'))) {
            throw '程序包版本与锁定清单不符，或缺少 Hifabu CLI'
        }
        [IO.File]::WriteAllText((Join-Path $appStage 'release-manifest.json'), $manifestText + "`n", $utf8)
        $build = @{ commit = $manifest.commit; version = $manifest.version; release = $manifest.version
                    installed_at = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ') }
        [IO.File]::WriteAllText((Join-Path $appStage '.versekit-build.json'), ($build | ConvertTo-Json) + "`n", $utf8)

        if ($oldService) {
            $step = '停止旧服务'
            $remedy = '请用 hifabu service status 检查旧服务后重试'
            Say '正在停止旧服务'
            $wasRunning = (Invoke-Hifabu service status | ConvertFrom-Json).running
            $oldStopped = $true
            $stopped = Invoke-Hifabu service stop | ConvertFrom-Json
            if ($stopped.running -or $stopped.reachable) { throw '旧服务仍在运行' }
        }

        $step = '安装程序文件'
        $remedy = '请关闭占用安装目录的应用并检查写权限，再运行安装命令'
        Say '正在安装程序文件'
        $prefixCreated = !(Test-Path -LiteralPath $prefix)
        $binCreated = !(Test-Path -LiteralPath $bin)
        $null = [IO.Directory]::CreateDirectory($bin)
        # The automatic updater may still be using the installed node.exe.
        if (!(Test-Path -LiteralPath $node) -or
            (Get-AssetHash $node) -ne (Get-AssetHash $nodeExe)) {
            Swap-Path $nodeDir (Split-Path -Parent $nodeExe) (Join-Path $stage 'old-node')
        }
        Swap-Path $previous $null (Join-Path $stage 'older-app')
        Swap-Path $app $appStage (Join-Path $stage 'old-app')
        foreach ($name in $componentFiles.Keys) {
            Swap-Path (Join-Path $bin "$name.exe") $componentFiles[$name] (Join-Path $stage "old-$name.exe")
        }
        # An older updater rolls back without rewriting this file, and older apps only ship vk.mjs.
        # cmd.exe resumes a batch file by byte offset. "hifabu update" may still be running the
        # previous launcher, whose exit line starts at byte 122 (126 with CRLF), so an exit line
        # has to cover both offsets here. CRLF keeps goto labels reliable.
        $launcher = @'
@echo off
if exist "%~dp0..\app\packages\cli\src\hifabu.mjs" goto current
goto legacy
rem Keep byte 122 on exit......
    exit /b %ERRORLEVEL%
:current
setlocal
set "PATH=%~dp0;%PATH%"
"%~dp0..\node\node.exe" --no-warnings "%~dp0..\app\packages\cli\src\hifabu.mjs" %*
exit /b %ERRORLEVEL%
:legacy
setlocal
set "PATH=%~dp0;%PATH%"
"%~dp0..\node\node.exe" --no-warnings "%~dp0..\app\packages\cli\src\vk.mjs" %*
exit /b %ERRORLEVEL%
'@
        $launcher = $launcher -replace "`r?`n", "`r`n"
        foreach ($name in @('hifabu', 'vk')) {
            $wrapper = Join-Path $stage "$name.cmd"
            [IO.File]::WriteAllText($wrapper, $launcher, [Text.Encoding]::ASCII)
            Swap-Path (Join-Path $bin "$name.cmd") $wrapper (Join-Path $stage "old-$name.cmd")
        }
        $env:Path = "$bin;$env:Path"

        $step = '初始化'
        $remedy = '请检查数据目录的磁盘空间和写权限，然后重试'
        Say '正在初始化数据库（hifabu init）'
        $null = Invoke-Hifabu init --human

        $step = '选择端口'
        $remedy = '请用 HIFABU_PORT 指定空闲端口后重试'
        $port = $wantPort
        while ($port -le [Math]::Min($wantPort + 30, 65535) -and !(Test-PortFree $port)) { $port++ }
        if ($port -gt [Math]::Min($wantPort + 30, 65535)) { throw "端口 $wantPort 附近没有空闲端口" }
        if ($port -ne $wantPort) { Say "端口 $wantPort 被占用，改用 $port" }
        $address = "http://127.0.0.1:$port"

        $step = '注册后台服务'
        $remedy = "请查看 $state\vk.log 和 Windows 任务计划程序后重试"
        $label = if ($env:HIFABU_SERVICE_LABEL) { $env:HIFABU_SERVICE_LABEL } else { 'com.hifabu.daemon' }
        Say "正在注册并启动后台服务 $label（端口 $port），用于运行控制台、处理排期和采集发布数据"
        Say "服务日志 $state\vk.log"
        $null = [IO.Directory]::CreateDirectory($state)
        $installMarker = Join-Path $state 'install.in-progress'
        [IO.File]::WriteAllText($installMarker, [string]$PID, $utf8)
        $serviceTouched = $true
        $installArgs = @('service', 'install', '--port', "$port", '--human')
        if ($env:HIFABU_OFFLINE -eq '1') { $installArgs += '--offline' }
        Say (Invoke-Hifabu @installArgs)
        $step = '等待控制台'
        Say '正在等待控制台（最多 30 秒）'
        Wait-Today $address

        if ($env:HIFABU_NO_OPEN -ne '1' -and $env:HIFABU_UPDATE -ne '1') {
            $step = '打开控制台允许页'
            $remedy = '请检查 Windows 的默认浏览器设置后重试'
            Say '正在打开控制台允许页'
            Start-Process $address
        }
        if ($env:HIFABU_UPDATE -eq '1' -and (Test-Path -LiteralPath (Join-Path $stage 'old-app'))) {
            Move-Item -LiteralPath (Join-Path $stage 'old-app') -Destination $previous
        }
        if ($oldBuild) {
            if ($oldBuild.commit -eq $manifest.commit) {
                Say "已重新安装 $($manifest.version)（数据、配置、凭证和登录保留）"
            } else { Say "已升级 $($oldBuild.version) → $($manifest.version)（数据、配置、凭证和登录保留）" }
        } else { Say "已安装 $($manifest.version)" }
        Say '新开的终端里可以直接用 hifabu；日常管理：hifabu service status | restart | stop | uninstall'
        [Console]::WriteLine("装好了，控制台地址 $address，终端可以关了")
        $success = $true
    } catch {
        $reason = $_.Exception.Message
        [Console]::Error.WriteLine("安装失败 [install_failed]：$step`n原因：$reason`n怎么办：$remedy")
        try {
            if ($serviceTouched) { $null = Invoke-Hifabu service uninstall --service-only }
            for ($i = $swaps.Count - 1; $i -ge 0; $i--) {
                $entry = $swaps[$i]
                if (Test-Path -LiteralPath $entry.Path) { Remove-Item -LiteralPath $entry.Path -Force -Recurse }
                if (Test-Path -LiteralPath $entry.Backup) {
                    Move-Item -LiteralPath $entry.Backup -Destination $entry.Path
                }
            }
            if ($oldStopped) {
                if ($serviceTouched) {
                    Set-InstallEnv 'HIFABU_SERVICE_LABEL' $oldService.label
                    Set-InstallEnv 'HIFABU_SERVICE_MANAGER' $oldService.manager
                    Set-InstallEnv 'HIFABU_OFFLINE' $(if ($oldService.offline) { '1' } else { $null })
                    $null = Invoke-Hifabu service install --port "$($oldService.port)"
                }
                if ($wasRunning -and !$serviceTouched) { $null = Invoke-Hifabu service start }
                if (!$wasRunning -and $serviceTouched) { $null = Invoke-Hifabu service stop }
                Say '已恢复升级前的后台服务'
            }
            if ($binCreated) { [IO.Directory]::Delete($bin) }
            if ($prefixCreated) { [IO.Directory]::Delete($prefix) }
        } catch {
            $keepBackup = $true
            [Console]::Error.WriteLine("未能恢复升级前的后台服务：$($_.Exception.Message)；备份保留在 $stage")
        }
        if ($oldBuild -and $env:HIFABU_UPDATE -ne '1' -and !$keepBackup) {
            $step = '记录升级失败'
            Set-InstallEnv 'HIFABU_INSTALL_FAILURE_REASON' $reason
            $eventCode = @'
const {pathToFileURL} = require("node:url");
import(pathToFileURL(process.argv[2])).then(({emit}) => {
  const reason = process.env.HIFABU_INSTALL_FAILURE_REASON;
  emit({type: "update.failed", severity: "warn", payload: {error_code: "install_update_failed", reason, message: "Install upgrade failed: " + reason}});
});
'@
            try {
                $eventScript = Join-Path $stage 'emit-failure.cjs'
                [IO.File]::WriteAllText($eventScript, $eventCode, $utf8)
                & $node --no-warnings $eventScript (Join-Path $app 'packages/core/src/index.mjs')
                if ($LASTEXITCODE -ne 0) { throw "Node 退出码 $LASTEXITCODE" }
            } catch { [Console]::Error.WriteLine("写入升级失败事件失败：$($_.Exception.Message)") }
        }
    } finally {
        foreach ($name in $savedEnv.Keys) {
            [Environment]::SetEnvironmentVariable($name, $savedEnv[$name], 'Process')
        }
        if (!$success) { $env:Path = $oldPath }
        if ($stage -and !$keepBackup) {
            try { Remove-Item -LiteralPath $stage -Recurse -Force }
            catch { Write-Warning "请手动清理安装暂存目录 $stage：$($_.Exception.Message)" }
        }
        if ($installMarker) {
            try { [IO.File]::Delete($installMarker) }
            catch { Write-Warning "请手动清理安装标记：$($_.Exception.Message)" }
        }
        if ($lockAcquired) { $lock.ReleaseMutex() }
        if ($lock) { $lock.Dispose() }
        [Console]::OutputEncoding = $oldEncoding
        [Net.ServicePointManager]::SecurityProtocol = $oldTls
    }
    if (!$success) { exit 1 }
}
