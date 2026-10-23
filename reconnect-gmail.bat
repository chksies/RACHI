@echo off
rem Signs RACHI back in to Gmail. Run this when the dashboard says your Gmail login expired.
rem Your browser opens; approve the read-only request. A running RACHI picks the new login up by itself.
cd /d "%~dp0"
call npm run auth
echo.
pause
