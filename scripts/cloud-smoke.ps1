#requires -Version 7.5
[CmdletBinding()]
param(
    [ValidatePattern('\A[0-9a-fA-F]{40}\z')][string]$ExpectedSha,
    [ValidateRange(1,120)][int]$HttpSeconds = 15,
    [ValidateRange(1,120)][int]$SocketSeconds = 20,
    [ValidateRange(1,60)][int]$InitialDelay = 3,
    [ValidateRange(1,120)][int]$MaxDelay = 20,
    [ValidateRange(1,30)][int]$MaxAttempts = 10,
    [ValidateRange(1,600)][int]$ReadinessSeconds = 180,
    [ValidateRange(1,600)][int]$SyncSeconds = 180,
    [ValidateRange(1,900)][int]$TotalSeconds = 300,
    [switch]$Json,
    [switch]$Local
)
$ErrorActionPreference = 'Stop'
$front = 'https://drs-client-mu.vercel.app'
$engine = 'https://drs-engine.onrender.com'
if ($Local) {
    $front = 'http://localhost:58080'
    $engine = 'http://127.0.0.1:55000'
}
$denied = 'https://unrelated.invalid'

function Get-Elapsed { $clock.ElapsedMilliseconds }

function New-BudgetToken($seconds) {
    $ms = [Math]::Min([long]($seconds * 1000), [long]($limit - (Get-Elapsed)))
    if ($ms -le 0) { throw [TimeoutException]::new() }
    [Threading.CancellationTokenSource]::new([int]$ms)
}

function Get-Response($url, $origin, [switch]$Options) {
    $method = if ($Options) { 'OPTIONS' } else { 'GET' }
    $message = $null
    $timer = New-BudgetToken $HttpSeconds
    try {
        $message = [Net.Http.HttpRequestMessage]::new($method, $url)
        $message.Headers.Add('Cache-Control', 'no-cache, no-store')
        $message.Headers.Add('Pragma', 'no-cache')
        if ($origin) { $message.Headers.Add('Origin', $origin) }
        if ($Options) {
            $message.Headers.Add('Access-Control-Request-Method', 'GET')
            $message.Headers.Add('Access-Control-Request-Headers', 'Authorization, Content-Type')
        }
        $response = $client.SendAsync($message, $timer.Token).GetAwaiter().GetResult()
        try {
            $headers = @{}
            foreach ($pair in $response.Headers) {
                if ($pair.Key -in 'Cache-Control','CDN-Cache-Control','Vercel-CDN-Cache-Control',
                    'Age','X-Vercel-Cache','CF-Cache-Status','Warning',
                    'Access-Control-Allow-Origin','Access-Control-Allow-Methods','Access-Control-Allow-Headers') {
                    $headers[$pair.Key] = $pair.Value -join ','
                }
            }
            $after = $response.Headers.RetryAfter
            $wait = if ($after.Date) { ($after.Date - [DateTimeOffset]::UtcNow).TotalSeconds }
                    elseif ($after.Delta) { $after.Delta.TotalSeconds } else { 0 }
            @{
                Code = [int]$response.StatusCode
                Type = $response.Content.Headers.ContentType.MediaType
                Body = $response.Content.ReadAsStringAsync($timer.Token).GetAwaiter().GetResult()
                Headers = $headers
                Wait = $wait
            }
        } finally { $response.Dispose() }
    } finally { $timer.Dispose(); if ($message) { $message.Dispose() } }
}

function Test-BuildManifest($response) {
    if ($response.Code -ne 200 -or $response.Type -ne 'application/json') { return $false }
    try { $data = Read-ObjectJson $response.Body } catch { return $false }
    return $data.psbase.Count -eq 1 -and $data['commit_sha'] -is [string] -and
        $data['commit_sha'] -cmatch '\A[0-9a-fA-F]{40}\z' -and $data['commit_sha'] -ieq $ExpectedSha
}

