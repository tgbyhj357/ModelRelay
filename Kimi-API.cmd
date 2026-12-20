@echo off
setlocal
title Kimi - Open Platform API
if not defined LOCALAPPDATA goto :unavailable
set "KIMI_CODE_HOME=%LOCALAPPDATA%\ModelRelay\KimiPlatform"
set "KIMI_MODEL_NAME="
set "kimiBinary=%USERPROFILE%\.kimi-code\bin\kimi.exe"
if not exist "%kimiBinary%" set "kimiBinary=kimi.exe"
echo Kimi Open Platform - pay as you go.
echo In Kimi, enter /login and select "Kimi Platform API key".
echo Enter your key in Kimi's credential prompt.
"%kimiBinary%"
if errorlevel 1 pause
exit /b
:unavailable
echo LOCALAPPDATA is unavailable. Cannot select the separate API profile.
pause
exit /b 1
