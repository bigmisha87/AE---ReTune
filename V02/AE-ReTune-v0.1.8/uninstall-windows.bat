@echo off
setlocal enableextensions
title ReTune - CEP uninstall (Windows)

set "DEST=%APPDATA%\Adobe\CEP\extensions\com.misha.retune"

echo.
echo   Removing ReTune from After Effects
echo   ------------------------------------
echo   %DEST%
echo.

if exist "%DEST%" (
  rmdir /S /Q "%DEST%"
  echo   Removed.
) else (
  echo   Not installed - nothing to remove.
)

echo.
echo   (The beat model in %%APPDATA%%\reamix\models is shared with other
echo    tools and was left in place. Delete it manually if unwanted.)
echo.
pause
