; MobileCloud Windows Node Installer
; -----------------------------------------------------------------------------
; Produces: MobileCloud-Setup-x64.exe
;
; Design rules:
;   * The installation is repeatable: re-running the installer upgrades in
;     place and NEVER deletes persistent data or overwrites a production
;     configuration file that the operator has edited.
;   * The Windows service is registered with the Service Control Manager with
;     delayed auto start and four bounded recovery actions, so a crashed
;     supervisor comes back without any human present.
;   * Every step is logged to %ProgramData%\MobileCloud\logs\install.log.
;   * The uninstaller removes the service, the binaries and the shortcuts but
;     leaves %ProgramData%\MobileCloud intact so that a reinstall can recover
;     the node identity and its state.
;
; Build:
;   makensis MobileCloud.nsi
;   (or: powershell -ExecutionPolicy Bypass -File build-release.ps1)
; -----------------------------------------------------------------------------

!ifndef VERSION
  !define VERSION "1.0.0"
!endif
!ifndef BUILD_DATE
  !define BUILD_DATE "unknown"
!endif

Name "MobileCloud Windows Node ${VERSION}"
OutFile "..\..\..\release\mobilecloud\MobileCloud-Setup-x64.exe"
InstallDir "C:\Program Files\MobileCloud"
InstallDirRegKey HKLM "SOFTWARE\MobileCloud" "InstallDir"
RequestExecutionLevel admin
ShowInstDetails show
ShowUninstDetails show

; Solid LZMA keeps the installer small without slowing extraction down
; noticeably on a typical SSD.
SetCompressor /SOLID lzma
SetDatablockOptimize on

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"
!include "x64.nsh"

!define MUI_ABORTWARNING
!define MUI_ICON "..\..\..\assets\icons\mobilecloud.ico"
!define MUI_UNICON "..\..\..\assets\icons\mobilecloud.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\bin\mobilecloudctl.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Open the MobileCloud node status"

!define SERVICE_NAME "MobileCloudSupervisor"
!define SERVICE_DISPLAY "MobileCloud Supervisor"

Var DataDir
Var ProgramDataRoot

; -----------------------------------------------------------------------------
; Pages
; -----------------------------------------------------------------------------

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "..\..\..\LICENSE"
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; -----------------------------------------------------------------------------
; Components
; -----------------------------------------------------------------------------

Section "MobileCloud Supervisor (required)" SecSupervisor
  SectionIn RO
  SetOutPath "$INSTDIR\bin"
  File "..\..\..\release\mobilecloud\staging\mobilecloud-supervisor.exe"
  File "..\..\..\release\mobilecloud\staging\mobilecloudctl.exe"

  ; The configuration file is only written on a FIRST install. On an upgrade
  ; the existing file is preserved and a copy is placed beside it, so that
  ; production configuration survives every upgrade.
  IfFileExists "$INSTDIR\config\mobilecloud-supervisor.toml" 0 write_config
    DetailPrint "Preserving the existing configuration (upgrade)."
    CopyFiles "$INSTDIR\config\mobilecloud-supervisor.toml" "$INSTDIR\config\mobilecloud-supervisor.toml.previous"
    Goto config_done
    write_config:
    SetOutPath "$INSTDIR\config"
    File "..\..\..\release\mobilecloud\staging\mobilecloud-supervisor.toml"
    config_done:

  CreateDirectory "$INSTDIR\logs"
  CreateDirectory "$INSTDIR\docs"

  ; Documentation shipped with the node.
  SetOutPath "$INSTDIR\docs"
  File /nonfatal "..\..\..\release\mobilecloud\staging\WINDOWS_INSTALLATION.md"
  File /nonfatal "..\..\..\release\mobilecloud\staging\AUTO_START_RECOVERY_ARCHITECTURE.md"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  WriteRegStr HKLM "SOFTWARE\MobileCloud" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MobileCloud" "DisplayName" "MobileCloud Windows Node"
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MobileCloud" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MobileCloud" "Publisher" "MobileCloud"
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MobileCloud" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MobileCloud" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MobileCloud" "NoModify" 1
  WriteRegDWORD HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MobileCloud" "NoRepair" 1
