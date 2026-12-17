; The stock wizard appends the product name to the chosen directory and caches
; the installer outside it. Use its payload, shortcut and removal macros directly.
!include MUI2.nsh
!include nsDialogs.nsh
!include FileFunc.nsh
!include Sections.nsh
!include Win\COM.nsh
!include common.nsh
!include installer.nsh

RequestExecutionLevel user
; A trailing separator keeps Browse from appending "Terret" to a selected root.
InstallDir "$LOCALAPPDATA\${PRODUCT_FILENAME}\"
!define UNINSTALL_REGISTRY_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}"
!define INSTALL_REGISTRY_KEY "${UNINSTALL_REGISTRY_KEY}"

Var installMode
Var appExe
Var oldApp
Var targetDir
Var stageDir
Var skipStartMenu
Var oldStartMenuLink
Var newStartMenuLink
Var oldDesktopLink
Var newDesktopLink
Var oldShortcutName
Var oldMenuDirectory
; installer.nsh reads this global inside addStartMenuLink.
Var keepShortcuts
Var deleteDataCheckbox
Var deleteData

!define MUI_PAGE_CUSTOMFUNCTION_PRE chooseRoot
!define MUI_DIRECTORYPAGE_TEXT_TOP "Choose the Terret folder. Setup installs the program in app\ and Terret keeps your work in data\."
!insertmacro MUI_PAGE_DIRECTORY
!define MUI_COMPONENTSPAGE_NODESC
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Start Terret"
!define MUI_FINISHPAGE_RUN_FUNCTION startTerret
!insertmacro MUI_PAGE_FINISH
UninstPage custom un.confirmRemoval un.readRemovalChoice
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH
!insertmacro addLangs

Function chooseRoot
  ; Reuse the registered root in either version direction so the store stays attached.
  StrCmp $oldApp "" +2
  Abort
FunctionEnd

Function startTerret
  ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" ""
FunctionEnd

Function .onInstSuccess
  ${If} ${Silent}
  ${AndIf} ${isUpdated}
  ${AndIf} ${isForceRun}
    Call startTerret
  ${EndIf}
FunctionEnd

Function un.confirmRemoval
  !insertmacro MUI_HEADER_TEXT "Uninstall Terret" "Choose Uninstall to remove Terret from this computer."
  nsDialogs::Create 1018
  Pop $0
  StrCmp $0 error 0 +2
  Quit
  ${NSD_CreateLabel} 0 0 100% 28u "Program folder:$\r$\n$INSTDIR"
  Pop $0
  ${IfNot} ${isUpdated}
    ${GetParent} "$INSTDIR" $0
    ${NSD_CreateCheckbox} 0 38u 100% 14u "Also delete my Terret data"
    Pop $deleteDataCheckbox
    ${NSD_CreateLabel} 12u 54u 95% 60u "Deletes $0\data: your chat list, drafts and backups, files in chats without a project, and uncommitted changes in worktree sessions.$\r$\n$\r$\nYour project folders and the CLIs' own history are kept."
    Pop $0
  ${EndIf}
  nsDialogs::Show
FunctionEnd

Function un.readRemovalChoice
  ${IfNot} ${isUpdated}
    ${NSD_GetState} $deleteDataCheckbox $deleteData
  ${EndIf}
FunctionEnd

; Electron reads the activator from Terret.lnk and accepts the existing link
; when its AUMID, CLSID, target and working directory match.
Function setToastActivator
  System::Call 'shell32::SHGetPropertyStoreFromParsingName(w "$newStartMenuLink", p 0, i 2, g "${IID_IPropertyStore}", *p .r1)i.r0'
  StrCmp $0 0 +2
  Goto failed
  System::Alloc 20 ; PROPERTYKEY
  Pop $2
  System::Alloc 24 ; PROPVARIANT
  Pop $3
  System::Call 'propsys::PSGetPropertyKeyFromName(w "System.AppUserModel.ToastActivatorCLSID", p r2)i.r0'
  StrCmp $0 0 +2
  Goto release
  System::Call 'propsys::InitPropVariantFromCLSID(g "{${APP_GUID}}", p r3)i.r0'
  StrCmp $0 0 +2
  Goto release
  ${IPropertyStore::SetValue} $1 '($2,$3).r0'
  System::Call 'ole32::PropVariantClear(p r3)'
  StrCmp $0 0 +2
  Goto release
  ${IPropertyStore::Commit} $1 '.r0'
  release:
  System::Free $3
  System::Free $2
  ${IUnknown::Release} $1 ""
  StrCmp $0 0 done
  failed:
    MessageBox MB_OK|MB_ICONSTOP "Setup could not set the notification identity on $newStartMenuLink." /SD IDOK
    SetErrorLevel 2
    Abort
  done:
