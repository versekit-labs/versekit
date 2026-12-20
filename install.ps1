# Windows entry point. The versioned installer contains the locked asset manifest.
& {
    $ErrorActionPreference = 'Stop'
    $savedTls = [Net.ServicePointManager]::SecurityProtocol
    $scratch = $null
    $scriptText = $null
    try {
        [Net.ServicePointManager]::SecurityProtocol = $savedTls -bor [Net.SecurityProtocolType]::Tls12
        if ([Console]::IsErrorRedirected) { $ProgressPreference = 'SilentlyContinue' }
        $base = [Uri]'https://hifabu.com/download/'
        if ($env:HIFABU_INSTALL_TEST -eq '1') {
            $base = [Uri]($env:HIFABU_DOWNLOAD_URL.TrimEnd('/') + '/')
            if (!$base.IsAbsoluteUri -or $base.UserInfo -or $base.Query -or $base.Fragment -or
                !($base.IsFile -or ($base.Scheme -eq 'http' -and $base.Host -eq '127.0.0.1'))) {
                throw '测试下载源必须是本机 HTTP 或文件目录'
            }
        } elseif ($env:HIFABU_DOWNLOAD_URL) {
            throw '仅离线测试可设置 HIFABU_DOWNLOAD_URL'
        }
        if (($env:HIFABU_OFFLINE -eq '1' -or $env:VERSEKIT_OFFLINE -eq '1') -and $base.Scheme -eq 'https') {
            throw '离线模式只能从本机测试源下载'
        }
        $scratch = Join-Path ([IO.Path]::GetTempPath()) ("hifabu-download-" + [Guid]::NewGuid().ToString('N'))
        $null = New-Item -ItemType Directory -Path $scratch
        function Save-ReleaseFile($relative, $name) {
            $url = [Uri]::new($base, $relative)
            $destination = Join-Path $scratch $name
            [Console]::WriteLine("› 正在下载 $relative")
            if ($url.IsFile) { Copy-Item -LiteralPath $url.LocalPath -Destination $destination }
            else { Invoke-WebRequest -Uri $url -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -OutFile $destination }
            return $destination
        }

        $latestFile = Save-ReleaseFile 'latest.json' 'latest.json'
        $latest = Get-Content -LiteralPath $latestFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $release = $latest.version
        if ($release -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$' -or
            $latest.manifest -cne "$release/manifest.json" -or $latest.sha256 -cnotmatch '^[0-9a-f]{64}$') {
            throw 'latest.json 的版本指针无效'
        }
        $sumsFile = Save-ReleaseFile "$release/SHA256SUMS" 'SHA256SUMS'
        $sums = Get-Content -LiteralPath $sumsFile -Encoding ASCII
        function Get-ReleaseHash($name) {
            $pattern = '^([0-9a-f]{64})\s+' + [Regex]::Escape($name) + '$'
            $entries = @($sums | Where-Object { $_ -cmatch $pattern })
            if ($entries.Count -ne 1) { throw "SHA256SUMS 缺少 $name 的唯一校验值" }
            return [Regex]::Match($entries[0], $pattern).Groups[1].Value
        }
        function Assert-ReleaseHash($file, $expected) {
            $hasher = [Security.Cryptography.SHA256]::Create()
            $stream = [IO.File]::OpenRead($file)
            try {
                $actual = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
                if ($actual -cne $expected) { throw "$([IO.Path]::GetFileName($file)) 的 SHA-256 校验不通过" }
            } finally {
                $stream.Dispose()
                $hasher.Dispose()
            }
        }
        if ((Get-ReleaseHash 'manifest.json') -cne $latest.sha256) {
            throw 'SHA256SUMS 中 manifest.json 的 SHA-256 与 latest.json 不符'
        }
        $manifestFile = Save-ReleaseFile $latest.manifest 'manifest.json'
        Assert-ReleaseHash $manifestFile $latest.sha256
        $installer = Save-ReleaseFile "$release/install.ps1" 'install.ps1'
        Assert-ReleaseHash $installer (Get-ReleaseHash 'install.ps1')
        $scriptText = Get-Content -LiteralPath $installer -Raw -Encoding UTF8
    } catch {
        [Console]::Error.WriteLine("安装失败 [install_failed]：下载或校验正式版安装器`n原因：$($_.Exception.Message)`n怎么办：请检查网络并重新运行安装命令，持续失败请联系发布方")
    } finally {
        if ($scratch) { Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue }
        [Net.ServicePointManager]::SecurityProtocol = $savedTls
    }
    if (!$scriptText) { exit 1 }
    & ([ScriptBlock]::Create($scriptText))
}
