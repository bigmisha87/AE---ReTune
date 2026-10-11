@echo off
setlocal enableextensions
title ReTune - CEP install (Windows)

rem =====================================================================
rem  ReTune - After Effects CEP panel installer (Windows)
rem  Double-click this file. It copies the panel into your per-user CEP
rem  extensions folder and enables unsigned extensions, so no admin
rem  rights are needed. Re-running it re-installs cleanly.
rem =====================================================================

set "SRC=%~dp0"
set "DEST=%APPDATA%\Adobe\CEP\extensions\com.misha.retune"

echo.
echo   Installing ReTune for After Effects
echo   --------------------------------------
echo   From: %SRC%
echo   To:   %DEST%
echo.

if not exist "%SRC%CSXS\manifest.xml" (
  echo   ERROR: run this from the ReTune folder
  echo   ^(CSXS\manifest.xml was not found next to this script^).
  echo.
  pause
  exit /b 1
)

if exist "%DEST%" (
  echo   Removing previous install...
  rmdir /S /Q "%DEST%"
)
mkdir "%DEST%" 2>nul

echo   Copying files...
robocopy "%SRC%CSXS"   "%DEST%\CSXS"   /E /NFL /NDL /NJH /NJS /NP >nul
robocopy "%SRC%client" "%DEST%\client" /E /NFL /NDL /NJH /NJS /NP >nul
robocopy "%SRC%host"   "%DEST%\host"   /E /NFL /NDL /NJH /NJS /NP >nul
robocopy "%SRC%engine" "%DEST%\engine" /E /NFL /NDL /NJH /NJS /NP >nul

rem The AI beat model (79MB). Bundled so a fresh machine needs no download;
rem if missing from the bundle, the engine downloads it on first analysis.
if exist "%SRC%model\beat_this_final0.onnx" (
  echo   Installing the beat-detection model...
  mkdir "%APPDATA%\reamix\models" 2>nul
  copy /Y "%SRC%model\beat_this_final0.onnx" "%APPDATA%\reamix\models\" >nul
)

echo   Enabling unsigned extensions (PlayerDebugMode)...
for %%V in (9 10 11 12 13 14) do (
  reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>nul
)

if not exist "%DEST%\engine\calibration_harness.exe" (
  echo.
  echo   NOTE: the Windows audio engine is missing from this package.
  echo         Audio processing will be unavailable.
)

echo.
echo   Done.  Now:
echo     1. Fully quit and reopen After Effects.
echo     2. Window ^> Extensions ^> ReTune
echo.
pause