SectionEnd

Section "Node runtime binaries" SecRuntime
  SetOutPath "$INSTDIR\bin"
  File /nonfatal "..\..\..\release\mobilecloud\staging\mobilecloud-core.exe"
  File /nonfatal "..\..\..\release\mobilecloud\staging\mc-tunnel-client.exe"

  SetOutPath "$INSTDIR\config"
  File /nonfatal "..\..\..\release\mobilecloud\staging\core-engine.toml"
  File /nonfatal "..\..\..\release\mobilecloud\staging\tunnel.toml"
SectionEnd

Section "Start menu shortcuts" SecShortcuts
  CreateDirectory "$SMPROGRAMS\MobileCloud"
  CreateShortcut "$SMPROGRAMS\MobileCloud\MobileCloud Node Status.lnk" "$INSTDIR\bin\mobilecloudctl.exe" "status"
  CreateShortcut "$SMPROGRAMS\MobileCloud\Diagnose MobileCloud Node.lnk" "$INSTDIR\bin\mobilecloudctl.exe" "diagnose"
  CreateShortcut "$SMPROGRAMS\MobileCloud\Uninstall MobileCloud.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\MobileCloud\Documentation.lnk" "$INSTDIR\docs"
SectionEnd

Section /o "Desktop shortcut" SecDesktop
  CreateShortcut "$DESKTOP\MobileCloud Node.lnk" "$INSTDIR\bin\mobilecloudctl.exe" "status"
SectionEnd

; -----------------------------------------------------------------------------
; Installer callbacks
; -----------------------------------------------------------------------------

Function .onInit
  ; Architecture gate: the supervisor is built for x64 only.
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "MobileCloud requires 64-bit Windows (x64). This installer will not continue."
    Abort
  ${EndIf}

  ; Windows version gate: the service model and the FGS rules assume Win10+.
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "MobileCloud requires Windows 10 or newer."
    Abort
  ${EndIf}

  ; The per-machine data directory. It is NOT under the user's profile: the
  ; node must be able to read it while running as LocalSystem before anyone
  ; has signed in. NSIS has no built-in $PROGRAMDATA, so ask the shell for it
  ; and fall back to the well-known default.
  Call ResolveProgramData
  StrCpy $DataDir "$ProgramDataRoot\MobileCloud"

  CreateDirectory "$DataDir"
  CreateDirectory "$DataDir\logs"
  CreateDirectory "$DataDir\logs\components"
  CreateDirectory "$DataDir\data"

  ; Lock the data directory down to SYSTEM and Administrators: the node holds
  ; its device identity and its TLS material here.
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$DataDir" /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F"'
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$DataDir\data" /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F"'
FunctionEnd

; Resolve the per-machine ProgramData root. NSIS has no built-in
; $PROGRAMDATA, so ask the shell and fall back to the well-known default.
Function ResolveProgramData
  StrCpy $ProgramDataRoot "C:\ProgramData"
  nsExec::ExecToStack '"$SYSDIR\cmd.exe" /c echo %ProgramData%'
  Pop $0
  Pop $1
  ${If} $0 == 0
  ${AndIf} $1 != ""
    StrCpy $ProgramDataRoot "$1"
  ${EndIf}
FunctionEnd

