@echo off
setlocal
title Kimi - Membership account
set "KIMI_MODEL_NAME="
set "kimiBinary=%USERPROFILE%\.kimi-code\bin\kimi.exe"
if not exist "%kimiBinary%" set "kimiBinary=kimi.exe"
echo Kimi Code - membership account. In Kimi, /usage shows account quota.
powershell.exe -NoLogo -NoProfile -Command "$cli=$env:kimiBinary; $model='kimi-code/kimi-for-coding'; foreach($line in (& $cli provider list 2>$null)){if($line -match '^Default model:\s*(kimi-code/[a-zA-Z0-9._-]+)\s*$'){$model=$Matches[1]}}; & $cli -m $model; exit $LASTEXITCODE"
if errorlevel 1 pause
