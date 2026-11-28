
# ============================================================================
# MEI ONE MARKETPLACE
# FILE 41 — M-PESA RECOVERY OPERATIONS TEST
#
# Path:
# scripts/test-marketplace-mpesa-recovery.ps1
#
# Tests:
#   1. Recovery endpoint requires authentication.
#   2. Invalid confirmation is rejected.
#   3. Valid administrator request is accepted or returns a controlled error.
#   4. Response includes verification-only safety information.
#
# This script does NOT initiate STK Push or make payments.
# ============================================================================

$ErrorActionPreference = "Stop"

$ProjectRef = "tsvejnzxrxrrecgquxbq"

$BaseUrl = "https://$ProjectRef.supabase.co/functions/v1"

$Endpoint = "$BaseUrl/marketplace-mpesa-recovery-admin"

Write-Host ""
Write-Host "============================================================"
Write-Host " MEI ONE - M-PESA RECOVERY OPERATIONS TEST"
Write-Host "============================================================"
Write-Host ""

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

function Write-Pass {
    param([string]$Message)
    Write-Host "[PASS] $Message" -ForegroundColor Green
}

function Write-Fail {
    param([string]$Message)
    Write-Host "[FAIL] $Message" -ForegroundColor Red
}

function Write-Info {
    param([string]$Message)
    Write-Host "[INFO] $Message" -ForegroundColor Cyan
}

function Read-SecureToken {
    param([string]$Prompt)

    $Secure = Read-Host $Prompt -AsSecureString

    $Pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)

    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($Pointer)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Pointer)
    }
}

