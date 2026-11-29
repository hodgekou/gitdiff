; GitDiff NSIS installer hooks (tauri.conf.json > bundle > windows > nsis > installerHooks).
; See https://v2.tauri.app/distribute/windows-installer/#installer-hooks
;
; Adds "$INSTDIR\bin" (the bundled gd.cmd / gd launchers, see bundle.resources) to the
; *user* PATH on install and removes it again on uninstall. installMode is
; "currentUser", so HKCU\Environment is the right place.
;
; Why PowerShell instead of ReadRegStr/WriteRegExpandStr: NSIS strings are limited to
; NSIS_MAX_STRLEN (1024 chars in the stock build Tauri uses), so reading a long PATH
; into an NSIS variable would silently truncate it on write-back. Tauri's NSIS does not
; ship the EnVar plugin. The script reads and writes the raw REG_EXPAND_SZ value
; (%VAR% entries stay unexpanded), only appends / removes our exact entry, and never
; writes when there is nothing to change.
;
; The directory and the mode are passed through environment variables (inherited by the
; child), never spliced into the command line, so an apostrophe in the user name can't
; break or inject into the script. `$$` is NSIS's escape for a literal `$`.
;
; Keep the logic in sync with ADD_TO_USER_PATH_PS1 in src-tauri/src/cli_install.rs.

!macro GITDIFF_EDIT_USER_PATH MODE
  Push $0
  System::Call 'Kernel32::SetEnvironmentVariable(t "GITDIFF_BIN_DIR", t "$INSTDIR\bin") i .r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t "GITDIFF_PATH_MODE", t "${MODE}") i .r0'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d=$$env:GITDIFF_BIN_DIR.TrimEnd('\');$$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment');try{$$p=[string]$$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);$$a=@($$p.Split(';')|?{$$_ -ne ''});$$o=@($$a|?{$$_.TrimEnd('\') -ine $$d});if($$env:GITDIFF_PATH_MODE -eq 'add'){if($$o.Count -eq $$a.Count){$$k.SetValue('Path',(($$a+$$d) -join ';'),'ExpandString')}}elseif($$o.Count -ne $$a.Count){if($$o.Count){$$k.SetValue('Path',($$o -join ';'),'ExpandString')}else{$$k.DeleteValue('Path',$$false)}}}finally{$$k.Close()}"`
  Pop $0 ; exit code, or "error" / "timeout"
  ${If} $0 != 0
    DetailPrint "GitDiff: could not update the user PATH ($0). Add $INSTDIR\bin to PATH manually to use gd."
  ${EndIf}
  ; Tell Explorer (and thus newly started terminals) that the environment changed.
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro GITDIFF_EDIT_USER_PATH "add"
!macroend

; POSTUNINSTALL (not PRE): if the user cancels at the "GitDiff is running" prompt, PATH
; stays intact. Skipped when the uninstaller runs as part of an update (/UPDATE), since
; the new version re-adds the same directory right after.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro GITDIFF_EDIT_USER_PATH "remove"
  ${EndIf}
!macroend
