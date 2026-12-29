//! Keeps this PC and its screen on while someone controls it, and puts it to
//! sleep, restarts or shuts it down when asked.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use conductor_proto::PowerAction;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_NOT_ALL_ASSIGNED, GetLastError, HANDLE, LPARAM, LUID, NO_ERROR, WPARAM,
};
use windows::Win32::Security::{
    AdjustTokenPrivileges, LUID_AND_ATTRIBUTES, LookupPrivilegeValueW, SE_PRIVILEGE_ENABLED, SE_SHUTDOWN_NAME,
    TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
};
use windows::Win32::System::Power::{
    DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, POWER_REQUEST_TYPE,
    POWERBROADCAST_SETTING, PowerClearRequest, PowerCreateRequest, PowerRequestDisplayRequired,
    PowerRequestSystemRequired, PowerSetRequest, PowerSettingRegisterNotification, SetSuspendState,
    SetThreadExecutionState,
};
use windows::Win32::System::Shutdown::{
    EWX_FORCEIFHUNG, EWX_POWEROFF, EWX_REBOOT, ExitWindowsEx, SHTDN_REASON_FLAG_PLANNED, SHTDN_REASON_MAJOR_OTHER,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcessToken, POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DEVICE_NOTIFY_CALLBACK, HWND_BROADCAST, PBT_POWERSETTINGCHANGE, PostMessageW, SC_MONITORPOWER, WM_SYSCOMMAND,
};
use windows::core::{GUID, PWSTR};

const KINDS: [POWER_REQUEST_TYPE; 2] = [PowerRequestSystemRequired, PowerRequestDisplayRequired];

/// Keeps the PC and its displays on while it's alive. A PC woken over the
/// network would otherwise go back to sleep soon after, and a screen someone
/// is only watching would turn off.
pub struct KeepAwake(HANDLE);

// A power request handle isn't tied to the thread that made it.
unsafe impl Send for KeepAwake {}

impl KeepAwake {
    pub fn new(controller: &str) -> Option<Self> {
        // Shown by `powercfg /requests`.
        let mut reason: Vec<u16> = format!("Controlled from {controller}").encode_utf16().chain(Some(0)).collect();
        let context = REASON_CONTEXT {
            Version: 0,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 { SimpleReasonString: PWSTR(reason.as_mut_ptr()) },
        };
        unsafe {
            let request = match PowerCreateRequest(&context) {
                Ok(request) => request,
                Err(e) => {
                    tracing::warn!("keeping this PC awake: {e}");
                    return None;
                }
            };
            for kind in KINDS {
                if let Err(e) = PowerSetRequest(request, kind) {
                    tracing::warn!("keeping this PC awake: {e}");
                }
            }
            Some(Self(request))
        }
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        unsafe {
            for kind in KINDS {
                _ = PowerClearRequest(self.0, kind);
            }
            _ = CloseHandle(self.0);
        }
    }
}

/// How long a PC someone just woke stays awake for them to connect. Windows
/// puts one woken over the network back to sleep after two minutes.
const WOKEN_FOR: Duration = Duration::from_secs(4 * 60);

static WOKEN: Mutex<Option<(KeepAwake, Instant)>> = Mutex::new(None);

/// Keeps the PC on for a few minutes from now, for `who` just woke it.
pub fn stay_awake(who: &str) {
    let Some(awake) = KeepAwake::new(who) else { return };
    let until = Instant::now() + WOKEN_FOR;
    let waiting = WOKEN.lock().unwrap().replace((awake, until)).is_some();
    if waiting {
        // The thread from last time goes by the new time.
        return;
    }
    std::thread::spawn(|| {
        loop {
            let mut woken = WOKEN.lock().unwrap();
            let Some((_, until)) = &*woken else { return };
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                *woken = None;
                return;
            }
            drop(woken);
            std::thread::sleep(left);
        }
    });
}

/// GUID_CONSOLE_DISPLAY_STATE: 0 while the screen is off, 1 on, 2 dimmed.
const DISPLAY_STATE: GUID = GUID::from_u128(0x6fe69556_704a_47a0_8f24_c28d936fda47);
const OFF: u8 = 0;
const ON: u8 = 1;
const UNKNOWN: u8 = u8::MAX;

static SCREEN: AtomicU8 = AtomicU8::new(UNKNOWN);

