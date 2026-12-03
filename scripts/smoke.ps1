# Smoke test for a running stack (docker compose up -d --build).
# Verifies: Client(nginx) -> Engine REST -> PostgreSQL + Redis, and Engine -> Redis queue -> Worker.
param(
    [string]$BaseUrl = "http://localhost:8080",
    [int]$TimeoutSeconds = 90
)
$ErrorActionPreference = "Stop"

function Get-Json([string]$Url) {
    try { return Invoke-RestMethod -Uri $Url -TimeoutSec 5 } catch { return $null }
}

Write-Host "1/3 Waiting for $BaseUrl/api/health ..."
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
do {
    $health = Get-Json "$BaseUrl/api/health"
    if ($health -and $health.status -eq "ok" -and $health.checks.workers -ge 1) { break }
    Start-Sleep -Seconds 2
} while ((Get-Date) -lt $deadline)
if (-not $health -or $health.status -ne "ok") { throw "Engine not healthy: $($health | ConvertTo-Json -Compress)" }
if ($health.checks.workers -lt 1) { throw "No worker registered: $($health | ConvertTo-Json -Compress)" }
Write-Host "    OK  $($health | ConvertTo-Json -Compress)"

Write-Host "2/3 Enqueueing ping job for the worker ..."
$job = Invoke-RestMethod -Method Post -Uri "$BaseUrl/api/system/ping" -ContentType "application/json" -Body "{}"
Write-Host "    job $($job.job_id) nonce $($job.nonce)"

Write-Host "3/3 Waiting for worker result ..."
$deadline = (Get-Date).AddSeconds(30)
do {
    $status = Get-Json "$BaseUrl/api/system/jobs/$($job.job_id)"
    if ($status.status -eq "finished") { break }
    Start-Sleep -Seconds 1
} while ((Get-Date) -lt $deadline)
if ($status.status -ne "finished" -or $status.result.pong -ne $job.nonce) {
    throw "Worker round trip failed: $($status | ConvertTo-Json -Compress)"
}
Write-Host "    OK  worker $($status.result.worker_host) pid $($status.result.worker_pid) answered pong $($status.result.pong)"
Write-Host "SMOKE TEST PASSED"