function Test-Frontend($response) {
    $html = $response.Body -replace '(?s)<!--.*?-->', ''
    if ($response.Code -ne 200 -or $response.Type -ne 'text/html' -or
        $html -cnotmatch '<title>\s*AnglersSpot\s*</title>' -or
        $html -cnotmatch '<div\s+id="root"\s*>' -or
        $html -match 'DEPLOYMENT_NOT_FOUND|FUNCTION_INVOCATION_FAILED|Application Error|Bad Gateway') {
        return $false
    }
    $tags = [regex]::Matches($html, '(?i)<script\b[^>]*>')
    if (!$tags.Count -or $tags.Count -gt 8 -or $html -match '<base\b') { return $false }
    $hasEntry = $false
    $hasPreferences = $false
    foreach ($tag in $tags) {
        if ($tag.Value -ceq '<script src="/preferences.js">') {
            if ($hasPreferences) { return $false }
            $hasPreferences = $true
            $path = '/preferences.js'
        } elseif ($tag.Value -cmatch '^<script\s+type="module"(?:\s+crossorigin)?\s+src="(/assets/[A-Za-z0-9_.-]+\.js)"\s*>$') {
            $hasEntry = $true
            $path = $Matches[1]
        } else {
            return $false
        }
        $asset = Get-Response ($front + $path)
        if (Test-Transient $asset.Code) {
            $response.Wait = $asset.Wait
            $response.AssetRetry = $true
        }
        if ($asset.Code -ne 200 -or $asset.Type -notin 'text/javascript','application/javascript' -or
            [string]::IsNullOrWhiteSpace($asset.Body) -or $asset.Body.TrimStart().StartsWith('<')) {
            return $false
        }
    }
    if (!$hasEntry) { return $false }
    if ($ExpectedSha) {
        # The CDN may serve a cached build artifact. Only the function proves freshness.
        $manifest = Get-Response "$front/version.json"
        if (Test-Transient $manifest.Code) {
            $response.Wait = $manifest.Wait
            $response.AssetRetry = $true
        }
        $response.Manifest = Test-BuildManifest $manifest
        return $response.Manifest
    }
    return $true
}

function Assert-UniqueKeys([Text.Json.JsonElement]$node) {
    if ($node.ValueKind -eq 'Object') {
        $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($property in $node.EnumerateObject()) {
            if (!$names.Add($property.Name)) { throw [FormatException]::new() }
            Assert-UniqueKeys $property.Value
        }
    } elseif ($node.ValueKind -eq 'Array') {
        foreach ($element in $node.EnumerateArray()) { Assert-UniqueKeys $element }
    }
}

function Read-PacketJson([string]$body) {
    # ConvertFrom-Json alone accepts non-JSON input such as comments and trailing commas.
    if ($body.Length -gt 16384) { throw [FormatException]::new() }
    $options = [Text.Json.JsonDocumentOptions]::new()
    $options.MaxDepth = 16
    $document = [Text.Json.JsonDocument]::Parse($body, $options)
    try { Assert-UniqueKeys $document.RootElement } finally { $document.Dispose() }
    return ,(ConvertFrom-Json -InputObject $body -AsHashtable -NoEnumerate -Depth 16 -DateKind String)
}

function Read-ObjectJson([string]$body) {
    $value = Read-PacketJson $body
    if ($value -isnot [Collections.IDictionary]) { throw [FormatException]::new() }
    return $value
}

function Test-Health($response) {
    $data = $null
    try { $data = Read-ObjectJson $response.Body } catch {}
    $valid = $response.Type -eq 'application/json' -and $data.checks -is [Collections.IDictionary]
    $checks = if ($valid) { $data.checks } else { @{} }
    $fields = [ordered]@{
        'health.http' = $response.Code -eq 200
        'health.json' = $valid
        'health.status' = $valid -and $data.status -is [string] -and $data.status.Equals('ok')
    }
    foreach ($name in 'database','migrations','redis') {
        $fields[$name] = $checks[$name] -is [string] -and $checks[$name].Equals('ok')
    }
    $fields.workers = ($checks.workers -is [long] -or $checks.workers -is [int]) -and
        $checks.workers -ge 1 -and $checks.workers -le 2147483647
    return $fields
}

