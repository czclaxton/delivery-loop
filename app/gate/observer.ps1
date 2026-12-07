# The observer runs outside Electron's job. Its input and output contain no raw command lines.
$ErrorActionPreference = 'Stop'
$inputRow = [Console]::In.ReadToEnd() | ConvertFrom-Json
function Write-Observation($File,$Evidence) {
    $bytes=[Text.Encoding]::UTF8.GetBytes(($Evidence | ConvertTo-Json -Depth 6 -Compress))
    $stream=[IO.File]::Open($File,'CreateNew','Write','Read')
    try {$stream.Write($bytes,0,$bytes.Length); $stream.Flush($true)} finally {$stream.Dispose()}
}
if ($inputRow.mode -in @('owned','inject','inject-start')) {
    Add-Type -Namespace DeliveryLoop -Name Observer -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true)]
public static extern IntPtr OpenProcess(uint rights, bool inherit, int pid);
[DllImport("kernel32.dll")]
public static extern bool CloseHandle(IntPtr h);
[DllImport("kernel32.dll")]
public static extern uint WaitForSingleObject(IntPtr h, uint ms);
[DllImport("kernel32.dll")]
public static extern bool TerminateProcess(IntPtr h, uint code);
[DllImport("kernel32.dll")]
static extern bool GetProcessTimes(IntPtr h, out long born, out long exit, out long kernel, out long user);
[DllImport("ntdll.dll")]
static extern int NtQueryInformationProcess(IntPtr h, int c, [Out] IntPtr[] info, int size, out int written);
public static long Created(IntPtr h) {
    long c,e,k,u;
    if (!GetProcessTimes(h,out c,out e,out k,out u)) throw new InvalidOperationException();
    return DateTime.FromFileTimeUtc(c).Ticks;
}
public static int Parent(IntPtr h) {
    var info = new IntPtr[6]; int written;
    if (NtQueryInformationProcess(h,0,info,6*IntPtr.Size,out written)!=0) throw new InvalidOperationException();
    return info[5].ToInt32();
}
'@
    $snapshot = $inputRow.snapshot
    if ($inputRow.mode -eq 'inject-start') {
        # Compile and arm outside the job before Playwright clicks Run. Pin the old epoch.
        Write-Observation $inputRow.readyFile @{armed=$true}
        $deadline=[DateTime]::UtcNow.AddSeconds(45)
        do {
            $candidate=$null
            try {$candidate=Get-Content -LiteralPath $inputRow.registry -Raw | ConvertFrom-Json} catch {}
            if ($candidate -and $candidate.epoch -ceq $snapshot.epoch -and
                @($candidate.processes | Where-Object {$_.role -ceq 'engine'}).Count -gt 0) {
                $snapshot=$candidate
                break
            }
            Start-Sleep -Milliseconds 10
        } while ([DateTime]::UtcNow -lt $deadline)
        if (!@($snapshot.processes | Where-Object {$_.role -ceq 'engine'}).Count) {throw 'engine start unobserved'}
        $inputRow.mode='inject'
    }
    $handles = @{}
    $survivors = @()
    $inaccessible = @()
    $reused = @()
    try {
        foreach ($row in $snapshot.processes) {
            if ($row.epoch -cne $snapshot.epoch -or $row.pid -le 0 -or $row.createdAt -notmatch '^\d+$') {throw 'invalid identity'}
            $inject = $inputRow.mode -eq 'inject' -and $row.pid -eq $inputRow.target.pid -and
                $row.createdAt -ceq $inputRow.target.createdAt -and $row.role -ceq $inputRow.target.role
            $rights = 0x100400
            if ($inject) {$rights = $rights -bor 1}
            $h = [DeliveryLoop.Observer]::OpenProcess($rights,$false,$row.pid)
            if ($h -eq [IntPtr]::Zero) {
                if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -ne 87) {$inaccessible += $row}
                continue
            }
            try {
                if ([DeliveryLoop.Observer]::WaitForSingleObject($h,0) -eq 0) {continue}
                if ([string][DeliveryLoop.Observer]::Created($h) -cne $row.createdAt) {$reused += $row; continue}
                $actualParent=[DeliveryLoop.Observer]::Parent($h)
                if ($row.role -ceq 'member') {$row.parentPid=$actualParent}
                if ($actualParent -ne $row.parentPid) {$inaccessible += $row; continue}
                $survivors += $row
                $key = [string]$row.pid
                if (!$handles.ContainsKey($key)) {$handles[$key]=$h; $h=[IntPtr]::Zero}
            } finally {if ($h -ne [IntPtr]::Zero) {[void][DeliveryLoop.Observer]::CloseHandle($h)}}
        }
        $evidence = [ordered]@{epoch=$snapshot.epoch; survivors=$survivors; reused=$reused; inaccessible=$inaccessible}
        if ($inputRow.mode -eq 'inject') {
            $target = $inputRow.target
            $cursor = @($survivors | Where-Object {$_.pid -eq $target.pid -and $_.createdAt -ceq $target.createdAt -and $_.role -ceq $target.role})
            if ($cursor.Count -ne 1 -or $target.role -notin @('helper','engine','main') -or $target.pid -eq $PID) {throw 'unverified target'}
            $cursor = $cursor[0]
            $seen = @{}
            while ($cursor.role -ne 'main') {
                if ($seen.ContainsKey($cursor.pid)) {throw 'parent cycle'}
                $seen[$cursor.pid]=$true
                $child=$cursor
                $parentRole=if ($child.role -eq 'helper') {'main'} else {'helper'}
                $parents=@($survivors | Where-Object {$_.role -eq $parentRole -and $_.pid -eq $child.parentPid -and
                    [long]$_.createdAt -le [long]$child.createdAt})
                if ($parents.Count -ne 1) {throw 'unverified parent'}
                $cursor=$parents[0]
            }
            $evidence.target=$target
            $evidence.killStarted=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            Write-Observation $inputRow.evidenceFile $evidence
            if (![DeliveryLoop.Observer]::TerminateProcess($handles[[string]$target.pid],1)) {throw 'kill failed'}
        }
        $evidence | ConvertTo-Json -Depth 6 -Compress
    } finally {foreach ($h in $handles.Values) {[void][DeliveryLoop.Observer]::CloseHandle($h)}}
    return
}
if ($inputRow.mode -eq 'cleanup-launch') {
    # A timed-out Playwright launch can lose its Application object on Windows.
    # The run has its own copy of the executable. Never use a name-only kill.
    $target = [IO.Path]::GetFullPath($inputRow.exe)
    $earliest = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$inputRow.start).UtcDateTime.Ticks
    $retired = @()
    $verified = @()
    $processes = [Diagnostics.Process]::GetProcessesByName('DeliveryLoop')
    try {
        foreach ($proc in $processes) {
            try {
                $handle = $proc.Handle
                $ticks = $proc.StartTime.ToUniversalTime().Ticks
                if ($proc.MainModule.FileName -eq $target -and $ticks -ge $earliest -and !$proc.HasExited) {
                    $verified += [pscustomobject]@{pid=$proc.Id; createdAt=[string]$ticks}
                }
            } catch {}
        }
        Write-Observation $inputRow.evidenceFile @{before=$verified}
        foreach ($proc in $processes) {
            try {
                $row=$verified | Where-Object {$_.pid -eq $proc.Id -and $_.createdAt -ceq [string]$proc.StartTime.ToUniversalTime().Ticks}
                if ($row -and !$proc.HasExited) {
                    $proc.Kill()
                    if ($proc.WaitForExit(5000)) { $retired += $row }
                }
            } catch {}
        }
    } finally {foreach ($proc in $processes) {$proc.Dispose()}}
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
