param(
  [ValidateSet("021","017")][string]$Test = "021",
  [string]$Api = "https://api.doctorbooked.in"
)

function Req($Method, $Url, $Body = $null) {
  try {
    $p = @{ Uri = $Url; Method = $Method; UseBasicParsing = $true; TimeoutSec = 120 }
    if ($null -ne $Body) { $p.Body = $Body; $p.ContentType = "application/json" }
    $r = Invoke-WebRequest @p
    [pscustomobject]@{ Status = [int]$r.StatusCode; Body = $r.Content }
  } catch {
    $resp = $_.Exception.Response
    if ($resp) { [pscustomobject]@{ Status = [int]$resp.StatusCode; Body = $_.ErrorDetails.Message } }
    else       { [pscustomobject]@{ Status = 0; Body = $_.Exception.Message } }
  }
}

function Test-021 {
  Write-Host "`nSYS-021: JSON body larger than 10 MB" -ForegroundColor Cyan
  $small = '{"a":"' + ('x' * (9MB - 20)) + '"}'
  $big   = '{"a":"' + ('x' * 11MB) + '"}'

  $r9 = Req POST "$Api/api/health" $small
  "{0,-5} 9 MB body is accepted by the parser (a 404 from the route is fine): HTTP {1}" -f $(if ($r9.Status -ne 413 -and $r9.Status -ne 0) {"PASS"} else {"FAIL"}), $r9.Status

  $r11 = Req POST "$Api/api/health" $big
  if ($r11.Status -eq 413) { $v = "PASS" } elseif ($r11.Status -eq 0) { $v = "WARN" } else { $v = "FAIL" }
  "{0,-5} 11 MB body is rejected: HTTP {1}  {2}" -f $v, $r11.Status, $r11.Body
  if ($v -eq "WARN") { "      Connection was closed before a reply. That still counts as rejected; check the server-alive line below." }

  $h = Req GET "$Api/api/health"
  "{0,-5} Server still up after the big request: HTTP {1}" -f $(if ($h.Status -eq 200) {"PASS"} else {"FAIL"}), $h.Status
}

function Test-017 {
  Write-Host "`nSYS-017: more than 3,000 calls in 15 minutes from one IP" -ForegroundColor Cyan
  $ans = Read-Host "This sends about 3,100 requests from THIS PC and blocks your own IP from the API for up to 15 minutes. Type YES to continue"
  if ($ans -ne "YES") { "Cancelled."; return }

  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  [Net.ServicePointManager]::DefaultConnectionLimit = 50
  Add-Type -AssemblyName System.Net.Http
  $client = New-Object System.Net.Http.HttpClient
  $client.Timeout = [TimeSpan]::FromSeconds(60)

  $codes = @{}; $sent = 0; $first429 = $null; $body429 = ""
  while ($sent -lt 3400 -and -not $first429) {
    $tasks = @(1..50 | ForEach-Object { $client.GetAsync("$Api/api/health") })
    try { [void][System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]$tasks) } catch {}
    foreach ($t in $tasks) {
      $sent++
      if ($t.Status -ne "RanToCompletion") { $codes["error"] = 1 + [int]$codes["error"]; continue }
      $resp = $t.Result
      $c = [int]$resp.StatusCode
      $codes["$c"] = 1 + [int]$codes["$c"]
      if ($c -eq 429 -and -not $first429) {
        $first429 = $sent
        $body429 = $resp.Content.ReadAsStringAsync().Result
      }
      $resp.Dispose()
    }
    Write-Host -NoNewline "`r$sent requests sent..."
  }
  Write-Host ""
  "Status counts: " + (($codes.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join "  ")
  if (-not $first429) {
    "FAIL  No 429 after $sent requests. The limit is not working."
  } elseif ($body429 -like "*Too many requests*") {
    "PASS  First 429 at request #$first429 with the app's message: $body429"
    "      Expect about 3000 minus requests already used in this 15-minute window."
  } else {
    "WARN  429 at request #$first429 but the body is not the app's message (probably Cloudflare's own limit):"
    "      $($body429.Substring(0, [Math]::Min(200, $body429.Length)))"
  }
  "NEXT  While blocked, open https://www.doctorbooked.in, try to log in, and check the message the user sees."
}

if ($Test -eq "021") { Test-021 } else { Test-017 }