function Test-Cors($response, $origin, $preflight) {
    $h = $response.Headers
    $key = 'Access-Control-Allow-Origin'
    if ($origin -ceq $denied) {
        return !$h.ContainsKey($key) -and $response.Code -in 200,204,403
    }
    if ($response.Code -notin 200,204 -or $h[$key] -isnot [string] -or !$h[$key].Equals($front)) {
        return $false
    }
    if (!$preflight) { return $true }
    $methods = $h['Access-Control-Allow-Methods'] -split '\s*,\s*'
    $allowed = $h['Access-Control-Allow-Headers'] -split '\s*,\s*'
    if (($methods + $allowed) -match '[^a-zA-Z0-9-]') { return $false }
    return 'GET' -cin $methods -and 'Authorization' -in $allowed -and 'Content-Type' -in $allowed
}

function Send-Packet($ws, $text) {
    $timer = New-BudgetToken $SocketSeconds
    try {
        $bytes = [ArraySegment[byte]]::new([Text.Encoding]::UTF8.GetBytes($text))
        $null = $ws.SendAsync($bytes, 'Text', $true, $timer.Token).GetAwaiter().GetResult()
    } finally { $timer.Dispose() }
}

function Receive-Packet($ws) {
    $buffer = [byte[]]::new(16384)
    $offset = 0
    $timer = New-BudgetToken $SocketSeconds
    try {
        do {
            $segment = [ArraySegment[byte]]::new($buffer, $offset, $buffer.Length - $offset)
            $result = $ws.ReceiveAsync($segment, $timer.Token).GetAwaiter().GetResult()
            if ($result.MessageType -ne 'Text') { throw 'closed or binary' }
            $offset += $result.Count
            if ($offset -ge $buffer.Length) { throw 'packet limit' }
        } until ($result.EndOfMessage)
        return [Text.UTF8Encoding]::new($false,$true).GetString($buffer,0,$offset)
    } finally { $timer.Dispose() }
}

function Test-Sid($sid) {
    return $sid -is [string] -and ![string]::IsNullOrWhiteSpace($sid)
}

function Test-Protocol($ws, $invalid) {
    $packet = Receive-Packet $ws
    if (!$packet.StartsWith('0',[StringComparison]::Ordinal)) { return $false }
    $open = Read-ObjectJson $packet.Substring(1)
    if (!(Test-Sid $open.sid) -or $open.upgrades -isnot [array] -or $open.upgrades.Length) { return $false }
    foreach ($field in 'pingInterval','pingTimeout','maxPayload') {
        if ($open[$field] -isnot [long] -or $open[$field] -le 0) { return $false }
    }
    if ($invalid) { Send-Packet $ws '40{"token":"invalid.synthetic.token"}' }
    else { Send-Packet $ws '40' }
    $ack = $hello = $null
    for ($i = 0; $i -lt 12; $i++) {
        $packet = Receive-Packet $ws
        if ($packet.Equals('2')) { Send-Packet $ws '3'; continue }
        if ($invalid) {
            if (!$packet.StartsWith('44',[StringComparison]::Ordinal)) { return $false }
            $errorPacket = Read-ObjectJson $packet.Substring(2)
            return $errorPacket.message -is [string] -and $errorPacket.message.Equals('unauthorized')
        }
        if ($packet.StartsWith('40',[StringComparison]::Ordinal) -and !$ack) {
            $ack = (Read-ObjectJson $packet.Substring(2)).sid
            if (!(Test-Sid $ack)) { return $false }
        } elseif ($packet.StartsWith('42',[StringComparison]::Ordinal) -and !$hello) {
            $eventData = Read-PacketJson $packet.Substring(2)
            $payload = $eventData[1]
            if ($eventData -isnot [array] -or $eventData.Length -ne 2 -or
                $eventData[0] -isnot [string] -or !$eventData[0].Equals('system:hello') -or
                $payload -isnot [Collections.IDictionary] -or $payload.psbase.Count -ne 2 -or
                !(Test-Sid $payload.sid) -or $payload.authenticated -isnot [bool] -or
                $payload.authenticated) { return $false }
            $hello = $payload.sid
        } else { return $false }
        if ($ack -and $hello) { return $ack.Equals($hello) }
    }
    return $false
}

function New-SmokeSocket { [Net.WebSockets.ClientWebSocket]::new() }

