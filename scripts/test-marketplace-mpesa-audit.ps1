
# ============================================================================
# MEI ONE MARKETPLACE
# FILE 38 — M-PESA AUDIT API RUNTIME TEST
#
# Path:
# scripts/test-marketplace-mpesa-audit.ps1
#
# Tests:
# - Audit Edge Function availability
# - Administrator JWT authentication
# - Audit API response
# - Pagination structure
# - Summary structure
# - Record structure
#
# READ-ONLY: No database updates or payment operations.
# ============================================================================

$ErrorActionPreference = "Stop"

$ProjectRef = "tsvejnzxrxrrecgquxbq"

$FunctionUrl = "https://$ProjectRef.supabase.co/functions/v1/marketplace-mpesa-audit"

Write-Host ""
Write-Host "==================================================" -ForegroundColor Cyan
Write-Host " MEI ONE — M-PESA AUDIT API TEST" -ForegroundColor Cyan
Write-Host "==================================================" -ForegroundColor Cyan
Write-Host ""

Write-Host "This test requires an authenticated administrator access token." -ForegroundColor Yellow
Write-Host "Do not enter your service-role key." -ForegroundColor Yellow
Write-Host ""

$SecureToken = Read-Host "Paste your administrator access token" -AsSecureString

$Pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureToken)

try {
    $AccessToken = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($Pointer)
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Pointer)
}

if ([string]::IsNullOrWhiteSpace($AccessToken)) {
    throw "No access token supplied."
}

$Headers = @{
    "Authorization" = "Bearer $AccessToken"
    "Content-Type"  = "application/json"
}

$Body = @{
    limit  = 10
    offset = 0
} | ConvertTo-Json

Write-Host ""
Write-Host "Calling M-Pesa audit function..." -ForegroundColor Cyan

try {
    $Response = Invoke-RestMethod `
        -Uri $FunctionUrl `
        -Method POST `
        -Headers $Headers `
        -Body $Body `
        -TimeoutSec 45

    Write-Host ""
    Write-Host "[PASS] Audit function returned a response." -ForegroundColor Green

    if ($Response.success -ne $true) {
        throw "The API did not return success=true."
    }

    Write-Host "[PASS] API success flag is true." -ForegroundColor Green

    if ($null -eq $Response.records) {
        throw "Missing records array in API response."
    }

    Write-Host "[PASS] Records field exists." -ForegroundColor Green

    if ($null -eq $Response.pagination) {
        throw "Missing pagination object."
    }

    Write-Host "[PASS] Pagination object exists." -ForegroundColor Green

    if ($null -eq $Response.summary) {
        throw "Missing summary object."
    }

    Write-Host "[PASS] Summary object exists." -ForegroundColor Green

    Write-Host ""
    Write-Host "---------------- AUDIT SUMMARY ----------------" -ForegroundColor Cyan

    Write-Host "Records returned: $(@($Response.records).Count)"
    Write-Host "Total records: $($Response.pagination.total)"
    Write-Host "Has more pages: $($Response.pagination.has_more)"

    Write-Host ""
    Write-Host "Summary:"
    $Response.summary | Format-List

    Write-Host ""
    Write-Host "---------------- RESULT ----------------" -ForegroundColor Cyan

    Write-Host "[PASS] Authenticated audit API test completed." -ForegroundColor Green

    Write-Host ""
    Write-Host "Important:"
    Write-Host "- This test does not prove that every finding is correct."
    Write-Host "- It does not test Safaricom callback delivery."
    Write-Host "- It does not modify payments or marketplace orders."
}
catch {
    Write-Host ""
    Write-Host "[FAIL] M-Pesa audit API test failed." -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Red

    if ($_.Exception.Response) {
        try {
            $Reader = New-Object System.IO.StreamReader(
                $_.Exception.Response.GetResponseStream()
            )

            $ErrorBody = $Reader.ReadToEnd()

            Write-Host ""
            Write-Host "Server response:" -ForegroundColor Yellow
            Write-Host $ErrorBody
        }
        catch {
            Write-Host "Could not read the server error body."
        }
    }

    exit 1
}
finally {
    $AccessToken = $null
    $SecureToken = $null
}

Write-Host ""
Write-Host "Test finished." -ForegroundColor Cyan
