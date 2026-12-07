# The observer runs outside Electron's job. Its input and output contain no raw command lines.
$ErrorActionPreference = 'Stop'
$inputRow = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($inputRow.mode -eq 'cleanup-launch') {
    # A timed-out Playwright launch can lose its Application object on Windows.
    # The run has its own copy of the executable. Never use a name-only kill.
    $target = [IO.Path]::GetFullPath($inputRow.exe)
    $earliest = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$inputRow.start).UtcDateTime.Ticks
    $retired = @()
    foreach ($proc in [Diagnostics.Process]::GetProcessesByName('DeliveryLoop')) {
        try {
            $handle = $proc.Handle
            $ticks = $proc.StartTime.ToUniversalTime().Ticks
            if ($proc.MainModule.FileName -eq $target -and $ticks -ge $earliest -and !$proc.HasExited) {
                $row = [pscustomobject]@{pid=$proc.Id; createdAt=[string]$ticks}
                $proc.Kill()
                if ($proc.WaitForExit(5000)) { $retired += $row }
            }
        } catch {} finally { $proc.Dispose() }
    }
    [pscustomobject]@{retired=$retired} | ConvertTo-Json -Depth 3 -Compress
    return
}
$ids = @{}
foreach ($id in $inputRow.pids) { $ids[[int]$id] = $true }
$token = [string]$inputRow.token
if ($token -and $token -notmatch '^[a-f0-9-]{36}$') { throw 'invalid token' }
$rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine)
$found = @()
$unknown = @()
$hidden = 0
foreach ($row in $rows) {
    $id = [int]$row.ProcessId
    if ($id -eq $PID) { continue }
    $kind = $null
    if ($ids.ContainsKey($id)) { $kind = 'registered' }
    if ($token -and !$row.CommandLine) { $hidden++ }
    if ($token -and $row.CommandLine -like "*$token*" -and
        $row.CommandLine -match 'Start-Sleep\s+-Seconds\s+8\b' -and
        $row.CommandLine -match "Write-Output\s+$token\b") {
        if ($row.Name -match '^(powershell|pwsh)\.exe$') { $kind = 'shell' }
        elseif ($row.Name -match '^codex[-_].*sandbox.*\.exe$') { $kind = 'sandbox-launcher' }
    }
    if (!$kind) { continue }
    $proc = $null
    try {
        $proc = [Diagnostics.Process]::GetProcessById($id)
        $handle = $proc.Handle
        $ticks = $proc.StartTime.ToUniversalTime().Ticks
        $cimTicks = $row.CreationDate.ToUniversalTime().Ticks
        if ($null -eq $row.CreationDate -or [Math]::Abs([long]($ticks - $cimTicks)) -ge 10 -or $proc.HasExited) {
            $unknown += $id
            continue
        }
        $found += [pscustomobject]@{pid=$id; parentPid=[int]$row.ParentProcessId; createdAt=[string]$ticks;
          kind=$kind; image=if ($row.Name -match '^(cmd|ping)\.exe$') {$row.Name.ToLowerInvariant()} else {$null}}
    } catch { $unknown += $id }
    finally { if ($proc) { $proc.Dispose() } }
}
[pscustomobject]@{rows=$found; inaccessible=$unknown; hiddenCommandLines=$hidden} | ConvertTo-Json -Depth 4 -Compress
