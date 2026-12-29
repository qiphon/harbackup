; Tauri inserts this hook after configuring Run and Create desktop shortcut.
!macro NSIS_HOOK_PREFINISHPAGE
  !insertmacro MUI_FINISHPAGE_INTERFACE
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW AutoBackupShowLaunchOptions
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE AutoBackupRunAsAdminIfSelected

  Var RunAsAdmin
  LangString runElevated 1033 "Run ${PRODUCTNAME} as administrator"
  LangString runElevated 2052 "以管理员身份运行 ${PRODUCTNAME}"
  LangString elevationFailed 1033 "${PRODUCTNAME} is installed but could not start as administrator."
  LangString elevationFailed 2052 "${PRODUCTNAME} 已安装，但未能以管理员身份启动。"

  Function AutoBackupShowLaunchOptions
    ${If} ${RebootFlag}
      Return
    ${EndIf}

    ; Move the shortcut to the next MUI row so both launch choices are
    ; adjacent in tab order. Keep Tauri's label, default state and callback.
    ${NSD_CreateCheckbox} 120u 130u 195u 10u "${MUI_FINISHPAGE_SHOWREADME_TEXT}"
    Pop $0
    ${If} $0 == "error"
      Return
    ${EndIf}
    SetCtlColors $0 "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
    ${NSD_GetState} $mui.FinishPage.ShowReadme $1
    ${NSD_SetState} $0 $1
    StrCpy $RunAsAdmin $mui.FinishPage.ShowReadme
    StrCpy $mui.FinishPage.ShowReadme $0
    ${NSD_SetText} $RunAsAdmin "$(runElevated)"
    ${NSD_Uncheck} $RunAsAdmin

    ${NSD_OnClick} $mui.FinishPage.Run AutoBackupSelectLaunch
    ${NSD_OnClick} $RunAsAdmin AutoBackupSelectLaunch
  FunctionEnd

  Function AutoBackupSelectLaunch
    Pop $0
    ${If} $0 == $RunAsAdmin
      ${NSD_Uncheck} $mui.FinishPage.Run
    ${Else}
      ${NSD_Uncheck} $RunAsAdmin
    ${EndIf}
  FunctionEnd

  Function AutoBackupRunAsAdminIfSelected
    ${If} $RunAsAdmin == ""
      Return
    ${EndIf}
    ${NSD_GetState} $RunAsAdmin $0
    ${If} $0 == ${BST_CHECKED}
      ClearErrors
      ExecShell "runas" "$INSTDIR\${MAINBINARYNAME}.exe" "" SW_SHOWNORMAL
      ${If} ${Errors}
        MessageBox MB_OK|MB_ICONINFORMATION "$(elevationFailed)"
        ClearErrors
      ${EndIf}
    ${EndIf}
  FunctionEnd
!macroend
