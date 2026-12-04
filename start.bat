@echo off
rem Starts Job Hunter and opens it in the browser. Keep this window open while you use the app.
rem Type "restart" (or "r") in this window to restart the server, "exit" (or "q") to stop it.
chcp 65001 >nul
cd /d "%~dp0"
rem Lets the web page's "Restart server" button work: this script starts the server again.
set JOB_HUNTER_SUPERVISED=1
rem Release archives carry their own Node.js in the runtime folder; a git clone uses the Node.js installed on this computer.
if exist "runtime\node.exe" (
  set "NODE=%~dp0runtime\node.exe"
) else (
  set "NODE=node"
  where node >nul 2>nul || (echo Node.js not found. Install it from https://nodejs.org & pause & exit /b 1)
)
rem First run on Node.js 20+: adds the optional form-filling engine (Playwright, no browser download).
rem Release archives already have it. A failure (offline, no npm) never blocks the start.
if exist "node_modules\playwright-core" goto engine_done
"%NODE%" -e "process.exit(+process.versions.node.split('.')[0]>=20?0:1)" >nul 2>nul || goto engine_done
where npm >nul 2>nul || goto engine_done
echo Installing the form-filling engine (one time, ~8 MB)...
rem npm exits 0 when an optional package fails to install, so check the folder too.
call npm install --omit=dev --no-audit --no-fund --no-package-lock --loglevel=error >nul 2>nul
if not exist "node_modules\playwright-core" echo Could not install it; forms will be filled by the built-in engine.
:engine_done
"%NODE%" server.js --open
:loop
rem Exit code 75 = restart requested from the console.
if %errorlevel%==75 (
  "%NODE%" server.js
  goto loop
)
pause
