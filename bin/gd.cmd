@echo off
rem gd - open a folder (default: current directory) in GitDiff.
rem   gd            open the current directory
rem   gd <path>     open <path> (a file opens its containing folder)
rem Set GITDIFF_EXE to override the location of gitdiff.exe.
rem Ships in <install dir>\bin (added to the user PATH by the installer).
setlocal EnableExtensions DisableDelayedExpansion

if /i "%~1"=="-h" goto :usage
if /i "%~1"=="--help" goto :usage
if /i "%~1"=="/?" goto :usage

set "TARGET=%~1"
if defined TARGET goto :check
rem cmd.exe cannot use a UNC path (\\server\share, \\wsl.localhost\...) as its current
rem directory: it prints a warning and silently switches to %SystemRoot%. Refuse instead
rem of opening C:\Windows.
if /i "%CD%"=="%SystemRoot%" (
  echo gd: cannot determine the current directory ^(UNC / network paths are not supported by cmd.exe^). 1>&2
  echo gd: pass the path explicitly, e.g.  gd \\wsl.localhost\Ubuntu\home\me\repo 1>&2
  exit /b 1
)
set "TARGET=."

:check

if exist "%TARGET%\*" goto :resolve
if exist "%TARGET%" (
  rem A file: use its containing folder.
  for %%I in ("%TARGET%") do set "TARGET=%%~dpI"
  goto :resolve
)
echo gd: path not found: "%TARGET%" 1>&2
exit /b 1

:resolve
for %%I in ("%TARGET%") do set "DIR=%%~fI"
rem A trailing backslash would escape the closing quote of the argument, so end with a dot instead.
if "%DIR:~-1%"=="\" set "DIR=%DIR%."

set "EXE="
if defined GITDIFF_EXE if exist "%GITDIFF_EXE%" set "EXE=%GITDIFF_EXE%"
rem Bundled launcher: <install dir>\bin\gd.cmd next to <install dir>\gitdiff.exe.
if not defined EXE if exist "%~dp0..\gitdiff.exe" for %%I in ("%~dp0..\gitdiff.exe") do set "EXE=%%~fI"
if not defined EXE if exist "%LOCALAPPDATA%\GitDiff\gitdiff.exe" set "EXE=%LOCALAPPDATA%\GitDiff\gitdiff.exe"
if not defined EXE if exist "%LOCALAPPDATA%\Programs\GitDiff\gitdiff.exe" set "EXE=%LOCALAPPDATA%\Programs\GitDiff\gitdiff.exe"
if not defined EXE if exist "%ProgramFiles%\GitDiff\gitdiff.exe" set "EXE=%ProgramFiles%\GitDiff\gitdiff.exe"
if not defined EXE (
  echo gd: gitdiff.exe not found. Install GitDiff first, or set GITDIFF_EXE. 1>&2
  exit /b 1
)

start "" "%EXE%" "%DIR%"
exit /b 0

:usage
echo Usage: gd [path]
echo Open [path] (default: current directory) in GitDiff.
exit /b 0