function Invoke-TestRequest {
    param(
        [string]$Url,
        [hashtable]$Headers,
        [string]$Body
    )

    try {
        $Response = Invoke-WebRequest `
            -Uri $Url `
            -Method POST `
            -Headers $Headers `
            -ContentType "application/json" `
            -Body $Body `
            -UseBasicParsing `
            -TimeoutSec 90

        return @{
            StatusCode = [int]$Response.StatusCode
            Content    = [string]$Response.Content
            Error      = $null
        }
    }
    catch {
        $StatusCode = 0
        $Content = ""

        if ($_.Exception.Response) {
            try {
                $StatusCode = [int]$_.Exception.Response.StatusCode
            }
            catch {
                $StatusCode = 0
            }

            try {
                $Reader = New-Object System.IO.StreamReader(
                    $_.Exception.Response.GetResponseStream()
                )

                $Content = $Reader.ReadToEnd()
                $Reader.Close()
            }
            catch {
                $Content = $_.Exception.Message
            }
        }
        else {
            $Content = $_.Exception.Message
        }

        return @{
            StatusCode = $StatusCode
            Content    = $Content
            Error      = $_.Exception.Message
        }
    }
}

# ---------------------------------------------------------------------------
# Test 1 — Unauthenticated request
# ---------------------------------------------------------------------------

Write-Info "Test 1: Checking that authentication is required."

$NoAuthHeaders = @{
    "Accept" = "application/json"
}

$NoAuthBody = '{"confirm":true,"limit":5}'

$NoAuthResult = Invoke-TestRequest `
    -Url $Endpoint `
    -Headers $NoAuthHeaders `
    -Body $NoAuthBody

if ($NoAuthResult.StatusCode -in @(401, 403)) {
    Write-Pass "Unauthenticated request rejected."
}
else {
    Write-Fail "Expected HTTP 401 or 403. Received HTTP $($NoAuthResult.StatusCode)."
}

Write-Host ""

# ---------------------------------------------------------------------------
# Test 2 — Administrator credentials
# ---------------------------------------------------------------------------

Write-Info "Test 2: Enter the Supabase public publishable/anon API key."
Write-Info "This is the public project API key, NOT the service-role key."

$PublishableKey = Read-Host "Supabase publishable/anon API key"

if ([string]::IsNullOrWhiteSpace($PublishableKey)) {
    throw "A Supabase public API key is required."
}

Write-Host ""
Write-Info "Enter a valid signed-in administrator access token."
Write-Info "Do NOT enter a service-role key."

$AccessToken = Read-SecureToken "Administrator access token"

if ([string]::IsNullOrWhiteSpace($AccessToken)) {
    throw "Administrator access token is required."
}

$Headers = @{
    "apikey"        = $PublishableKey
    "Authorization" = "Bearer $AccessToken"
    "Accept"         = "application/json"
}

# ---------------------------------------------------------------------------
# Test 3 — Invalid confirmation
#
# This must be rejected before the recovery worker is invoked.
# ---------------------------------------------------------------------------

Write-Host ""
Write-Info "Test 3: Checking confirmation protection."

$InvalidConfirmationBody = @{
    confirm = $false
    limit   = 5
} | ConvertTo-Json -Compress

$InvalidConfirmationResult = Invoke-TestRequest `
    -Url $Endpoint `
    -Headers $Headers `
    -Body $InvalidConfirmationBody

if ($InvalidConfirmationResult.StatusCode -in @(400, 422)) {
    Write-Pass "Invalid confirmation rejected."
}
elseif ($InvalidConfirmationResult.StatusCode -in @(401, 403)) {
    Write-Fail "Administrator authentication or authorisation failed."
}
else {
    Write-Fail "Unexpected response for invalid confirmation: HTTP $($InvalidConfirmationResult.StatusCode)."
}

# ---------------------------------------------------------------------------
# Test 4 — Valid administrator request
#
# IMPORTANT:
# This invokes the recovery worker and may perform live Daraja STK queries.
# It does not initiate STK Push or write payment/order records.
# ---------------------------------------------------------------------------

Write-Host ""
Write-Host "============================================================"
Write-Host " LIVE VERIFICATION TEST"
Write-Host "============================================================"
Write-Host ""

Write-Host "The next request may query eligible M-Pesa transactions through Daraja."
Write-Host "It does NOT initiate a new payment or update marketplace records."
Write-Host ""

$Approval = Read-Host "Type RUN to execute the live verification test"

if ($Approval -cne "RUN") {
    Write-Info "Live verification test skipped."
    Write-Host ""
    Write-Host "Unauthenticated and invalid-confirmation checks are complete."
    exit 0
}

$ValidBody = @{
    confirm = $true
    limit   = 5
} | ConvertTo-Json -Compress

Write-Info "Sending protected administrator recovery request..."

$ValidResult = Invoke-TestRequest `
    -Url $Endpoint `
    -Headers $Headers `
    -Body $ValidBody

Write-Host ""
Write-Info "HTTP status: $($ValidResult.StatusCode)"

$ResponseObject = $null

if (-not [string]::IsNullOrWhiteSpace($ValidResult.Content)) {
    try {
        $ResponseObject = $ValidResult.Content | ConvertFrom-Json
    }
    catch {
        Write-Fail "The server response was not valid JSON."
        Write-Host $ValidResult.Content
    }
}

if ($ValidResult.StatusCode -eq 200 -and $ResponseObject) {
    Write-Pass "Administrator recovery endpoint returned HTTP 200."

    Write-Host ""
    Write-Host "RECOVERY RESPONSE" -ForegroundColor Cyan
    $ResponseObject | ConvertTo-Json -Depth 12

    # Check common safety indicators where returned by the endpoint.
    $SafetyProperties = @(
        "verification_only",
        "updated_records",
        "writes_performed",
        "payments_updated",
        "orders_updated"
    )

    foreach ($Property in $SafetyProperties) {
        if ($ResponseObject.PSObject.Properties.Name -contains $Property) {
            $Value = $ResponseObject.$Property

            if ($Property -eq "verification_only" -and $Value -eq $true) {
                Write-Pass "verification_only = true."
            }
            elseif ($Property -in @(
                "updated_records",
                "writes_performed",
                "payments_updated",
                "orders_updated"
            ) -and $Value -eq 0) {
                Write-Pass "$Property = 0."
            }
            elseif ($Property -in @(
                "updated_records",
                "writes_performed",
                "payments_updated",
                "orders_updated"
            )) {
                Write-Fail "$Property is not zero. Investigate before production use."
            }
        }
    }

    if ($ResponseObject.success -eq $true) {
        Write-Pass "Recovery worker reported successful completion."
    }
    else {
        Write-Fail "Endpoint responded, but success was not true. Inspect the response."
    }
}
else {
    Write-Fail "Recovery endpoint did not return HTTP 200."
    Write-Host ""
    Write-Host "Response:"
    Write-Host $ValidResult.Content
}

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------

Write-Host ""
Write-Host "============================================================"
Write-Host " TEST FINISHED"
Write-Host "============================================================"
Write-Host ""
Write-Host "Review the output above."
Write-Host "A successful HTTP response alone does not certify the entire"
Write-Host "M-Pesa payment lifecycle or prove callback settlement."
Write-Host ""
Write-Host "No STK Push was initiated by this test script."
Write-Host "No refund was initiated by this test script."
Write-Host ""
