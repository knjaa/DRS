#requires -Version 7.5
# Standalone, offline assertions. Each scenario has its own PowerShell function scope.
. "$PSScriptRoot/../cloud-smoke.ps1"
$cases = [Collections.Generic.List[string]]::new()
function Test-Case($label, $body) {
    try {
        $outcome = & $body
        if ($outcome -isnot [bool] -or !$outcome) { throw 'expected true' }
        $cases.Add($label)
    } catch { throw "$label failed: $_ at $($_.ScriptStackTrace)" }
}

$good = '{"status":"ok","checks":{"database":"ok","migrations":"ok","redis":"ok","workers":1}}'
function New-Response($body, $type='application/json', $code=200) {
    @{Type=$type; Code=$code; Body=$body; Headers=@{'Cache-Control'='no-store'}; Wait=0}
}
Test-Case 'healthy' { $false -notin (Test-Health (New-Response $good)).Values }
foreach ($field in 'database','migrations','redis') {
    Test-Case "$field degraded" {
        $broken = $good.Replace('"' + $field + '":"ok"', '"' + $field + '":"pending"')
        !(Test-Health (New-Response $broken))[$field]
    }
}
foreach ($value in '0','-1','"1"','true','1.0','null','[1]','2147483648') {
    Test-Case "worker $value" { !(Test-Health (New-Response $good.Replace(':1',":$value"))).workers }
}
Test-Case 'missing fields' { !(Test-Health (New-Response '{"checks":{}}')).redis }
Test-Case 'duplicate worker values' {
    !(Test-Health (New-Response $good.Replace('"workers":1','"workers":0,"workers":1')))['health.json']
}
Test-Case 'ordinal health status' {
    !(Test-Health (New-Response $good.Replace('"ok"','"o\u0000k"')))['health.status']
}
Test-Case 'bad status' { !(Test-Health (New-Response $good.Replace('"ok"','"OK"')))['health.status'] }
Test-Case 'inconsistent HTTP' { !(Test-Health (New-Response $good application/json 503))['health.http'] }
foreach ($inputBody in '[]','{','{}','{"checks":{},}') {
    Test-Case "bad JSON $inputBody" { !(Test-Health (New-Response $inputBody))['health.json'] }
}

$shell = '<title>AnglersSpot</title><div id="root"></div>'
$preferences = '<script src="/preferences.js"></script>'
$entry = '<script type="module" crossorigin src="/assets/index.js"></script>'
$html = $shell + $entry
Test-Case 'AnglersSpot loads both local scripts' {
    $calls = [Collections.Generic.List[string]]::new()
    function Get-Response($url) {
        $calls.Add($url)
        New-Response 'run()' application/javascript
    }
    (Test-Frontend (New-Response ($shell + $preferences + $entry) text/html)) -and
        ($calls -join ',') -ceq "$front/preferences.js,$front/assets/index.js"
}
foreach ($invalid in @(
    ($shell + $preferences),
    ($html + $preferences + $preferences),
    ($html + '<script src="/other.js"></script>'),
    ($html + '<script src="//external.invalid/preferences.js"></script>'),
    ($html + '<script src="/preferences.js?v=1"></script>'),
    ($html + '<script src="/preferences.js" onload="run()"></script>'),
    ($html + '<script>run()</script>'),
    ($html.Replace('AnglersSpot', 'DRS Fishing Platform'))
)) {
    Test-Case "reject $invalid" {
        function Get-Response($url) { New-Response 'run()' text/javascript }
        !(Test-Frontend (New-Response $invalid text/html))
    }
}
Test-Case 'preferences cannot be an HTML fallback' {
    function Get-Response($url) {
        if ($url -eq "$front/preferences.js") { return New-Response $html text/html }
        New-Response 'run()' text/javascript
    }
    !(Test-Frontend (New-Response ($html + $preferences) text/html))
}
function Get-Response { throw 'unexpected HTTP' }
Test-Case 'frontend' {
    function Get-Response($url) {
        if ($url -ne "$front/assets/index.js") { throw 'bad URL' }
        New-Response 'run()' text/javascript
    }
    Test-Frontend (New-Response $html text/html)
}
Test-Case 'missing asset' {
    function Get-Response { New-Response 'missing' text/html 404 }
    !(Test-Frontend (New-Response $html text/html))
}
Test-Case 'hosting error' { !(Test-Frontend (New-Response "$html Bad Gateway" text/html)) }
Test-Case 'external script' { !(Test-Frontend (New-Response $html.Replace('/assets','//external.invalid/assets') text/html)) }
Test-Case 'ambiguous src' {
    !(Test-Frontend (New-Response $html.Replace(' src=', ' src="//other.invalid/js" src=') text/html))
}
Test-Case 'commented entry' { !(Test-Frontend (New-Response "<!--$html-->" text/html)) }
Test-Case 'frontend redirect' { !(Test-Frontend (New-Response $html text/html 302)) }
Test-Case 'transient asset response' {
    function Get-Response { @{Code=503; Wait=8} }
    $page = New-Response $html text/html
    !(Test-Frontend $page) -and $page.AssetRetry -and $page.Wait -eq 8
}

