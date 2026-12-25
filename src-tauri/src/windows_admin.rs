use std::os::windows::ffi::OsStrExt;
use std::sync::Mutex;
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_CANCELLED, GetLastError, HWND, WAIT_TIMEOUT},
    System::Threading::WaitForSingleObject,
    UI::{
        Shell::{
            IsUserAnAdmin, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS,
            SHELLEXECUTEINFOW, ShellExecuteExW,
        },
        WindowsAndMessaging::{
            IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_YESNO, MessageBoxW, SW_SHOWNORMAL,
        },
    },
};
use windows_sys::w;

pub fn is_admin() -> bool {
    unsafe { IsUserAnAdmin() != 0 }
}

pub fn restart(owner: HWND) -> Result<(), String> {
    static STARTED: Mutex<bool> = Mutex::new(false);
    let mut started = STARTED.try_lock().map_err(|_| "正在请求管理员权限。")?;
    if *started || is_admin() {
        return Err("已启动管理员模式，无需重复操作。".into());
    }
    // Never accept an executable, arguments or a working directory from the webview.
    let exe = std::env::current_exe().map_err(|_| "无法定位当前应用。")?;
    let path: Vec<u16> = exe.as_os_str().encode_wide().chain([0]).collect();
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        hwnd: owner,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpVerb: w!("runas"),
        lpFile: path.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    };
    // The owner is the live main window. All strings outlive these synchronous calls.
    unsafe {
        if MessageBoxW(
            owner,
            w!(
                "重启会中断传输和共享。整个 AutoBackup 将以管理员身份运行，已授权的设备也能操作管理员窗口。请先保存工作，仅允许可信设备连接。是否继续？"
            ),
            w!("AutoBackup · 以管理员身份重启"),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING,
        ) != IDYES
        {
            return Err("已取消重启。".into());
        }
        if ShellExecuteExW(&mut info) == 0 {
            return Err(if GetLastError() == ERROR_CANCELLED {
                "已取消系统授权，当前应用继续运行。"
            } else {
                "系统未能启动管理员模式，请检查账户权限或系统策略。"
            }
            .into());
        }
        let process = info.hProcess;
        if process.is_null() {
            return Err("无法确认新进程，已保留当前窗口。".into());
        }
        let running = WaitForSingleObject(process, 500) == WAIT_TIMEOUT;
        CloseHandle(process);
        if !running {
            return Err("管理员进程未正常启动，已保留当前窗口。".into());
        }
    }
    *started = true;
    Ok(())
}
