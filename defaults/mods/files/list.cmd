@echo off
rem The Files panel's lister on Windows (main.js), run in the folder to list: every name, then the
rem folders among them, then each link or other reparse point with whether it leads to a folder
rem now (D:, it can be entered) or not (F: a file link, or a dangling one). cmd starts in tens of
rem milliseconds; PowerShell took seconds. UTF-8 out; no eol, so names starting with ; are kept.
chcp 65001 >nul
dir /a /b 2>nul
echo ::D::
dir /a:d /b 2>nul
echo ::L::
for /f delims^=^ eol^= %%i in ('dir /a:l /b 2^>nul') do pushd "%%i" 2>nul && ((echo D:%%i)& popd) || echo F:%%i
exit /b 0
