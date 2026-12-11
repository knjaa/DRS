# Smoke / integration test for a running stack (docker compose up -d --build).
# Verifies, through the client's nginx (same path a browser uses):
#   1. Engine health: PostgreSQL reachable, schema at the migration head, Redis, >= 1 RQ worker
#   2. Socket.IO over WebSocket: anonymous connect + system:hello
#   3. Socket.IO authentication: an invalid token is refused with connect_error
#   4. REST -> Redis queue -> worker job round trip
#   5. Worker -> Redis pub/sub -> Engine -> Socket.IO -> this client: system:pong
# Every wait is bounded. Works in Windows PowerShell 5.1 and PowerShell 7 (no extra modules).
param(
    [string]$BaseUrl = "http://localhost:8080",
    [int]$TimeoutSeconds = 90,
    [int]$StepTimeoutSeconds = 30
)
$ErrorActionPreference = "Stop"
$BaseUrl = $BaseUrl.TrimEnd("/")
$SocketUrl = ($BaseUrl -replace "^http", "ws") + "/socket.io/?EIO=4&transport=websocket"

function Get-Json([string]$Url) {
    try { return Invoke-RestMethod -Uri $Url -TimeoutSec 5 } catch { return $null }
}

function Get-Deadline([int]$Seconds) { (Get-Date).AddSeconds($Seconds) }

# --- minimal Engine.IO v4 / Socket.IO v5 client over a raw WebSocket --------------------------

function Open-Socket {
    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    $cts = New-Object System.Threading.CancellationTokenSource ([TimeSpan]::FromSeconds($StepTimeoutSeconds))
    $null = $ws.ConnectAsync([Uri]$SocketUrl, $cts.Token).GetAwaiter().GetResult()
    return $ws
}

function Send-Text($ws, [string]$Text) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
    $segment = New-Object System.ArraySegment[byte] -ArgumentList @(, $bytes)
    $null = $ws.SendAsync($segment, [System.Net.WebSockets.WebSocketMessageType]::Text, $true,
        [System.Threading.CancellationToken]::None).GetAwaiter().GetResult()
}

function Receive-Text($ws, [datetime]$Deadline) {
    $buffer = New-Object byte[] 65536
    $stream = New-Object System.IO.MemoryStream
    do {
        $remaining = $Deadline - (Get-Date)
        if ($remaining.TotalMilliseconds -le 0) { throw "Timed out waiting for a Socket.IO message" }
        $cts = New-Object System.Threading.CancellationTokenSource ($remaining)
        $segment = New-Object System.ArraySegment[byte] -ArgumentList @(, $buffer)
        try {
            $result = $ws.ReceiveAsync($segment, $cts.Token).GetAwaiter().GetResult()
        } catch {
            throw "Timed out or failed waiting for a Socket.IO message: $($_.Exception.Message)"
        }
        if ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
            throw "The server closed the WebSocket"
        }
        $stream.Write($buffer, 0, $result.Count)
    } until ($result.EndOfMessage)
    return [System.Text.Encoding]::UTF8.GetString($stream.ToArray())
}

# Reads packets until one matches. Answers Engine.IO pings; returns @{Type; Data}.
#   "40" -> namespace connected, "44" -> connect_error, "42" -> event ["name", payload]
function Wait-Packet($ws, [datetime]$Deadline, [scriptblock]$Match) {
    while ($true) {
        $text = Receive-Text $ws $Deadline
        if ($text -eq "2") { Send-Text $ws "3"; continue }
        if ($text.Length -lt 2) { continue }
        $packet = @{ Type = $text.Substring(0, 2); Data = $null }
        if ($text.Length -gt 2) { $packet.Data = $text.Substring(2) | ConvertFrom-Json }
        if (& $Match $packet) { return $packet }
    }
}

function Connect-Namespace($ws, [string]$AuthJson) {
    $open = Receive-Text $ws (Get-Deadline $StepTimeoutSeconds)
    if (-not $open.StartsWith("0{")) { throw "Expected an Engine.IO open packet, got: $open" }
    Send-Text $ws ("40" + $AuthJson)
}

function Wait-Event($ws, [string]$Name, [scriptblock]$Where = { $true }) {
    $packet = Wait-Packet $ws (Get-Deadline $StepTimeoutSeconds) {
        param($p)
        if ($p.Type -eq "44") { throw "Socket.IO connection refused: $($p.Data | ConvertTo-Json -Compress)" }
        $p.Type -eq "42" -and $p.Data[0] -eq $Name -and (& $Where $p.Data[1])
    }
    return $packet.Data[1]
}

