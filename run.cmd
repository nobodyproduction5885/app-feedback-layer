@echo off
setlocal
where node >nul 2>nul || (
  echo Feedback Layer requires Node.js 22.5 or newer.
  exit /b 1
)
for /f "tokens=1,2 delims=." %%A in ('node -p "process.versions.node"') do (
  set "NODE_MAJOR=%%A"
  set "NODE_MINOR=%%B"
)
if %NODE_MAJOR% LSS 22 goto :oldnode
if %NODE_MAJOR% EQU 22 if %NODE_MINOR% LSS 5 goto :oldnode
node --no-warnings "%~dp0src\server\index.mjs" --open
exit /b %ERRORLEVEL%

:oldnode
echo Feedback Layer requires Node.js 22.5 or newer. Found %NODE_MAJOR%.%NODE_MINOR%.
exit /b 1