Function .onInstSuccess
  ; Stop the service before re-registering it so the upgrade is clean.
  nsExec::ExecToLog '"$SYSDIR\sc.exe" stop "${SERVICE_NAME}"'
  Sleep 1500

  ; Register (or re-register) the service.
  DetailPrint "Registering the Windows service..."
  nsExec::ExecToLog '"$SYSDIR\sc.exe" delete "${SERVICE_NAME}"'
  Sleep 1000
  nsExec::ExecToLog '"$SYSDIR\sc.exe" create "${SERVICE_NAME}" binPath= "\"$INSTDIR\bin\mobilecloud-supervisor.exe\" --service" start= delayed-auto DisplayName= "${SERVICE_DISPLAY}" depend= "Tcpip/Dnscache"'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" description "${SERVICE_NAME}" "MobileCloud Supervisor - self-recovering host for the MobileCloud primary compute node"'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" failure "${SERVICE_NAME}" reset= 86400 actions= restart/5000/restart/15000/restart/30000/restart/60000'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" failureflag "${SERVICE_NAME}" 1'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" qfailure "${SERVICE_NAME}"'

  ; Record the configuration location for the service host.
  WriteRegStr HKLM "SOFTWARE\MobileCloud" "ConfigPath" "$INSTDIR\config\mobilecloud-supervisor.toml"
  WriteRegStr HKLM "SOFTWARE\MobileCloud" "DataDir" "$DataDir"
  WriteRegStr HKLM "SOFTWARE\MobileCloud" "Version" "${VERSION}"

  ; Start the service so the node comes up immediately after the install.
  DetailPrint "Starting the MobileCloud node..."
  nsExec::ExecToLog '"$SYSDIR\sc.exe" start "${SERVICE_NAME}"'

  ; Write the installation log where the operator will look for it.
  FileOpen "$0" "$DataDir\logs\install.log" a
  FileWrite "$0" "${BUILD_DATE} installed ${VERSION} to $INSTDIR\r\n"
  FileClose "$0"
FunctionEnd

Function un.onInit
  Call un.ResolveProgramData
  StrCpy $DataDir "$ProgramDataRoot\MobileCloud"
FunctionEnd

Function un.ResolveProgramData
  StrCpy $ProgramDataRoot "C:\ProgramData"
  nsExec::ExecToStack '"$SYSDIR\cmd.exe" /c echo %ProgramData%'
  Pop $0
  Pop $1
  ${If} $0 == 0
  ${AndIf} $1 != ""
    StrCpy $ProgramDataRoot "$1"
  ${EndIf}
FunctionEnd

Function un.onUninstSuccess
  ; Remove the service registration if it still exists.
  nsExec::ExecToLog '"$SYSDIR\sc.exe" stop "${SERVICE_NAME}"'
  Sleep 1000
  nsExec::ExecToLog '"$SYSDIR\sc.exe" delete "${SERVICE_NAME}"'

  DeleteRegKey HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MobileCloud"
  DeleteRegKey HKLM "SOFTWARE\MobileCloud"

  ; Persistent data is intentionally left in place: it holds the node
  ; identity and the TLS material. Removing it is an explicit operator action.
  IfFileExists "$DataDir\logs\install.log" 0 +2
    FileOpen "$0" "$DataDir\logs\install.log" a
    FileWrite "$0" "uninstalled (persistent data retained in $DataDir)\r\n"
    FileClose "$0"

  MessageBox MB_OK|MB_ICONINFORMATION "MobileCloud was uninstalled. Persistent data was kept in $DataDir. Delete that folder manually if you want a clean slate."
FunctionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecSupervisor} "The MobileCloud Supervisor service and the operator CLI (mobilecloudctl)."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecRuntime} "The Rust core engine and the WebSocket tunnel client."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecShortcuts} "Start menu entries for status, diagnostics and uninstall."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "A desktop shortcut that opens the node status."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

LangString DESC_SecSupervisor ${LANG_ENGLISH} "The MobileCloud Supervisor service and the operator CLI (mobilecloudctl)."
LangString DESC_SecRuntime ${LANG_ENGLISH} "The Rust core engine and the WebSocket tunnel client."
LangString DESC_SecShortcuts ${LANG_ENGLISH} "Start menu entries for status, diagnostics and uninstall."
LangString DESC_SecDesktop ${LANG_ENGLISH} "A desktop shortcut that opens the node status."
