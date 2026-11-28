
@echo off
setlocal EnableExtensions
title MEI ONE - M-Pesa Recovery Test

REM ============================================================================
REM MEI ONE MARKETPLACE
REM FILE 41 - M-PESA RECOVERY OPERATIONS TEST
REM
REM Path:
REM scripts\test-marketplace-mpesa-recovery.cmd
REM
REM Requirements:
REM - Windows CMD
REM - curl.exe
REM - File 39 deployed
REM
REM This test does not initiate STK Push or make payments.
REM The live test can query Safaricom Daraja for eligible transactions.
REM ============================================================================

set "PROJECT_REF=tsvejnzxrxrrecgquxbq"
set "ENDPOINT=https://%PROJECT_REF%.supabase.co/functions/v1/marketplace-mpesa-recovery-admin"

echo.
echo ============================================================
echo MEI ONE - M-PESA RECOVERY OPERATIONS TEST
echo ============================================================
echo.

where curl.exe >nul 2>&1
if errorlevel 1 (
    echo [FAIL] curl.exe was not found.
    echo Windows 10 normally includes curl.exe.
    goto :FAILED
)

echo [PASS] curl.exe is available.
echo.

REM ============================================================================
REM TEST 1 - UNAUTHENTICATED REQUEST
REM ============================================================================

echo TEST 1 - Checking authentication protection...
echo.

curl.exe -sS -o "%TEMP%\mei_recovery_noauth.txt" -w "HTTP_STATUS:%%{http_code}" ^
-X POST "%ENDPOINT%" ^
-H "Content-Type: application/json" ^
-d "{\"confirm\":true,\"limit\":5}" 

echo.
echo.

findstr /i /c:"401" /c:"403" "%TEMP%\mei_recovery_noauth.txt" >nul

if errorlevel 1 (
    echo [INFO] Inspect the HTTP status above.
    echo The endpoint should reject requests without authentication.
) else (
    echo [INFO] Authentication rejection text detected.
)

echo.
echo Response body:
type "%TEMP%\mei_recovery_noauth.txt"
echo.
echo.

REM ============================================================================
REM TEST 2 - ENTER PUBLIC API KEY
REM ============================================================================

echo TEST 2 - Administrator authentication
echo.
echo Enter your Supabase PUBLIC publishable/anon API key.
echo Do NOT enter your service-role key.
echo.

set /p "API_KEY=Supabase public API key: "

if "%API_KEY%"=="" (
    echo [FAIL] API key cannot be empty.
    goto :FAILED
)

echo.
echo Enter a valid signed-in administrator access token.
echo Do NOT enter a service-role key.
echo.

set /p "ACCESS_TOKEN=Administrator access token: "

if "%ACCESS_TOKEN%"=="" (
    echo [FAIL] Access token cannot be empty.
    goto :FAILED
)

REM ============================================================================
REM TEST 3 - INVALID CONFIRMATION
REM ============================================================================

echo.
echo TEST 3 - Checking confirmation protection...
echo.

curl.exe -sS -o "%TEMP%\mei_recovery_invalid.txt" -w "HTTP_STATUS:%%{http_code}" ^
-X POST "%ENDPOINT%" ^
-H "apikey: %API_KEY%" ^
-H "Authorization: Bearer %ACCESS_TOKEN%" ^
-H "Content-Type: application/json" ^
-d "{\"confirm\":false,\"limit\":5}"

echo.
echo.

echo Response body:
type "%TEMP%\mei_recovery_invalid.txt"
echo.
echo.

REM ============================================================================
REM TEST 4 - OPTIONAL LIVE VERIFICATION
REM ============================================================================

echo ============================================================
echo LIVE VERIFICATION TEST
echo ============================================================
echo.
echo The next request invokes the recovery worker.
echo It may query Safaricom Daraja for eligible transactions.
echo.
echo It does NOT initiate STK Push.
echo It does NOT issue refunds.
echo It does NOT update marketplace payment or order records.
echo.

set "APPROVAL="
set /p "APPROVAL=Type RUN to execute live verification, or press Enter to skip: "

if /i not "%APPROVAL%"=="RUN" (
    echo.
    echo [INFO] Live verification skipped.
    goto :FINISH
)

echo.
echo Sending protected administrator request...
echo.

curl.exe -sS --max-time 90 ^
-o "%TEMP%\mei_recovery_result.txt" ^
-w "HTTP_STATUS:%%{http_code}" ^
-X POST "%ENDPOINT%" ^
-H "apikey: %API_KEY%" ^
-H "Authorization: Bearer %ACCESS_TOKEN%" ^
-H "Content-Type: application/json" ^
-d "{\"confirm\":true,\"limit\":5}"

if errorlevel 1 (
    echo.
    echo [FAIL] HTTP request failed or timed out.
    goto :FAILED
)

echo.
echo.
echo ============================================================
echo RECOVERY RESPONSE
echo ============================================================
echo.

if exist "%TEMP%\mei_recovery_result.txt" (
    type "%TEMP%\mei_recovery_result.txt"
)

echo.
echo.
echo Review the response carefully.
echo Confirm success and verification-only safety indicators.
echo.

:FINISH
echo ============================================================
echo TEST FINISHED
echo ============================================================
echo.
echo No STK Push was initiated by this script.
echo No refund was initiated by this script.
echo.
echo Delete temporary response files after reviewing them.
echo.
goto :CLEANUP

:FAILED
echo.
echo ============================================================
echo TEST STOPPED
echo ============================================================
echo Check the error and correct the configuration before retrying.
echo.

:CLEANUP
del "%TEMP%\mei_recovery_noauth.txt" >nul 2>&1
del "%TEMP%\mei_recovery_invalid.txt" >nul 2>&1
del "%TEMP%\mei_recovery_result.txt" >nul 2>&1

set "API_KEY="
set "ACCESS_TOKEN="
set "APPROVAL="

endlocal
exit /b 0