function Test-Socket($mode) {
    $ws = New-SmokeSocket
    try {
        $origin = if ($mode -eq 'origin') { $denied } else { $front }
        $ws.Options.SetRequestHeader('Origin', $origin)
        $ws.Options.CollectHttpResponseDetails = $true
        $uri = ($engine -replace '^http','ws') + '/socket.io/?EIO=4&transport=websocket'
        $timer = New-BudgetToken $SocketSeconds
        try {
            $null = $ws.ConnectAsync($uri,$client,$timer.Token).GetAwaiter().GetResult()
        } catch {
            if ($mode -eq 'origin' -and [int]$ws.HttpStatusCode -in 400,403) { return $true }
            throw
        } finally { $timer.Dispose() }
        if ($mode -eq 'origin') { return $false }
        return Test-Protocol $ws ($mode -eq 'jwt')
    } finally {
        try {
            if ($ws.State -eq 'Open') {
                $close = New-BudgetToken 2
                try {
                    $null = $ws.CloseOutputAsync('NormalClosure','',$close.Token).GetAwaiter().GetResult()
                } finally { $close.Dispose() }
            }
        } catch { $ws.Abort() } finally { $ws.Dispose() }
    }
}

function Test-MainCommit([string]$sha) {
    if ($sha -cnotmatch '\A[0-9a-fA-F]{40}\z') { return $false }
    $PSNativeCommandUseErrorActionPreference = $false
    if ((git -C "$PSScriptRoot/.." cat-file -t $sha 2>$null) -ne 'commit') { return $false }
    git -C "$PSScriptRoot/.." merge-base --is-ancestor $sha refs/remotes/origin/main 2>$null
    return $LASTEXITCODE -eq 0
}

# Return only fixed labels and validated numbers. Raw CDN headers can contain private data.
function Get-CacheRejection($headers, [switch]$Backend) {
    $cache = $headers['Cache-Control'] -split '\s*,\s*'
    $cdn = @($headers['X-Vercel-Cache'], $headers['CF-Cache-Status']) -join ','
    if ($cdn -match '\bSTALE\b') { return 'CDN STALE' }
    if ($cdn -match '\bUPDATING\b') { return 'CDN UPDATING' }
    if ($headers.Warning -match '\b(11[01])\b') { return "Warning $($Matches[1])" }
    $age = $headers.Age
    if ($null -ne $age -and $age -notmatch '\A[0-9]{1,10}\z') { return 'invalid Age' }
    $source = if ($Backend) { 'health' } else { 'revision' }
    if ($cdn -match '\bHIT\b') { return "$source CDN HIT" }
    if ([long]$age -gt 0) { return "$source Age=$age" }
    if ('no-store' -notin $cache) { return "$source missing no-store" }
    if (!$Backend) {
        # Vercel consumes its own header. Any visible overriding policy must agree.
        foreach ($name in 'CDN-Cache-Control','Vercel-CDN-Cache-Control') {
            if ($headers.ContainsKey($name) -and 'no-store' -notin ($headers[$name] -split '\s*,\s*')) {
                return "$name missing no-store"
            }
        }
    }
}

function Get-VercelRevision {
    $nonce = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(16))
    $started = [DateTimeOffset]::UtcNow
    $tick = Get-Elapsed
    $r = Get-Response "$front/api/revision?nonce=$nonce"
    $r.DurationMs = (Get-Elapsed) - $tick
    $r.Started = $started
    $r.RequestNonce = $nonce
    return $r
}

