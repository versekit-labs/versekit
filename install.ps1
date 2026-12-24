# Windows entry point. The versioned installer contains the locked asset manifest.
& {
    $ErrorActionPreference = 'Stop'
    $savedTls = [Net.ServicePointManager]::SecurityProtocol
    $savedEncoding = [Console]::OutputEncoding
    # JSON escapes keep this entry point ASCII for both irm and PowerShell 5.1 -File.
    $messages = @'
{
  "invalidSource": "\u6d4b\u8bd5\u4e0b\u8f7d\u6e90\u5fc5\u987b\u662f\u672c\u673a HTTP \u6216\u6587\u4ef6\u76ee\u5f55",
  "testOnly": "\u4ec5\u79bb\u7ebf\u6d4b\u8bd5\u53ef\u8bbe\u7f6e HIFABU_DOWNLOAD_URL",
  "offline": "\u79bb\u7ebf\u6a21\u5f0f\u53ea\u80fd\u4ece\u672c\u673a\u6d4b\u8bd5\u6e90\u4e0b\u8f7d",
  "downloading": "\u203a \u6b63\u5728\u4e0b\u8f7d {0}",
  "invalidPointer": "latest.json \u7684\u7248\u672c\u6307\u9488\u65e0\u6548",
  "missingHash": "SHA256SUMS \u7f3a\u5c11 {0} \u7684\u552f\u4e00\u6821\u9a8c\u503c",
  "badHash": "{0} \u7684 SHA-256 \u6821\u9a8c\u4e0d\u901a\u8fc7",
  "manifestMismatch": "SHA256SUMS \u4e2d manifest.json \u7684 SHA-256 \u4e0e latest.json \u4e0d\u7b26",
  "failure": "\u5b89\u88c5\u5931\u8d25 [install_failed]\uff1a\u4e0b\u8f7d\u6216\u6821\u9a8c\u6b63\u5f0f\u7248\u5b89\u88c5\u5668\n\u539f\u56e0\uff1a{0}\n\u600e\u4e48\u529e\uff1a\u8bf7\u68c0\u67e5\u7f51\u7edc\u5e76\u91cd\u65b0\u8fd0\u884c\u5b89\u88c5\u547d\u4ee4\uff0c\u6301\u7eed\u5931\u8d25\u8bf7\u8054\u7cfb\u53d1\u5e03\u65b9"
}
'@ | ConvertFrom-Json
    $scratch = $null
    $scriptText = $null
    try {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        [Net.ServicePointManager]::SecurityProtocol = $savedTls -bor [Net.SecurityProtocolType]::Tls12
        if ([Console]::IsErrorRedirected) { $ProgressPreference = 'SilentlyContinue' }
        $base = [Uri]'https://hifabu.com/download/'
        if ($env:HIFABU_INSTALL_TEST -eq '1') {
            $base = [Uri]($env:HIFABU_DOWNLOAD_URL.TrimEnd('/') + '/')
            if (!$base.IsAbsoluteUri -or $base.UserInfo -or $base.Query -or $base.Fragment -or
                !($base.IsFile -or ($base.Scheme -eq 'http' -and $base.Host -eq '127.0.0.1'))) {
                throw $messages.invalidSource
            }
        } elseif ($env:HIFABU_DOWNLOAD_URL) {
            throw $messages.testOnly
        }
        if (($env:HIFABU_OFFLINE -eq '1' -or $env:VERSEKIT_OFFLINE -eq '1') -and $base.Scheme -eq 'https') {
            throw $messages.offline
        }
        $scratch = Join-Path ([IO.Path]::GetTempPath()) ("hifabu-download-" + [Guid]::NewGuid().ToString('N'))
        $null = New-Item -ItemType Directory -Path $scratch
        function Save-ReleaseFile($relative, $name) {
            $url = [Uri]::new($base, $relative)
            $destination = Join-Path $scratch $name
            [Console]::WriteLine($messages.downloading -f $relative)
            if ($url.IsFile) { Copy-Item -LiteralPath $url.LocalPath -Destination $destination }
            else { Invoke-WebRequest -Uri $url -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -OutFile $destination }
            return $destination
        }

        $latestFile = Save-ReleaseFile 'latest.json' 'latest.json'
        $latest = Get-Content -LiteralPath $latestFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $release = $latest.version
        if ($release -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$' -or
            $latest.manifest -cne "$release/manifest.json" -or $latest.sha256 -cnotmatch '^[0-9a-f]{64}$') {
            throw $messages.invalidPointer
        }
        $sumsFile = Save-ReleaseFile "$release/SHA256SUMS" 'SHA256SUMS'
        $sums = Get-Content -LiteralPath $sumsFile -Encoding ASCII
        function Get-ReleaseHash($name) {
            $pattern = '^([0-9a-f]{64})\s+' + [Regex]::Escape($name) + '$'
            $entries = @($sums | Where-Object { $_ -cmatch $pattern })
            if ($entries.Count -ne 1) { throw ($messages.missingHash -f $name) }
            return [Regex]::Match($entries[0], $pattern).Groups[1].Value
        }
        function Assert-ReleaseHash($file, $expected) {
            $hasher = [Security.Cryptography.SHA256]::Create()
            $stream = [IO.File]::OpenRead($file)
            try {
                $actual = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
                if ($actual -cne $expected) { throw ($messages.badHash -f [IO.Path]::GetFileName($file)) }
            } finally {
                $stream.Dispose()
                $hasher.Dispose()
            }
        }
        if ((Get-ReleaseHash 'manifest.json') -cne $latest.sha256) {
            throw $messages.manifestMismatch
        }
        $manifestFile = Save-ReleaseFile $latest.manifest 'manifest.json'
        Assert-ReleaseHash $manifestFile $latest.sha256
        $installer = Save-ReleaseFile "$release/install.ps1" 'install.ps1'
        Assert-ReleaseHash $installer (Get-ReleaseHash 'install.ps1')
        $scriptText = Get-Content -LiteralPath $installer -Raw -Encoding UTF8
    } catch {
        [Console]::Error.WriteLine($messages.failure -f $_.Exception.Message)
    } finally {
        if ($scratch) { Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue }
        [Net.ServicePointManager]::SecurityProtocol = $savedTls
        [Console]::OutputEncoding = $savedEncoding
    }
    if (!$scriptText) { exit 1 }
    & ([ScriptBlock]::Create($scriptText))
}
