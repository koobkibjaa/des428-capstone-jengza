$url = "http://127.0.0.1:3000/api/customer/transactions"   # 401 = payment is up

$sw = [System.Diagnostics.Stopwatch]::StartNew()
docker compose restart payment | Out-Null
Write-Host ("[{0:N1}s] restart command returned" -f $sw.Elapsed.TotalSeconds)

$code = $null
while ($true) {
    try {
        $code = [int](Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2).StatusCode
    } catch {
        if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
        else { $code = $null }
    }

    $t = "{0:N1}s" -f $sw.Elapsed.TotalSeconds
    if ($code) { Write-Host "[$t] status: $code" } else { Write-Host "[$t] no response" }

    if ($code -and $code -lt 500) { break }
    if ($sw.Elapsed.TotalSeconds -gt 120) { Write-Host "Gave up after 120 s"; break }
    Start-Sleep -Milliseconds 250
}

$sw.Stop()
"Final status code: $code"
"Payment answering again after {0:N2} seconds" -f $sw.Elapsed.TotalSeconds