FunctionEnd

!macro customCheckAppRunning
  checkAgain:
  ; Windowless server, terminal worker and tray launches have the same image name.
  ; Setup may start before the last Electron process exits.
  StrCpy $R8 0
  ${If} ${isUpdated}
    StrCpy $R8 40
  ${EndIf}
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "try { $$n=$R8; while ([Diagnostics.Process]::GetProcessesByName('${PRODUCT_FILENAME}').Count) { if ($$n -le 0) { exit 1 }; $$n--; Start-Sleep -Milliseconds 250 }; exit 0 } catch { exit 2 }"`
  Pop $0
  StrCmp $0 0 ready
  StrCpy $1 "Choose Quit Terret from the tray menu, then click Retry."
  StrCmp $0 1 +2
  StrCpy $1 "Setup could not check for running Terret processes. Click Retry to check again."
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$1" /SD IDCANCEL IDRETRY checkAgain
  ; 3 means Terret is still running (winget: packageInUse); 2 stays a setup failure.
  StrCpy $2 2
  StrCmp $0 1 0 +2
  StrCpy $2 3
  SetErrorLevel $2
  Quit
  ready:
!macroend
!include allowOnlyOneInstallerInstance.nsh

Section "Terret" program
  SectionIn RO
  ; GetFullPathName empties a path that doesn't exist yet, so build app\ by hand.
  StrCpy $0 $INSTDIR 1 -1
  StrCmp $0 "\" 0 +2
  StrCpy $INSTDIR $INSTDIR -1
  StrCpy $targetDir "$INSTDIR\app"
  !insertmacro customCheckAppRunning
  InitPluginsDir

  ; Stage beside app\ so the final rename stays on the same volume. Leave
  ; the running version intact if extraction or validation fails.
  ClearErrors
  CreateDirectory "$INSTDIR"
  IfErrors replacementFailed
  GetTempFileName $stageDir "$INSTDIR"
  IfErrors replacementFailed
  Delete "$stageDir"
  StrCpy $INSTDIR "$stageDir"
  SetOutPath "$INSTDIR"
  IfErrors replacementFailed
  !insertmacro extractEmbeddedAppPackage
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" +2
  Goto replacementFailed
  IfFileExists "$INSTDIR\resources\app.asar" +2
  Goto replacementFailed
  IfFileExists "$INSTDIR\resources\app-update.yml" +2
  Goto replacementFailed
  IfFileExists "$INSTDIR\resources\server\server.mjs" +2
  Goto replacementFailed
  IfFileExists "$INSTDIR\resources\server\terminal-worker.mjs" +2
  Goto replacementFailed
  ClearErrors
  WriteUninstaller "$INSTDIR\${UNINSTALL_FILENAME}"
  IfErrors replacementFailed
  SetOutPath "$PLUGINSDIR"
  ${If} $oldApp != ""
    ; The old build owns removal. _?= must point at app\, even on downgrade.
    ClearErrors
    CopyFiles /SILENT "$oldApp\${UNINSTALL_FILENAME}" "$PLUGINSDIR\previous.exe"
    IfErrors replacementFailed
    ExecWait '"$PLUGINSDIR\previous.exe" /S --updated _?=$oldApp' $0
    IfErrors replacementFailed
    StrCmp $0 0 +2
    Goto replacementFailed
  ${EndIf}
  ; Never adopt an unrelated app\ or overlay a partially removed installation.
  IfFileExists "$targetDir\*.*" replacementFailed
  ClearErrors
  Rename "$stageDir" "$targetDir"
  IfErrors replacementFailed
  StrCpy $INSTDIR "$targetDir"
  SetOutPath "$INSTDIR"
  StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  !insertmacro setLinkVars
  !insertmacro registryAddInstallInfo
  StrCmp $skipStartMenu 1 installed
  StrCpy $keepShortcuts "false"
  !insertmacro addStartMenuLink $keepShortcuts
  Call setToastActivator
  ; The Programs known folder can be redirected. Let the desktop check the
  ; actual shortcut before asking Electron to initialize its toast presenter.
  ClearErrors
  FileOpen $0 "$INSTDIR\start-menu-link" w
  IfErrors replacementFailed
  FileWriteUTF16LE $0 "$newStartMenuLink"
  FileClose $0
  IfErrors replacementFailed
  Goto installed
  replacementFailed:
    MessageBox MB_OK|MB_ICONSTOP "Setup could not replace $targetDir. Check the folder and quit Terret before trying again." /SD IDOK
    SetErrorLevel 2
    Abort
  installed:
SectionEnd

Section /o "Create a desktop shortcut" desktop
  CreateShortCut "$newDesktopLink" "$appExe"
  WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  WriteRegDWORD HKCU "${UNINSTALL_REGISTRY_KEY}" DesktopShortcut 1
SectionEnd

Function .onInit
  !insertmacro check64BitAndSetRegView
  !insertmacro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
  SetShellVarContext current
  StrCpy $installMode CurrentUser
  ReadRegStr $oldApp HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} ${isUpdated}
  ${AndIf} $oldApp == ""
    SetErrorLevel 2
    Abort
  ${EndIf}
  ${If} $oldApp != ""
    ${GetFileName} "$oldApp" $0
    StrCmp $0 "app" +2
    Abort
    ${GetParent} "$oldApp" $INSTDIR
    !insertmacro setLinkVars
    ${If} ${isUpdated}
    ${AndIfNot} ${FileExists} "$oldStartMenuLink"
      StrCpy $skipStartMenu 1
    ${EndIf}
    ReadRegDWORD $0 HKCU "${INSTALL_REGISTRY_KEY}" DesktopShortcut
    ${If} $0 == 1
    ${AndIf} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
      SectionSetFlags ${desktop} ${SF_SELECTED}
    ${EndIf}
  ${EndIf}
FunctionEnd

; uninstaller.nsh calls this before allowing any removal. A copied or stale
; uninstaller must never recursively delete its working directory.
!macro initMultiUser
  SetShellVarContext current
  StrCpy $installMode CurrentUser
  ; The stock switch would delete paths under roaming AppData. Terret's only
  ; data-removal operation is the explicit choice on the confirmation page.
  ${If} ${isDeleteAppData}
    SetErrorLevel 2
    Abort
  ${EndIf}
  ReadRegStr $oldApp HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${GetFileName} "$INSTDIR" $0
  ${If} $0 != "app"
  ${OrIf} $oldApp != $INSTDIR
    SetErrorLevel 2
    Abort
  ${EndIf}
  ${IfNot} ${isUpdated}
    !insertmacro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
  ${EndIf}
!macroend

!macro customUnInstall
  ; Electron's Win32 notification presenter can register this COM server on first use.
  ReadRegStr $0 HKCU "Software\Classes\CLSID\{${APP_GUID}}\LocalServer32" ""
  ${If} $0 == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    DeleteRegKey HKCU "Software\Classes\CLSID\{${APP_GUID}}"
  ${EndIf}
  ReadRegDWORD $0 HKCU "${INSTALL_REGISTRY_KEY}" DesktopShortcut
  ${If} $0 == 1
    WinShell::UninstShortcut "$oldDesktopLink"
    Delete "$oldDesktopLink"
  ${EndIf}
!macroend

!include uninstaller.nsh

Section "un.Terret data"
  ${IfNot} ${Silent}
  ${AndIfNot} ${isUpdated}
  ${AndIf} $deleteData == ${BST_CHECKED}
  ${AndIfNot} ${FileExists} "$INSTDIR\*.*"
    ${GetParent} "$INSTDIR" $0
    RMDir /r "$0\data"
    IfFileExists "$0\data\*.*" 0 +3
    MessageBox MB_OK|MB_ICONEXCLAMATION "Some files in $0\data could not be removed." /SD IDOK
    Goto done
    RMDir "$0"
  ${EndIf}
  done:
SectionEnd
