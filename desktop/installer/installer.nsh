; CRW Windows installer hooks (wired through electron-builder nsis.include).
;
; The update banner is shown only for the silent relaunch that electron-updater
; starts from `quitAndInstall(true, true)` in desktop/updater.ts
; (`--updated /S --force-run`). Install-on-quit runs `--updated /S` without
; `--force-run`: the app is not relaunched there, so the "will restart
; automatically" copy would be false and no banner is shown.
;
; The card is drawn by update-banner.dll in a separate rundll32 process owned by
; a Job Object (see desktop/installer/update-banner.cpp). Closing the job handle
; in customInstall — or the installer exiting/crashing at any point — kills it.

!include "LogicLib.nsh"

!define CRW_UPDATE_BANNER_DLL "${__FILEDIR__}\..\..\dist\desktop\installer\update-banner.dll"

!ifndef BUILD_UNINSTALLER
  Var CrwUpdateBannerJob
  Var CrwUpdateBannerTheme
!endif

!macro customHeader
  ; One LangString per entry of nsis.installerLanguages (numeric LCIDs match
  ; the messages.nsh electron-builder generates). scripts/verify-installer-locales.mjs
  ; keeps this list in sync with desktop/electron-builder.yml.
  LangString INSTALLER_UPDATE_WAIT 1033 "Installing the update. The app will restart automatically when the update is complete."
  LangString INSTALLER_UPDATE_WAIT 2052 "正在安装更新，更新完成后将自动重启应用。"
!macroend

!macro customInit
  !ifndef BUILD_UNINSTALLER
    StrCpy $CrwUpdateBannerJob 0
    StrCpy $CrwUpdateBannerTheme "light"
    ClearErrors
    ReadRegDWORD $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" "AppsUseLightTheme"
    ${IfNot} ${Errors}
    ${AndIf} $0 == 0
      StrCpy $CrwUpdateBannerTheme "dark"
    ${EndIf}
    ${If} ${Silent}
    ${AndIf} ${isUpdated}
    ${AndIf} ${isForceRun}
      InitPluginsDir
      File "/oname=$PLUGINSDIR\update-banner.dll" "${CRW_UPDATE_BANNER_DLL}"
      StrCpy $0 "$(INSTALLER_UPDATE_WAIT)"
      System::Call '$PLUGINSDIR\update-banner.dll::InstallerStartUpdateBanner(w "$EXEPATH", w "$CrwUpdateBannerTheme", i $LANGUAGE, w r0) p.r1 ?c'
      StrCpy $CrwUpdateBannerJob $1
    ${EndIf}
  !endif
!macroend

!macro customInstall
  !ifndef BUILD_UNINSTALLER
    ${If} $CrwUpdateBannerJob != 0
      ; Terminates the banner process and waits for it, then `u` unloads the
      ; plug-in DLL (FreeLibrary) so NSIS can delete $PLUGINSDIR afterwards.
      System::Call '$PLUGINSDIR\update-banner.dll::InstallerStopUpdateBanner(p $CrwUpdateBannerJob) ?cu'
      StrCpy $CrwUpdateBannerJob 0
    ${EndIf}
  !endif
!macroend
