@echo off
setlocal
set "STEP_EXE=%USERPROFILE%\.stepcode\bin\step.exe"
if exist "%STEP_EXE%" goto signin
for /f "delims=" %%P in ('where.exe step.exe 2^>nul') do if not exist "%STEP_EXE%" set "STEP_EXE=%%P"
if exist "%STEP_EXE%" goto signin
echo Step Code is required. Official installer instructions:
echo https://github.com/stepfun-ai/Step-Code#installation
pause
exit /b 1
:signin
cd /d "%USERPROFILE%"
"%STEP_EXE%" login
if errorlevel 1 pause