function Test-RevisionTimestamp($value, $response) {
    if ($value -isnot [string] -or $value.Length -ne 24 -or $response.Started -isnot [DateTimeOffset] -or
        $null -eq $response.DurationMs -or $response.DurationMs -lt 0 -or
        $response.DurationMs -gt 1000 * $HttpSeconds) { return $false }
    $stamp = [DateTimeOffset]::MinValue
    if (![DateTimeOffset]::TryParseExact($value, "yyyy-MM-dd'T'HH:mm:ss.fff'Z'",
        [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal,
        [ref]$stamp)) { return $false }
    # Allow five seconds of clock skew on each side of the measured request.
    return $stamp -ge $response.Started.AddSeconds(-5) -and
        $stamp -le $response.Started.AddMilliseconds($response.DurationMs + 5000)
}

function Get-RevisionState($response, [switch]$Backend, [ref]$CacheDetail) {
    if ($response.Code -ne 200 -or $response.Type -ne 'application/json') {
        return 'metadata unavailable'
    }
    $data = Read-ObjectJson $response.Body
    $sha = $data['commit_sha']
    if ($sha -isnot [string] -or $sha -cnotmatch '\A[0-9a-fA-F]{40}\z') { return 'metadata unavailable' }
    $rejection = Get-CacheRejection $response.Headers -Backend:$Backend
    if ($rejection) {
        if ($null -ne $CacheDetail) { $CacheDetail.Value = $rejection }
        return 'cached response'
    }
    if (!$Backend) {
        if ($data.psbase.Count -ne 3) { return 'unexpected revision fields' }
        if ($data['nonce'] -isnot [string] -or $data['nonce'] -cnotmatch '\A[0-9a-fA-F]{32}\z' -or
            !$data['nonce'].Equals($response.RequestNonce)) { return 'nonce mismatch' }
        if (!(Test-RevisionTimestamp $data['timestamp'] $response)) { return 'invalid or stale timestamp' }
    }
    if ($sha -ieq $ExpectedSha) { return 'matched' }
    if ((Test-MainCommit $sha) -and (Test-MainCommit $ExpectedSha)) {
        $PSNativeCommandUseErrorActionPreference = $false
        git -C "$PSScriptRoot/.." merge-base --is-ancestor $ExpectedSha $sha 2>$null
        if ($LASTEXITCODE -eq 0) { return 'superseded' }
    }
    return 'different revision'
}

function Invoke-Sync([switch]$Final) {
    $start = Get-Elapsed
    $phase = if ($Final) { 'end' } else { 'start' }
    $services = 'vercel','render'
    $states = @{}
    $details = @{}
    $counts = @{vercel=0; render=0}
    $attempt = 0
    do {
        $attempt++
        $after = 0
        $transient = $false
        foreach ($key in $services) {
            $states[$key] = 'deadline'
            if (!$ExpectedSha) { $states[$key] = 'no expected SHA'; continue }
            if ((Get-Elapsed) -ge $limit) { continue }
            $counts[$key]++
            try {
                $r = if ($key -eq 'vercel') { Get-VercelRevision }
                     else { Get-Response ("$engine/api/health?smoke=" + [guid]::NewGuid().ToString('N')) }
                $after = [Math]::Max([double]$after,[double]$r.Wait)
                if (Test-Transient $r.Code) { $transient = $true }
                $reason = $null
                $states[$key] = Get-RevisionState $r -Backend:($key -eq 'render') -CacheDetail ([ref]$reason)
                if ($key -eq 'vercel' -and $r.Code -eq 200 -and
                    $states[$key] -notin 'matched','different revision','superseded') { $transient = $true }
                if ($states[$key] -eq 'cached response') {
                    $transient = $true
                    $details[$key] = $reason
                }
                if ((Get-Elapsed) -ge $limit -and $states[$key] -eq 'matched') { $states[$key] = 'deadline' }
            } catch {
                $states[$key] = 'transport or metadata error'
                $transient = $true
            }
        }
        if (!$ExpectedSha -or 'superseded' -in $states.Values -or
            ($Final -and (!$transient -or 'different revision' -in $states.Values -or $attempt -ge 2)) -or
            ($states.vercel -eq 'matched' -and $states.render -eq 'matched')) { break }
    } while (Wait-Retry $attempt $after)
    foreach ($key in $services) {
        $state = $states[$key]
        $status = switch ($state) {
            'matched' { 'PASS' }
            'superseded' { 'FAIL' }
            'different revision' {
                if ($Final -and $initial[$key] -eq 'matched') { 'FAIL' } else { 'BLOCKED' }
            }
            default { 'BLOCKED' }
        }
        $detail = if ($state -eq 'cached response') { "$state, $($details[$key])" } else { $state }
        Add-Check "revision.$key.$phase" $status $detail $counts[$key] $start
    }
    return $states
}

function Get-ExitCode($statuses) {
    if (!$statuses) { return 1 }
    foreach ($status in $statuses) {
        if ($status -isnot [string] -or $status -cnotin 'PASS','FAIL','BLOCKED','NOT VERIFIED') { return 1 }
    }
    if ('FAIL' -in $statuses) { return 1 }
    if ('BLOCKED' -in $statuses) { return 2 }
    return 0
}

# Reject incomplete results before writing a workflow summary or returning a success code.
function Test-SmokeReport($report) {
    if ($report -isnot [pscustomobject] -or $report.exitCode -isnot [int] -or
        $report.result -isnot [string] -or $report.expectedSha -isnot [string] -or
        $report.elapsedMs -isnot [long] -and $report.elapsedMs -isnot [int] -or
        $report.exitCode -notin 0,1,2 -or $report.expectedSha -cne $ExpectedSha -or
        $report.result -cne @('PASS','FAIL','BLOCKED')[$report.exitCode] -or
        $report.exitCode -ne (Get-ExitCode $report.checks.status)) { return $false }
    $required = @(
        'revision.vercel.start','revision.render.start','revision.vercel.end','revision.render.end',
        'health.http','health.json','health.status','database','migrations','redis','workers',
        'frontend','cors.allowed.GET','cors.allowed.OPTIONS','cors.denied.GET','cors.denied.OPTIONS',
        'socket.hello','socket.jwt','socket.origin','worker.execution'
    )
    if ($report.exitCode -eq 0 -or 'revision.render.health' -cin $report.checks.check) {
        $required += 'revision.render.health'
    }
    if ($report.checks.Count -ne $required.Count) { return $false }
    foreach ($name in $required) {
        $row = @($report.checks | Where-Object check -CEQ $name)
        if ($row.Count -ne 1 -or $row[0].attempts -isnot [int] -or
            $row[0].status -isnot [string] -or $row[0].check -isnot [string] -or
            $row[0].elapsedMs -isnot [long] -and $row[0].elapsedMs -isnot [int] -or
            $row[0].detail -isnot [string] -or $row[0].detail -match '[\r\n|]' -or
            ($row[0].status -eq 'PASS' -and $row[0].attempts -lt 1) -or
            (($name -eq 'worker.execution') -ne ($row[0].status -eq 'NOT VERIFIED'))) { return $false }
    }
    return $true
}

function Add-Check($name,$status,$detail,$attempts,$start) {
    $rows.Add([pscustomobject]@{
        check = $name
        status = $status
        attempts = $attempts
        elapsedMs = (Get-Elapsed) - $start
        detail = $detail
    })
}

function Test-Transient($code) { $code -in 408,425,429,500,502,503,504 }

function Wait-Retry($attempt, $after) {
    $delay = [Math]::Min([double]$MaxDelay, $InitialDelay * [Math]::Pow(2,$attempt-1))
    if ($after -ge $TotalSeconds) { return $false }
    $ms = [int64][Math]::Ceiling(1000 * [Math]::Max($delay,[double]$after))
    if ($attempt -ge $MaxAttempts -or (Get-Elapsed) + $ms -ge $limit) { return $false }
    Start-Sleep -Milliseconds $ms
    return $true
}

function Invoke-Readiness($kind) {
    $start = Get-Elapsed
    $url = if ($kind -eq 'frontend') { $front } else { "$engine/api/health" }
    $attempt = 0
    $retry = $false
    do {
        $response = $null
        $reason = 'readiness deadline'
        $fields = if ($kind -eq 'frontend') { @{frontend=$false} } else { Test-Health $null }
        if ((Get-Elapsed) -ge $limit) { break }
        $attempt++
        try {
            $response = Get-Response $url
            $reason = "HTTP $($response.Code)"
            $retry = Test-Transient $response.Code
            if ($kind -eq 'frontend') {
                $fields.frontend = Test-Frontend $response
                $retry = $retry -or $response.AssetRetry
                $reason += ', DRS HTML and module assets'
                if ($null -ne $response.Manifest) {
                    $reason += if ($response.Manifest) { ', build SHA matched' } else { ', invalid or mismatched build manifest' }
                }
            } else {
                $fields = Test-Health $response
                if ($response.Code -eq 200 -and $fields['health.json'] -and !$fields.workers -and
                    (Read-ObjectJson $response.Body).checks.workers -is [long]) {
                    $retry = $true
                }
            }
        } catch {
            $reason = 'transport error or timeout'
            $retry = $true
        }
    } while ($retry -and (Wait-Retry $attempt $response.Wait))
    if ($retry) { $reason += ', retry budget exhausted' }
    elseif ($attempt -gt 1) { $reason += ', after transient failure' }
    foreach ($name in $fields.Keys) {
        $status = if ($fields[$name] -is [bool] -and $fields[$name] -and (Get-Elapsed) -lt $limit) { 'PASS' } else { 'FAIL' }
        $detail = if ($name -eq 'workers' -and $fields.workers) {
            "$reason, registered: $((Read-ObjectJson $response.Body).checks.workers)"
        } elseif ($name -eq 'workers') { "$reason, require integer >= 1" } else { $reason }
        Add-Check $name $status $detail $attempt $start
    }
    if ($kind -eq 'health' -and $initial.render -eq 'matched' -and $fields['health.json']) {
        $reason = $null
        $state = try { Get-RevisionState $response -Backend -CacheDetail ([ref]$reason) } catch { 'metadata unavailable' }
        $status = switch ($state) {
            'matched' { 'PASS' }
            'different revision' { 'FAIL' }
            'superseded' { 'FAIL' }
            default { 'BLOCKED' }
        }
        if ($reason) { $state = "$state, $reason" }
        Add-Check revision.render.health $status $state $attempt $start
    }
}

function Invoke-Check($name,$description,$action) {
    $start = Get-Elapsed
    $attempt = 0
    $status = 'FAIL'
    if ($start -ge $limit) { $description = 'overall deadline' }
    else {
        $attempt++
        try {
            $verified = & $action
            if ($verified -is [bool] -and $verified -and (Get-Elapsed) -lt $limit) { $status = 'PASS' }
        } catch { $description += ', transport, timeout or protocol error' }
    }
    Add-Check $name $status $description $attempt $start
}

function Invoke-CloudSmoke {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $rows = [Collections.Generic.List[object]]::new()
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseCookies = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [Threading.Timeout]::InfiniteTimeSpan
    $client.MaxResponseContentBufferSize = 8MB
    try {
        $limit = 1000 * [Math]::Min($TotalSeconds,$SyncSeconds)
        $initial = Invoke-Sync
        $limit = [Math]::Min([long](1000 * $TotalSeconds), [long]((Get-Elapsed) + 1000 * $ReadinessSeconds))
        Invoke-Readiness health
        Invoke-Readiness frontend
        $limit = 1000 * $TotalSeconds
        foreach ($policy in 'allowed','denied') {
            $origin = if ($policy -eq 'allowed') { $front } else { $denied }
            foreach ($method in 'GET','OPTIONS') {
                Invoke-Check "cors.$policy.$method" "health $method origin policy" {
                    $preflight = $method -eq 'OPTIONS'
                    $r = Get-Response "$engine/api/health" $origin -Options:$preflight
                    Test-Cors $r $origin $preflight
                }
            }
        }
        Invoke-Check socket.hello 'upgrade, open, namespace and anonymous hello' { Test-Socket hello }
        Invoke-Check socket.jwt 'connect_error unauthorized' { Test-Socket jwt }
        Invoke-Check socket.origin 'HTTP 400/403 before upgrade' { Test-Socket origin }
        $null = Invoke-Sync -Final
    } finally { $client.Dispose() }
    Add-Check worker.execution 'NOT VERIFIED' 'KT1 deferred, no job or pub/sub probe' 0 (Get-Elapsed)
    $code = Get-ExitCode $rows.status
    [pscustomobject]@{
        mode = if ($Local) { 'local' } elseif ($ExpectedSha) { 'production-revision' } else { 'production-availability' }
        expectedSha = $ExpectedSha
        checks = $rows
        elapsedMs = Get-Elapsed
        result = @('PASS','FAIL','BLOCKED')[$code]
        exitCode = $code
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $report = Invoke-CloudSmoke
    if (!(Test-SmokeReport $report)) { throw 'Missing or invalid smoke report' }
    if ($Json) { $report | ConvertTo-Json -Depth 5 }
    else {
        "$($report.mode) expected SHA: $ExpectedSha"
        $report.checks | Format-Table -AutoSize -Wrap | Out-Host
        "$($report.result) in $($report.elapsedMs) ms (exit $($report.exitCode))"
    }
    exit $report.exitCode
}
