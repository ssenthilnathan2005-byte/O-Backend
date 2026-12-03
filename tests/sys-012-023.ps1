param([string]$Api = "https://api.doctorbooked.in", [int]$MaxWaitMinutes = 16)

function Get-Resp($Method, $Url) {
  try {
    $r = Invoke-WebRequest $Url -Method $Method -UseBasicParsing
    [pscustomobject]@{ Status = [int]$r.StatusCode; Headers = $r.Headers; Body = $r.Content }
  } catch {
    $resp = $_.Exception.Response
    if ($resp) { [pscustomobject]@{ Status = [int]$resp.StatusCode; Headers = $resp.Headers; Body = $_.ErrorDetails.Message } }
    else       { [pscustomobject]@{ Status = 0; Headers = @{}; Body = $_.Exception.Message } }
  }
}

# Wait until the earlier burst test has stopped blocking this IP
$deadline = (Get-Date).AddMinutes($MaxWaitMinutes)
while ($true) {
  $health = Get-Resp GET "$Api/api/health"
  if ($health.Status -eq 200) { break }
  if ((Get-Date) -gt $deadline) { "Still blocked (HTTP $($health.Status)). Try again in a few minutes."; return }
  Write-Host "Waiting for the rate-limit window to reset (HTTP $($health.Status))..."
  Start-Sleep -Seconds 30
}

$expect = [ordered]@{
  "X-Content-Type-Options"            = "nosniff"
  "Strict-Transport-Security"         = "max-age"
  "X-Frame-Options"                   = "SAMEORIGIN"
  "Referrer-Policy"                   = "no-referrer"
  "Cross-Origin-Opener-Policy"        = "same-origin"
  "Cross-Origin-Resource-Policy"      = "cross-origin"
  "X-DNS-Prefetch-Control"            = "off"
  "X-Permitted-Cross-Domain-Policies" = "none"
}
$fail012 = 0
$fail023 = 0

function Check-Headers($label, $r) {
  Write-Host "`n-- SYS-012 headers: $label (HTTP $($r.Status)) --" -ForegroundColor Cyan
  foreach ($k in $expect.Keys) {
    $v = "$($r.Headers[$k])"
    $ok = $v -like "*$($expect[$k])*"
    if (-not $ok) { $script:fail012++ }
    "{0,-5} {1,-36} {2}" -f $(if ($ok) {"PASS"} else {"FAIL"}), $k, $v
  }
  $xp = "$($r.Headers['X-Powered-By'])"
  if ($xp -ne "") { $script:fail012++ }
  "{0,-5} {1,-36} {2}" -f $(if ($xp -eq "") {"PASS"} else {"FAIL"}), "X-Powered-By absent", $xp
}

Check-Headers "normal response /api/health" $health

Write-Host "`n-- SYS-023 unknown routes --" -ForegroundColor Cyan
$cases = @(
  @{ M = "GET";  P = "/api/does-not-exist" },
  @{ M = "POST"; P = "/api/does-not-exist" },
  @{ M = "GET";  P = "/api/does-not-exist/deeper/path" }
)
$first404 = $null
foreach ($c in $cases) {
  $r = Get-Resp $c.M "$Api$($c.P)"
  if (-not $first404) { $first404 = $r }
  $ok = ($r.Status -eq 404) -and ($r.Body -like '*Route not found*') -and ($r.Body -notmatch "\bat .*\.js")
  if (-not $ok) { $fail023++ }
  "{0,-5} {1,-5} {2,-34} HTTP {3}  {4}" -f $(if ($ok) {"PASS"} else {"FAIL"}), $c.M, $c.P, $r.Status, $r.Body
}

Check-Headers "error response (404)" $first404

Write-Host ""
"SYS-012 security headers : $(if ($fail012 -eq 0) {'PASS'} else {"FAIL ($fail012 problems)"})"
"SYS-023 unknown route   : $(if ($fail023 -eq 0) {'PASS'} else {"FAIL ($fail023 problems)"})"