function Close-Socket($ws) {
    if ($ws -and $ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
        try {
            $null = $ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, "done",
                [System.Threading.CancellationToken]::None).GetAwaiter().GetResult()
        } catch { }
    }
    if ($ws) { $ws.Dispose() }
}

# --- 1. health --------------------------------------------------------------------------------

Write-Host "1/5 Waiting for $BaseUrl/api/health (database, migrations, redis, worker) ..."
$deadline = Get-Deadline $TimeoutSeconds
do {
    $health = Get-Json "$BaseUrl/api/health"
    if ($health -and $health.status -eq "ok" -and $health.checks.workers -ge 1) { break }
    Start-Sleep -Seconds 2
} while ((Get-Date) -lt $deadline)
$summary = $health | ConvertTo-Json -Compress
if (-not $health) { throw "Engine unreachable through $BaseUrl" }
if ($health.checks.migrations -ne "ok") { throw "Database schema is not at the migration head: $summary" }
if ($health.status -ne "ok") { throw "Engine not healthy: $summary" }
if ($health.checks.workers -lt 1) { throw "No worker registered: $summary" }
Write-Host "    OK  $summary"

$socket = $null
$rejected = $null
try {
    # --- 2. anonymous Socket.IO connection --------------------------------------------------
    Write-Host "2/5 Connecting to Socket.IO over WebSocket through nginx ..."
    $socket = Open-Socket
    Connect-Namespace $socket ""
    $hello = Wait-Event $socket "system:hello"
    if (-not $hello.sid -or $hello.authenticated -ne $false) {
        throw "Unexpected system:hello payload: $($hello | ConvertTo-Json -Compress)"
    }
    Write-Host "    OK  system:hello sid $($hello.sid) (anonymous)"

    # --- 3. invalid token is refused --------------------------------------------------------
    Write-Host "3/5 Checking that an invalid token is refused ..."
    $rejected = Open-Socket
    Connect-Namespace $rejected '{"token":"not-a-valid-jwt"}'
    $refusal = Wait-Packet $rejected (Get-Deadline $StepTimeoutSeconds) {
        param($p)
        if ($p.Type -eq "40" -or ($p.Type -eq "42" -and $p.Data[0] -eq "system:hello")) {
            throw "An invalid token was accepted"
        }
        $p.Type -eq "44"
    }
    if ($refusal.Data.message -ne "unauthorized") {
        throw "Unexpected connect_error: $($refusal.Data | ConvertTo-Json -Compress)"
    }
    Write-Host "    OK  connect_error: $($refusal.Data.message)"

    # --- 4. REST -> queue -> worker ---------------------------------------------------------
    Write-Host "4/5 Enqueueing ping job for the worker (notify sid $($hello.sid)) ..."
    $body = @{ sid = $hello.sid } | ConvertTo-Json -Compress
    $job = Invoke-RestMethod -Method Post -Uri "$BaseUrl/api/system/ping" -ContentType "application/json" -Body $body -TimeoutSec 10
    $deadline = Get-Deadline $StepTimeoutSeconds
    do {
        $status = Get-Json "$BaseUrl/api/system/jobs/$($job.job_id)"
        if ($status.status -eq "finished") { break }
        Start-Sleep -Seconds 1
    } while ((Get-Date) -lt $deadline)
    if ($status.status -ne "finished" -or $status.result.pong -ne $job.nonce) {
        throw "Worker round trip failed: $($status | ConvertTo-Json -Compress)"
    }
    Write-Host "    OK  job $($job.job_id): worker $($status.result.worker_host) pid $($status.result.worker_pid) answered pong $($status.result.pong)"

    # --- 5. worker -> Redis -> Socket.IO -> client --------------------------------------------
    Write-Host "5/5 Waiting for system:pong on the socket ..."
    $nonce = $job.nonce
    $pong = Wait-Event $socket "system:pong" { param($data) $data.pong -eq $nonce }
    Write-Host "    OK  system:pong $($pong.pong) from worker $($pong.worker_host) delivered via Redis"
} finally {
    Close-Socket $rejected
    Close-Socket $socket
}

Write-Host "SMOKE TEST PASSED"