$cors = New-Response ''
$key = 'Access-Control-Allow-Origin'
Test-Case 'no allow' { !(Test-Cors $cors $front $false) }
Test-Case 'deny without 403' { Test-Cors $cors $denied $false }
$cors.Headers[$key] = '*'
Test-Case 'wildcard' { !(Test-Cors $cors $front $false) }
$cors.Headers[$key] = $denied
Test-Case 'reflection' { !(Test-Cors $cors $denied $true) }
$cors.Headers[$key] = $front
Test-Case 'allow GET' { Test-Cors $cors $front $false }
Test-Case 'incomplete preflight' { !(Test-Cors $cors $front $true) }
$cors.Headers['Access-Control-Allow-Headers'] = 'authorization, content-type'
$cors.Headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS'
Test-Case 'preflight' { Test-Cors $cors $front $true }
Test-Case 'multiple allow-origin headers' {
    $r = New-Response ''
    $r.Headers[$key] = "$front,$front"
    !(Test-Cors $r $front $false)
}
Test-Case 'failed transport cannot prove negative CORS' { !(Test-Cors (New-Response '' text/html 503) $denied $true) }

$clock = [Diagnostics.Stopwatch]::StartNew()
$limit = 300000
$openFrame = '0{"sid":"transport","upgrades":[],"pingTimeout":20000,"pingInterval":25000,"maxPayload":1000000}'
$helloFrame = '42["system:hello",{"sid":"abc","authenticated":false}]'
$ackFrame = '40{"sid":"abc"}'
function New-Fixture($frames) {
    $fixture = [pscustomobject]@{
        messages = [Collections.Generic.Queue[string]]::new([string[]]$frames)
        sent = [Collections.Generic.List[string]]::new()
        disposed = $false
        Options = [Net.WebSockets.ClientWebSocketOptions]$null
    }
    $fixture | Add-Member ScriptMethod ReceiveAsync {
        param($segment, $token)
        if (!$this.messages.Count) { throw [TimeoutException]::new() }
        $frame = $this.messages.Dequeue()
        $part = $frame.StartsWith('~')
        $bytes = [Text.Encoding]::UTF8.GetBytes($frame.TrimStart('~'))
        $bytes.CopyTo($segment.Array, $segment.Offset)
        $kind = if ($frame -eq 'CLOSE') { 'Close' } else { 'Text' }
        [Threading.Tasks.Task]::FromResult([pscustomobject]@{
            Count=$bytes.Length; EndOfMessage=!$part; MessageType=$kind
        })
    }
    $fixture | Add-Member ScriptMethod SendAsync {
        param($segment)
        $this.sent.Add([Text.Encoding]::UTF8.GetString($segment.Array))
        [Threading.Tasks.Task]::CompletedTask
    }
    $fixture | Add-Member ScriptMethod Dispose { $this.disposed = $true }
    return $fixture
}
Test-Case 'fragmented hello before ack and heartbeat' {
    $ws = New-Fixture @($openFrame,'2','~42',$helloFrame.Substring(2),$ackFrame)
    (Test-Protocol $ws $false) -and ($ws.sent -join ',') -eq '40,3'
}
Test-Case 'ack first' { Test-Protocol (New-Fixture @($openFrame,$ackFrame,$helloFrame)) $false }
Test-Case 'unauthorized' { Test-Protocol (New-Fixture @($openFrame,'44{"message":"unauthorized"}')) $true }
Test-Case 'wrong refusal' { !(Test-Protocol (New-Fixture @($openFrame,'44{"message":"unavailable"}')) $true) }
Test-Case 'accepted token' { !(Test-Protocol (New-Fixture @($openFrame,$ackFrame)) $true) }
Test-Case 'bad open' { !(Test-Protocol (New-Fixture @('0{}')) $false) }
Test-Case 'invalid upgrade entries' {
    !(Test-Protocol (New-Fixture @($openFrame.Replace('[]','[42]'),$ackFrame,$helloFrame)) $false)
}
Test-Case 'ordinal refusal' {
    !(Test-Protocol (New-Fixture @($openFrame,'44{"message":"unauth\u0000orized"}')) $true)
}
foreach ($packet in '42[]','41','42["system:hello",{}]',$helloFrame.Replace('false','true'),$helloFrame.Replace('abc','x')) {
    Test-Case "bad hello $packet" { !(Test-Protocol (New-Fixture @($openFrame,$ackFrame,$packet)) $false) }
}
foreach ($tail in 'CLOSE','2') {
    Test-Case "missing hello $tail" {
        try { Test-Protocol (New-Fixture @($openFrame,$ackFrame,$tail)) $false }
        catch { return $true }
    }
}
Test-Case 'cleanup after setup failure' {
    $fixture = New-Fixture @()
    function New-SmokeSocket { $fixture }
    try { Test-Socket hello } catch { return $fixture.disposed }
}
foreach ($httpCode in 0,301,400,403,503) {
    Test-Case "origin rejected only at transport boundary $httpCode" {
        $fixture = New-Fixture @()
        $socket = [Net.WebSockets.ClientWebSocket]::new()
        $fixture.Options = $socket.Options
        $fixture | Add-Member NoteProperty HttpStatusCode $httpCode
        $fixture | Add-Member ScriptMethod ConnectAsync { throw [Net.Http.HttpRequestException]::new() }
        function New-SmokeSocket { $fixture }
        $accepted = try { Test-Socket origin } catch { $false } finally { $socket.Dispose() }
        $fixture.disposed -and $accepted -eq ($httpCode -in 400,403)
    }
}

