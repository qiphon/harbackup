; Exercise real MUI controls without installing files or launching any program.
Target amd64-unicode
Unicode true
Name "AutoBackup"
RequestExecutionLevel user
OutFile "${OUTPUT}"
!include MUI2.nsh
!include "..\src-tauri\nsis\installer-hooks.nsh"
!define PRODUCTNAME "AutoBackup"
!define MAINBINARYNAME "autobackup"

!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "Create desktop shortcut"
!insertmacro NSIS_HOOK_PREFINISHPAGE
!define ShowOptions "${MUI_PAGE_CUSTOMFUNCTION_SHOW}"
!define /redef MUI_PAGE_CUSTOMFUNCTION_SHOW VerifyLaunchOptions
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro CheckOptions normal admin shortcut
  ${NSD_GetState} $mui.FinishPage.Run $0
  ${NSD_GetState} $RunAsAdmin $1
  ${NSD_GetState} $mui.FinishPage.ShowReadme $2
  ${If} "$0$1$2" != "${normal}${admin}${shortcut}"
    SetErrorLevel ${__LINE__}
    Quit
  ${EndIf}
!macroend

Function VerifyLaunchOptions
  Call ${ShowOptions}
  !insertmacro CheckOptions 1 0 1
  SendMessage $RunAsAdmin ${BM_CLICK} 0 0
  !insertmacro CheckOptions 0 1 1
  SendMessage $mui.FinishPage.ShowReadme ${BM_CLICK} 0 0
  !insertmacro CheckOptions 0 1 0
  SendMessage $mui.FinishPage.Run ${BM_CLICK} 0 0
  !insertmacro CheckOptions 1 0 0
  SendMessage $mui.FinishPage.Run ${BM_CLICK} 0 0
  !insertmacro CheckOptions 0 0 0
  SendMessage $RunAsAdmin ${BM_CLICK} 0 0
  SendMessage $RunAsAdmin ${BM_CLICK} 0 0
  !insertmacro CheckOptions 0 0 0
  SetErrorLevel 0
  Quit
FunctionEnd

Section
  SetErrorLevel 1
SectionEnd