/// Keeps track of whether the screen is on, for as long as this process runs.
pub fn watch_screen() {
    unsafe extern "system" fn on_setting(
        _: *const core::ffi::c_void,
        kind: u32,
        setting: *const core::ffi::c_void,
    ) -> u32 {
        if kind == PBT_POWERSETTINGCHANGE
            && let Some(setting) = unsafe { (setting as *const POWERBROADCAST_SETTING).as_ref() }
            && setting.PowerSetting == DISPLAY_STATE
            && setting.DataLength >= 1
        {
            SCREEN.store(setting.Data[0], Ordering::Relaxed);
        }
        0
    }

    // Registered once and never removed, so the parameters live forever too.
    // Windows calls it with the current state straight away.
    let params = Box::leak(Box::new(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
        Callback: Some(on_setting),
        Context: std::ptr::null_mut(),
    }));
    let mut handle = std::ptr::null_mut();
    let r = unsafe {
        PowerSettingRegisterNotification(
            &DISPLAY_STATE,
            DEVICE_NOTIFY_CALLBACK,
            HANDLE(params as *mut _ as *mut _),
            &mut handle,
        )
    };
    if r != NO_ERROR {
        tracing::warn!("watching whether the screen is on: error {}", r.0);
    }
}

/// The screen is off, as far as Windows says.
pub fn screen_off() -> bool {
    SCREEN.load(Ordering::Relaxed) == OFF
}

/// Turns the screen on, if it isn't. Asking for it to stay on, as
/// [`KeepAwake`] does, doesn't bring back one that's already off.
pub fn wake_screen() {
    if SCREEN.load(Ordering::Relaxed) == ON {
        return;
    }
    // On a thread of its own, since it moves to the desktop that has input.
    std::thread::spawn(|| {
        unsafe { SetThreadExecutionState(ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED) };
        crate::desktop::follow_input();
        // Windows turns the screen on for input, as if someone moved the mouse.
        crate::input::nudge();
        std::thread::sleep(Duration::from_millis(500));
        if screen_off() {
            set_monitor(MONITOR_ON);
        }
    });
}

const MONITOR_ON: isize = -1;
const MONITOR_OFF: isize = 2;

fn set_monitor(power: isize) {
    let sent = unsafe {
        PostMessageW(Some(HWND_BROADCAST), WM_SYSCOMMAND, WPARAM(SC_MONITORPOWER as usize), LPARAM(power))
    };
    if let Err(e) = sent {
        tracing::debug!("switching the screen: {e}");
    }
}

/// Sleeps, restarts or shuts down this PC a moment from now, so the reply to
/// whoever asked gets out first. Apps with unsaved work can hold up a restart
/// or shutdown, as they would from the Start menu.
pub fn act(action: PowerAction) -> Result<()> {
    allow_shutdown()?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        let flags = EWX_FORCEIFHUNG;
        let reason = SHTDN_REASON_MAJOR_OTHER | SHTDN_REASON_FLAG_PLANNED;
        let result = unsafe {
            match action {
                // Wake events stay on, or the PC couldn't be woken over the network.
                PowerAction::Sleep => {
                    // Someone may have woken it only a moment ago.
                    *WOKEN.lock().unwrap() = None;
                    if !SetSuspendState(false, false, false) {
                        // Laptops with Modern Standby sleep by turning the screen off.
                        tracing::info!("turning the screen off instead: {}", windows::core::Error::from_thread());
                        crate::desktop::follow_input();
                        set_monitor(MONITOR_OFF);
                    }
                    Ok(())
                }
                PowerAction::Restart => ExitWindowsEx(EWX_REBOOT | flags, reason),
                PowerAction::ShutDown => ExitWindowsEx(EWX_POWEROFF | flags, reason),
            }
        };
        if let Err(e) = result {
            tracing::warn!("{action:?}: {e}");
        }
    });
    Ok(())
}

/// Turns on the privilege that sleeping and shutting down need.
fn allow_shutdown() -> Result<()> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token)?;
        let mut luid = LUID::default();
        let result = LookupPrivilegeValueW(None, SE_SHUTDOWN_NAME, &mut luid).and_then(|()| {
            let privileges = TOKEN_PRIVILEGES {
                PrivilegeCount: 1,
                Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: SE_PRIVILEGE_ENABLED }],
            };
            AdjustTokenPrivileges(token, false, Some(&privileges), 0, None, None)
        });
        // AdjustTokenPrivileges succeeds without the privilege when the account doesn't have it.
        let missing = result.is_ok() && GetLastError() == ERROR_NOT_ALL_ASSIGNED;
        _ = CloseHandle(token);
        result?;
        if missing {
            bail!("This account isn't allowed to shut down the PC.");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn may_shut_down() {
        // Every Windows desktop account has the privilege; only turning it on is tested.
        super::allow_shutdown().unwrap();
    }

    #[test]
    fn stays_awake_once() {
        super::stay_awake("a test");
        super::stay_awake("a test");
        assert!(super::WOKEN.lock().unwrap().take().is_some());
    }
}
