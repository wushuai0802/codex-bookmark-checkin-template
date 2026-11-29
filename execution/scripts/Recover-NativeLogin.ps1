[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Origin,
    [string]$LoginUrl,
    [string]$UserDataDirOverride,
    [ValidateSet('Login','ReadOnly','Checkin')][string]$Mode='Login'
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
try { [Console]::OutputEncoding = $utf8NoBom } catch {}
$OutputEncoding = $utf8NoBom

function Invoke-PiggoLoginProcess {
    param([string]$Node, [string]$Script, [int]$Port, [string]$SiteOrigin, [string]$Profile,
        [string]$LoginMode, [int]$TimeoutMs = 240000)
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $Node
    # These are validated local paths, a numeric port and fixed mode/origin.
    # Quote trailing backslashes correctly for Windows' argv parser (PS 5.1).
    $quoted = @($Script, [string]$Port, $SiteOrigin, $Profile, $LoginMode) | ForEach-Object {
        if ($_ -match '"') { throw 'Native helper argument rejected.' }
        '"' + ($_ -replace '(\\+)$', '$1$1') + '"'
    }
    $start.Arguments = $quoted -join ' '
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $start.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
    $child = New-Object System.Diagnostics.Process
    $child.StartInfo = $start
    $started = $false
    try {
        [void]$child.Start()
        $started = $true
        # Drain both pipes concurrently; either one can fill before exit.
        $stdout = $child.StandardOutput.ReadToEndAsync()
        $stderr = $child.StandardError.ReadToEndAsync()
        $exited = $child.WaitForExit($TimeoutMs)
        if (-not $exited) {
            $child.Kill()
            [void]$child.WaitForExit(5000)
        }
        $stdoutReady = $stdout.Wait(5000)
        $stdoutText = if ($stdoutReady) { [string]$stdout.Result } else { '' }
        if ($stdoutReady) { Write-Output $stdoutText }
        # Retain the original stdout protocol. Raw helper errors are not diagnostics.
        [void]$stderr.Wait(5000)
        $exitCode = if ($exited) { [int]$child.ExitCode } else { -1 }
        $hasJson = $false
        if ($stdoutReady -and -not [string]::IsNullOrWhiteSpace($stdoutText)) {
            foreach ($line in @($stdoutText -split "\r?\n")) {
                $trimmed = $line.Trim()
                if (-not ($trimmed.StartsWith('{') -and $trimmed.EndsWith('}'))) { continue }
                try {
                    $parsed = $trimmed | ConvertFrom-Json -ErrorAction Stop
                    if ($null -ne $parsed -and $parsed -isnot [System.Array] -and -not [string]::IsNullOrWhiteSpace([string]$parsed.status)) {
                        $hasJson = $true
                        break
                    }
                } catch {}
            }
        }
        if (-not $exited) {
            if (-not $hasJson) {
                Write-Output ([pscustomobject]@{ origin = $SiteOrigin; status = 'timeout'; helperStage = 'piggo_helper_timeout'; helperExitCode = $exitCode } | ConvertTo-Json -Compress)
            }
            throw 'PigGo native login helper timed out.'
        }
        if ($exitCode -ne 0) {
            if (-not $hasJson) {
                $stage = if (-not $stdoutReady) { 'piggo_stdout_timeout' } else { 'piggo_helper_nonzero' }
                Write-Output ([pscustomobject]@{ origin = $SiteOrigin; status = 'failed'; helperStage = $stage; helperExitCode = $exitCode } | ConvertTo-Json -Compress)
            }
            throw 'PigGo native login helper did not complete.'
        }
        if (-not $stdoutReady -or -not $hasJson) {
            $stage = if (-not $stdoutReady) { 'piggo_stdout_timeout' } else { 'piggo_stdout_empty' }
            Write-Output ([pscustomobject]@{ origin = $SiteOrigin; status = 'failed'; helperStage = $stage; helperExitCode = 0 } | ConvertTo-Json -Compress)
            throw 'PigGo native login helper returned no structured result.'
        }
    }
    finally {
        if ($started -and -not $child.HasExited) { $child.Kill(); [void]$child.WaitForExit(5000) }
        $child.Dispose()
    }
}

$root = Split-Path -Parent $PSScriptRoot
$config = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
. (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
. (Join-Path $PSScriptRoot 'Native-ChromeDebug.ps1')
$node = Resolve-CheckinNode $config
$originUri = [uri]$Origin
if ($originUri.Scheme -ne 'https' -or -not $originUri.Host) { throw '原生登录恢复来源无效。' }
$targetUrl = if ($LoginUrl) { [uri]$LoginUrl } else { [uri]::new($originUri, '/login') }
if ($originUri.GetLeftPart([System.UriPartial]::Authority) -ceq 'https://piggo.me') {
    if ($Mode -ceq 'Checkin') { throw 'PigGo attendance requires the guarded calendar runner.' }
    $targetUrl = [uri]::new($originUri, $(if ($Mode -ceq 'ReadOnly') { '/calendar' } else { '/login' }))
}
if ($targetUrl.GetLeftPart([System.UriPartial]::Authority) -ne $originUri.GetLeftPart([System.UriPartial]::Authority)) {
    throw '原生登录恢复地址不属于目标站点。'
}

$allowedDataRoot = [System.IO.Path]::GetFullPath((Join-Path $root 'data'))
$allowedDataPrefix = $allowedDataRoot.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
$profilePath = [System.IO.Path]::GetFullPath($(if ($UserDataDirOverride) { $UserDataDirOverride } else { [string]$config.automationUserDataDir }))
if (-not $profilePath.StartsWith($allowedDataPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "机器人 Chrome 目录必须位于 $allowedDataRoot"
}
$originValue = $originUri.GetLeftPart([System.UriPartial]::Authority)
if ($Mode -cne 'Login') {
    if ($originValue -cne 'https://www.uhddolby.com' -and $originValue -cne 'https://piggo.me') { throw '原生只读或签到模式未审阅。' }
    if ($originValue -ceq 'https://www.uhddolby.com') { $targetUrl = [uri]::new($originUri, '/index.php') }
}
$hasDailyOpenRule = ($null -ne $config.ptReadOnlyPolicies -and
    $null -ne $config.ptReadOnlyPolicies.PSObject.Properties[$originValue] -and
    $null -ne $config.ptReadOnlyPolicies.PSObject.Properties[$originValue].Value -and
    $null -ne $config.ptReadOnlyPolicies.PSObject.Properties[$originValue].Value.dailyOpenLimit) -or
    (Test-Path -LiteralPath (Join-Path $root 'data\native-pt-opens.json') -PathType Leaf)
if ($hasDailyOpenRule) {
    $preGateRaw = @(& $node (Join-Path $root 'src\pt-daily-open-limit.mjs') '--check' '--origin' $originValue)
    $preGateExit = $LASTEXITCODE
    $preGateResult = $null
    try { $preGateResult = ($preGateRaw | Select-Object -Last 1) | ConvertFrom-Json -ErrorAction Stop } catch {}
    if ($preGateExit -ne 0 -or $null -eq $preGateResult -or $preGateResult.allowed -ne $true) {
        $blockedDecision = if ($null -ne $preGateResult -and $null -ne $preGateResult.decision) { $preGateResult.decision } else {
            [pscustomobject]@{ status = 'deferred'; failureCode = 'daily_open_limit'; submissionAttempted = $false; retryable = $false; retryExhaustedForDay = $true }
        }
        Write-Output ([pscustomobject]@{
            origin = $originValue; handled = $true; status = [string]$blockedDecision.status;
            failureCode = [string]$blockedDecision.failureCode; submissionAttempted = $false; retryable = $false;
            retryExhaustedForDay = ($blockedDecision.retryExhaustedForDay -eq $true);
            nextEligibleAt = $blockedDecision.nextEligibleAt; reason = $blockedDecision.reason
        } | ConvertTo-Json -Compress)
        throw '每日打开次数已达上限或受限于必读公告，已停止启动浏览器。'
    }
}

function Test-ChromeProcessUsesProfile {
    param([string]$CommandLine, [string]$ProfilePath)
    if ([string]::IsNullOrWhiteSpace($CommandLine) -or [string]::IsNullOrWhiteSpace($ProfilePath)) { return $false }
    $normalized = $ProfilePath.TrimEnd('\', '/')
    if ($CommandLine.Trim().Trim('"').TrimEnd('\', '/') -ieq $normalized) { return $true }
    $escaped = [regex]::Escape($normalized)
    return $CommandLine -match "(?i)(?:^|\s)--user-data-dir=(?:`"$escaped[\\/]?`"|$escaped[\\/]?(?=\s|$))"
}

$existing = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { Test-ChromeProcessUsesProfile $_.CommandLine $profilePath })
if ($existing.Count -gt 0) { throw '机器人专用 Chrome 正被占用，无法恢复登录。' }
$previousOpenId = $env:CHECKIN_PT_OPEN_ID
$openIdSet = $false
try {
    if ($hasDailyOpenRule) {
        $openLimitRaw = @(& $node (Join-Path $root 'src\pt-daily-open-limit.mjs') '--acquire' '--origin' $originValue '--source' 'recover_native_login')
        $openLimitExit = $LASTEXITCODE
        $openLimitResult = $null
        try { $openLimitResult = ($openLimitRaw | Select-Object -Last 1) | ConvertFrom-Json -ErrorAction Stop } catch {}
        if ($openLimitExit -ne 0 -or $null -eq $openLimitResult -or $openLimitResult.allowed -ne $true) {
            $blockedDecision = if ($null -ne $openLimitResult -and $null -ne $openLimitResult.decision) { $openLimitResult.decision } else {
                [pscustomobject]@{ status = 'deferred'; failureCode = 'daily_open_limit'; submissionAttempted = $false; retryable = $false; retryExhaustedForDay = $true }
            }
            $blockedEnvelope = [pscustomobject]@{
                origin = $originValue
                handled = $true
                status = [string]$blockedDecision.status
                failureCode = [string]$blockedDecision.failureCode
                submissionAttempted = $false
                retryable = $false
                retryExhaustedForDay = ($blockedDecision.retryExhaustedForDay -eq $true)
                nextEligibleAt = $blockedDecision.nextEligibleAt
                reason = $blockedDecision.reason
            }
            Write-Output ($blockedEnvelope | ConvertTo-Json -Compress)
            throw '每日打开次数已达上限或受限于必读公告，已停止启动浏览器。'
        }
        if ($openLimitResult.openId) {
            $env:CHECKIN_PT_OPEN_ID = [string]$openLimitResult.openId
            $openIdSet = $true
        }
    }
    # Chrome stores synced/account passwords in "Login Data For Account".
    # Keeping --disable-sync on this native recovery window prevents that store
    # from participating in autofill even though the encrypted row is present.
    # EnablePasswordManager only removes that launch restriction; the helper
    # still never reads or prints the saved username/password.
    [void](Reset-NativeChromeDebugPort $profilePath)
    $debugPort = Get-NativeChromeDebugPort
    & (Join-Path $PSScriptRoot 'Open-PlainLoginChrome.ps1') -Offscreen -EnablePasswordManager:($originValue -cne 'https://piggo.me') -DeferPiggoNavigation:($originValue -ceq 'https://piggo.me') -RemoteDebuggingPort $debugPort -Urls @($targetUrl.AbsoluteUri) -UserDataDirOverride $profilePath
    $debugPort = Wait-NativeChromeDebugPort $profilePath $debugPort 25
    $loginSucceeded = $false
    if ($originValue -ceq 'https://piggo.me') {
        Invoke-PiggoLoginProcess -Node $node -Script (Join-Path $root 'src\native-login.mjs') -Port $debugPort -SiteOrigin $originValue -Profile $profilePath -LoginMode $Mode
        $loginSucceeded = $true
    }
    elseif ($Mode -cne 'Login') {
        & $node (Join-Path $root 'src\native-login.mjs') $debugPort $originValue $profilePath $Mode
        if ($LASTEXITCODE -ne 0) { throw '原生 HDDolby 回读未完成。' }
        $loginSucceeded = $true
    }
    for ($loginAttempt = 1; $loginAttempt -le 3 -and -not $loginSucceeded; $loginAttempt++) {
        $nativeLoginOutput = @(& $node (Join-Path $root 'src\native-login.mjs') $debugPort $originValue $profilePath)
        $nativeLoginExitCode = $LASTEXITCODE
        $nativeLoginOutput | Write-Output
        $loginSucceeded = $nativeLoginExitCode -eq 0
        if (-not $loginSucceeded -and $originValue -cin @('https://hhanclub.net','https://www.uhddolby.com')) {
            $nativeLoginResult = $null
            try { $nativeLoginResult = ($nativeLoginOutput -join [Environment]::NewLine) | ConvertFrom-Json -ErrorAction Stop } catch {}
            $factor = $nativeLoginResult.siteTwoFactorRecovery
            $factorHandled = $null -ne $factor -and $factor.attempted -is [bool] -and $factor.accepted -is [bool]
            if ($factorHandled -or [string]$nativeLoginResult.failureCode -ceq 'two_factor_required' -or $null -eq $nativeLoginResult) { break }
        }
        if (-not $loginSucceeded -and $originValue -ceq 'https://piggo.me') {
            # PigGo's own durable authentication audit owns all outcomes.
            # Neither malformed output nor an unknown result permits replay.
            break
        }
        if (-not $loginSucceeded -and $loginAttempt -lt 3) {
            # The account password store can take a few seconds to become
            # available after a cold native Chrome launch.  Reuse the same
            # window instead of relaunching it or resyncing the database.
            Start-Sleep -Seconds 8
        }
    }
    if (-not $loginSucceeded) { throw '原生 Chrome 未能自动恢复登录。' }
}
finally {
    if ($openIdSet) {
        if ($null -eq $previousOpenId) { Remove-Item Env:CHECKIN_PT_OPEN_ID -ErrorAction SilentlyContinue }
        else { $env:CHECKIN_PT_OPEN_ID = $previousOpenId }
    }
    try {
        $targets = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
            Test-ChromeProcessUsesProfile $_.CommandLine $profilePath
        })
        $targetIds = @($targets.ProcessId)
        $roots = @($targets | Where-Object { $targetIds -notcontains $_.ParentProcessId })
        foreach ($processInfo in $roots) {
            try {
                $process = Get-Process -Id $processInfo.ProcessId -ErrorAction SilentlyContinue
                if ($process -and -not $process.HasExited) { [void]$process.CloseMainWindow() }
            } catch {}
        }
        if ($targets.Count -gt 0) {
            Start-Sleep -Seconds 3
            Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
                Test-ChromeProcessUsesProfile $_.CommandLine $profilePath
            } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        }
    } catch {}
}
