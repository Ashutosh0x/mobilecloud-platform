@echo off
REM MobileCloud portable node - runs the supervisor in the foreground.
REM This is a diagnostic tool: the supported way to run the node is the
REM installed Windows service, which starts automatically at boot.
setlocal
set "MOBILECLOUD_SUPERVISOR_CONFIG=%~dp0config\mobilecloud-supervisor.toml"
"%~dp0bin\mobilecloudctl.exe" diagnose
echo.
echo Starting the supervisor in the foreground. Press Ctrl+C to stop.
"%~dp0bin\mobilecloud-supervisor.exe" --console
endlocal
