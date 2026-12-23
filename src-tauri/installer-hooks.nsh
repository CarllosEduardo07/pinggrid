; Uninstalling also stops PingGrid from starting with Windows.
; The value name matches RUN_VALUE in src/desktop.rs.
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "PingGrid"
!macroend