$main = git -C "$PSScriptRoot/../.." rev-parse origin/main
$older = git -C "$PSScriptRoot/../.." rev-parse 'origin/main^'
$unknown = 'f' * 40
function New-Manifest($sha) { New-Response (@{commit_sha=$sha} | ConvertTo-Json) }
function New-Version($sha, $nonce=('A' * 32), $stamp=[DateTimeOffset]::UtcNow) {
    $r = New-Response (@{
        commit_sha=$sha; nonce=$nonce; timestamp=$stamp.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'")
    } | ConvertTo-Json -Compress)
    $r.Started = $stamp
    $r.DurationMs = 0
    $r.RequestNonce = $nonce
    return $r
}
Test-Case 'main history' { Test-MainCommit $main }
foreach ($bad in 'xyz',"$main&exit","$main`n",$unknown,'') {
    Test-Case "reject workflow input $bad" { !(Test-MainCommit $bad) }
}
Test-Case 'superseded' {
    $ExpectedSha = $older
    (Get-RevisionState (New-Version $main)) -eq 'superseded'
}
$ExpectedSha = $main
Test-Case 'unknown history' { (Get-RevisionState (New-Version $unknown)) -eq 'different revision' }
Test-Case 'missing metadata' { (Get-RevisionState (New-Version $null)) -eq 'metadata unavailable' }
Test-Case 'SPA fallback' { (Get-RevisionState (New-Response $html text/html)) -eq 'metadata unavailable' }
Test-Case 'revision redirect' { (Get-RevisionState (New-Response '{}' application/json 302)) -eq 'metadata unavailable' }
Test-Case 'Vercel HIT at age zero still cannot prove execution' {
    $r = New-Version $main
    $r.Headers = @{'X-Vercel-Cache'='HIT'; Age='0'}
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'positive age inside shared lifetime cannot prove execution' {
    $r = New-Version $main
    $r.Headers = @{'Cache-Control'='max-age=0, s-maxage=60'; Age='3'}
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'explicit stale' {
    $r = New-Version $main
    $r.Headers['X-Vercel-Cache'] = 'STALE'
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'cached health cannot establish SHA' {
    $r = New-Version $main
    $r.Headers['CF-Cache-Status'] = 'HIT'
    (Get-RevisionState $r -Backend) -eq 'cached response'
}
Test-Case 'missing health cache policy' {
    $r = New-Version $main
    $r.Headers.Clear()
    (Get-RevisionState $r -Backend) -eq 'cached response'
}
Test-Case 'stale CDN' {
    $r = New-Version $main
    $r.Headers.Age = '2'
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'HIT without age cannot establish freshness' {
    $r = New-Version $main
    $r.Headers = @{'X-Vercel-Cache'='HIT'; 'Cache-Control'='max-age=60'}
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'no-store revision from a fresh edge miss' {
    $r = New-Version $main
    $r.Headers['X-Vercel-Cache'] = 'MISS'
    (Get-RevisionState $r) -eq 'matched'
}
Test-Case 'no-store does not override a cache hit even at age zero' {
    $r = New-Version $main
    $r.Headers['X-Vercel-Cache'] = 'HIT'
    $r.Headers.Age = '0'
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'no-store cannot establish freshness with positive age' {
    $r = New-Version $main
    $r.Headers.Age = '1016'
    $why = $null
    (Get-RevisionState $r -CacheDetail ([ref]$why)) -eq 'cached response' -and
        $why -eq 'revision Age=1016'
}
Test-Case 'HIT with remaining shared lifetime cannot prove execution' {
    $r = New-Version $main
    $r.Headers = @{'X-Vercel-Cache'='HIT'; Age='7'; 'Cache-Control'='max-age=0, s-maxage=8'}
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'shared lifetime boundary overrides longer browser lifetime' {
    $r = New-Version $main
    $r.Headers = @{Age='8'; 'Cache-Control'='max-age=60, s-maxage=8'}
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'stale warning excludes arbitrary warning text' {
    $r = New-Version $main
    $r.Headers.Warning = '110 private-sentinel "stale"'
    $why = $null
    (Get-RevisionState $r -CacheDetail ([ref]$why)) -eq 'cached response' -and $why -eq 'Warning 110'
}
Test-Case 'invalid age never echoed' {
    $r = New-Version $main
    $r.Headers.Age = 'private-sentinel'
    $why = $null
    (Get-RevisionState $r -CacheDetail ([ref]$why)) -eq 'cached response' -and $why -eq 'invalid Age'
}

Test-Case 'matching nonce and request-time UTC timestamp' {
    (Get-RevisionState (New-Version $main)) -eq 'matched'
}
foreach ($header in 'Cache-Control','CDN-Cache-Control','Vercel-CDN-Cache-Control') {
    Test-Case "conflicting $header policy" {
        $r = New-Version $main
        $r.Headers[$header] = 'public, max-age=60'
        (Get-RevisionState $r) -eq 'cached response'
    }
}
Test-Case 'missing no-store' {
    $r = New-Version $main
    $r.Headers.Clear()
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'updating response despite matching nonce' {
    $r = New-Version $main
    $r.Headers['X-Vercel-Cache'] = 'UPDATING'
    (Get-RevisionState $r) -eq 'cached response'
}
Test-Case 'ordinal nonce comparison' {
    $r = New-Version $main
    $r.RequestNonce = $r.RequestNonce.ToLowerInvariant()
    (Get-RevisionState $r) -eq 'nonce mismatch'
}
foreach ($field in 'timestamp','nonce','commit_sha') {
    Test-Case "missing $field" {
        $r = New-Version $main
        $data = Read-ObjectJson $r.Body
        $data.Remove($field)
        $r.Body = $data | ConvertTo-Json
        (Get-RevisionState $r) -ne 'matched'
    }
    Test-Case "wrong case $field" {
        $r = New-Version $main
        $r.Body = $r.Body.Replace($field,$field.ToUpperInvariant())
        (Get-RevisionState $r) -ne 'matched'
    }
}
foreach ($stamp in '2026-12-13','not-a-time','2026-12-13T00:00:00Z','2026-12-13T00:00:00.000+00:00',
    '2026-12-13T00:00:00.000z','2026-13-13T00:00:00.000Z',12,$null) {
    Test-Case "malformed timestamp ($stamp)" {
        $r = New-Version $main
        $r.Started = [DateTimeOffset]::Parse('2026-12-13T00:00:00Z')
        $data = Read-ObjectJson $r.Body
        $data.timestamp = $stamp
        $r.Body = $data | ConvertTo-Json
        (Get-RevisionState $r) -eq 'invalid or stale timestamp'
    }
}
foreach ($offset in -6000,-4999,5999,6001) {
    Test-Case "request duration and skew ($offset ms)" {
        $r = New-Version $main
        $r.Started = $r.Started.AddMilliseconds(-$offset)
        $r.DurationMs = 1000
        ((Get-RevisionState $r) -eq 'matched') -eq ($offset -ge -5000 -and $offset -le 6000)
    }
}
Test-Case 'request duration cannot exceed HTTP timeout' {
    $r = New-Version $main
    $r.DurationMs = 1000 * $HttpSeconds + 1
    (Get-RevisionState $r) -eq 'invalid or stale timestamp'
}
Test-Case 'untrusted fresh-looking supersession' {
    $ExpectedSha = $older
    $r = New-Version $main
    $r.RequestNonce = 'f' * 32
    (Get-RevisionState $r) -eq 'nonce mismatch'
}
Test-Case 'cached static artifact only confirms build consistency' {
    $r = New-Manifest $main
    $r.Headers['X-Vercel-Cache'] = 'HIT'
    $r.Headers.Age = '118'
    (Test-BuildManifest $r) -and (Get-RevisionState $r) -eq 'cached response'
}
foreach ($body in ('{"commit_sha":"' + $main + '","extra":true}'),
    ('{"commit_sha":"' + $main + '","commit_sha":"' + $main + '"}'), '{}', '[]', $html) {
    Test-Case "invalid static build manifest $body" { !(Test-BuildManifest (New-Response $body)) }
}

function Get-Elapsed { $sim.time }
function Start-Sleep($Milliseconds) { $sim.time += $Milliseconds }
Test-Case 'expired network budget' {
    $sim = @{time=1000}
    $limit = 1000
    try { New-BudgetToken 10 } catch [TimeoutException] { return $true }
}
Test-Case 'late result cannot pass' {
    $sim = @{time=0}
    $rows = [Collections.Generic.List[object]]::new()
    Invoke-Check late 'fixture' { $sim.time = $limit; $true }
    $rows[0].status -eq 'FAIL'
}
function Invoke-Fixture($versions, $cold=0, $workers=1, $during=$main, $build=$ExpectedSha) {
    $sim = @{
        time=0; cold=$cold; versions=[Collections.Generic.Queue[string]]::new([string[]]$versions)
        urls=[Collections.Generic.HashSet[string]]::new()
    }
    function Get-Response($url, $origin, [switch]$Options) {
        $dynamic = $url.StartsWith("$front/api/revision?nonce=")
        if ($dynamic -or $url.StartsWith("$engine/api/health?smoke=")) {
            if (!$sim.urls.Add($url)) { throw 'reused cache key' }
            $revision = $sim.versions.Dequeue()
            if ($revision -eq 'unavailable') { return New-Response 'busy' text/html 503 }
            if (!$dynamic) { return New-Manifest $revision }
            $nonce = $url.Split('=')[-1]
            if ($nonce -cnotmatch '\A[0-9a-fA-F]{32}\z') { throw 'invalid request nonce' }
            $previous = $sim.previous
            $sim.previous = $nonce
            if ($revision -eq 'replay') { return New-Version $ExpectedSha $previous }
            if ($revision -in 'duplicate','extra','expired') {
                $r = New-Version $ExpectedSha $nonce
                if ($revision -eq 'duplicate') { $r.Body = '{"non\u0063e":"bad",' + $r.Body.Substring(1) }
                if ($revision -eq 'extra') { $r.Body = '{"extra":1,' + $r.Body.Substring(1) }
                if ($revision -eq 'expired') { $sim.time = $limit }
                return $r
            }
            if ($revision -in 'cached','stale','no-lifetime') {
                $r = New-Version $ExpectedSha $nonce
                $r.Headers = @{'X-Vercel-Cache'='HIT'; Age='1016'; 'X-Private'='private-sentinel'}
                if ($revision -eq 'cached') {
                    $r.Headers['Cache-Control'] = 'public, max-age=0, must-revalidate'
                }
                if ($revision -eq 'stale') { $r.Headers['X-Vercel-Cache'] = 'STALE' }
                return $r
            }
            return New-Version $revision $nonce
        }
        if ($url -eq "$front/version.json") { return New-Manifest $build }
        if ($url -eq $front) { return New-Response $html text/html }
        if ($url.EndsWith('.js')) { return New-Response 'run()' text/javascript }
        if ($origin -eq $front) { return $cors }
        if ($sim.cold -gt 0) {
            $sim.cold--
            $r = New-Response 'private-body-sentinel' text/html 503
            $r.Wait = 5
            return $r
        }
        New-Response $good.Replace(':1',":$workers").Replace('"status"',('"commit_sha":"' + $during + '","status"'))
    }
    function Test-Socket { return $true }
    Invoke-CloudSmoke
}
$all = @($main,$main,$main,$main)
$MaxAttempts = 2
Test-Case 'all mandatory pass and worker execution deferred' {
    $r = Invoke-Fixture $all
    (Test-SmokeReport $r) -and $r.exitCode -eq 0 -and $r.checks[-1].status -eq 'NOT VERIFIED'
}
Test-Case 'empty report' { !(Test-SmokeReport $null) }
Test-Case 'missing exit code' {
    $r = Invoke-Fixture $all
    $r.psobject.Properties.Remove('exitCode')
    !(Test-SmokeReport $r)
}
Test-Case 'incomplete pass report' {
    $r = Invoke-Fixture $all
    $r.checks.RemoveAt(0)
    !(Test-SmokeReport $r)
}
Test-Case 'failed report cannot exit zero' {
    $r = Invoke-Fixture $all
    $r.checks[0].status = 'FAIL'
    !(Test-SmokeReport $r)
}
Test-Case 'no coercion of multiple outputs' {
    $sim = @{time=0}
    $rows = [Collections.Generic.List[object]]::new()
    Invoke-Check sample 'fixture' { 'unexpected'; $false }
    $rows[0].status -eq 'FAIL'
}
Test-Case 'backoff capped' {
    $MaxAttempts = 10
    $sim = @{time=0}
    (Wait-Retry 5 0) -and $sim.time -eq 20000
}
Test-Case 'huge Retry-After exceeds budget' {
    $sim = @{time=0}
    !(Wait-Retry 1 9999999999) -and $sim.time -eq 0
}
Test-Case 'frontend first' {
    $r = Invoke-Fixture (@($main,$older) + $all)
    $r.exitCode -eq 0 -and $r.elapsedMs -eq 3000
}
Test-Case 'backend first' { (Invoke-Fixture (@($older,$main) + $all)).exitCode -eq 0 }
Test-Case 'unconfirmed deployment' { (Invoke-Fixture (@($unknown) * 6)).exitCode -eq 2 }
Test-Case 'changed during checks' { (Invoke-Fixture @($main,$main,$unknown,$main)).exitCode -eq 1 }
Test-Case 'transient backend change' { (Invoke-Fixture $all 0 1 $unknown).exitCode -eq 1 }
Test-Case 'end metadata lost' { (Invoke-Fixture @($main,$main,'',$main)).exitCode -eq 2 }
Test-Case 'transient final read recovery' {
    (Invoke-Fixture @($main,$main,'unavailable',$main,$main,$main)).exitCode -eq 0
}
Test-Case 'final retry checks both revisions again' {
    (Invoke-Fixture @($main,$main,'unavailable',$main,$main,$older)).exitCode -eq 1
}
Test-Case 'matching start and cached final revision recover on paired retry' {
    $r = Invoke-Fixture @($main,$main,'cached',$main,$main,$main)
    $end = @($r.checks | Where-Object check -like 'revision.*.end')
    (Test-SmokeReport $r) -and $r.exitCode -eq 0 -and $r.elapsedMs -eq 3000 -and
        $end[0].attempts -eq 2 -and $end[1].attempts -eq 2
}
foreach ($case in 'cached','stale','no-lifetime') {
    Test-Case "persistent $case caps final rounds and explains BLOCKED" {
        $MaxAttempts = 10
        $r = Invoke-Fixture @($main,$main,$case,$main,$case,$main,$main,$main)
        $end = $r.checks | Where-Object check -eq revision.vercel.end
        $reason = switch ($case) {
            'cached' { 'revision CDN HIT' }
            'stale' { 'CDN STALE' }
            'no-lifetime' { 'revision CDN HIT' }
        }
        (Test-SmokeReport $r) -and $r.exitCode -eq 2 -and $end.status -eq 'BLOCKED' -and
            $end.attempts -eq 2 -and $end.detail -eq "cached response, $reason" -and
            ($r | ConvertTo-Json -Depth 5) -notmatch 'private-sentinel'
    }
}
Test-Case 'cached result cannot mask change on other service' {
    $r = Invoke-Fixture @($main,$main,'cached',$older,$main,$main)
    $r.exitCode -eq 1 -and $r.elapsedMs -eq 0
}
Test-Case 'deployment changed during cache retry' {
    (Invoke-Fixture @($main,$main,'cached',$main,$unknown,$main)).exitCode -eq 1
}
Test-Case 'superseded during cache retry' {
    $ExpectedSha = $older
    $r = Invoke-Fixture @($older,$older,'cached',$older,$main,$older) -during $older
    $end = $r.checks | Where-Object check -eq revision.vercel.end
    $r.exitCode -eq 1 -and $end.detail -eq 'superseded' -and $end.attempts -eq 2
}
Test-Case 'final cache retry respects attempt cap' {
    $MaxAttempts = 1
    $r = Invoke-Fixture @($main,$main,'cached',$main,$main,$main)
    $r.exitCode -eq 2 -and $r.elapsedMs -eq 0
}
Test-Case 'final cache retry respects remaining deadline' {
    $TotalSeconds = 3
    $r = Invoke-Fixture @($main,$main,'cached',$main,$main,$main)
    $r.exitCode -eq 2 -and $r.elapsedMs -eq 0
}
Test-Case 'new nonce recovers from replay on final read' {
    $r = Invoke-Fixture @($main,$main,'replay',$main,$main,$main)
    $end = $r.checks | Where-Object check -eq revision.vercel.end
    $r.exitCode -eq 0 -and $end.attempts -eq 2 -and $r.elapsedMs -eq 3000
}
foreach ($case in 'replay','duplicate','extra') {
    Test-Case "persistent $case blocks final verification" {
        $r = Invoke-Fixture @($main,$main,$case,$main,$case,$main)
        $end = $r.checks | Where-Object check -eq revision.vercel.end
        (Test-SmokeReport $r) -and $r.exitCode -eq 2 -and $end.attempts -eq 2 -and $end.status -eq 'BLOCKED'
    }
}
Test-Case 'late final response cannot confirm deployment' {
    $r = Invoke-Fixture @($main,$main,'expired',$main)
    $end = $r.checks | Where-Object check -eq revision.vercel.end
    $r.exitCode -eq 2 -and $end.attempts -eq 1 -and $end.status -eq 'BLOCKED'
}
Test-Case 'static build mismatch fails frontend despite valid deployment' {
    $r = Invoke-Fixture $all -build $older
    $row = $r.checks | Where-Object check -eq frontend
    $r.exitCode -eq 1 -and $row.status -eq 'FAIL' -and $row.detail -match 'mismatched build'
}
Test-Case 'cold wake respects Retry-After' {
    $r = Invoke-Fixture $all 1
    $r.exitCode -eq 0 -and $r.elapsedMs -eq 5000
}
Test-Case 'exhaustion and sanitization' {
    $r = Invoke-Fixture $all 3
    $r.exitCode -eq 1 -and $r.checks[2].attempts -eq 2 -and
        ($r | ConvertTo-Json -Depth 5) -notmatch 'private-body-sentinel'
}
Test-Case 'no registered worker' { (Invoke-Fixture $all 0 0).exitCode -eq 1 }
Test-Case 'overall deadline prevents sleep' {
    $TotalSeconds = 1
    $r = Invoke-Fixture $all 1
    $r.exitCode -eq 1 -and $r.elapsedMs -eq 0
}
Test-Case 'fail beats blocked' { (Get-ExitCode @('FAIL','BLOCKED')) -eq 1 }
Test-Case 'availability only' {
    $ExpectedSha = ''
    (Invoke-Fixture $all).exitCode -eq 2
}
"$($cases.Count) offline smoke checks passed"
