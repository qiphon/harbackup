// Subscribe to the foreground window's precision touchpad collection only.
// Raw contacts never leave this module and no keyboard or mouse hook is used.
use super::{
    LEASE,
    gesture::{Gesture, Swipe},
    touchpad::{Contact, Touchpad},
};
use std::{
    collections::VecDeque,
    ptr::null_mut,
    sync::{
        Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::Instant,
};
use windows_sys::Win32::{
    Devices::HumanInterfaceDevice::*,
    Foundation::{HANDLE, HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Input::*,
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{GetForegroundWindow, WM_ACTIVATE, WM_INPUT, WM_NCDESTROY},
    },
};

const COUNT: u16 = 0x54;
const ID: u16 = 0x51;
const DIGITIZER: u16 = HID_USAGE_PAGE_DIGITIZER;
const PAD: u16 = HID_USAGE_DIGITIZER_TOUCH_PAD;
const SUBCLASS: usize = 0x4142_5450;

struct Session {
    id: u32,
    owner: usize,
    renewed: Instant,
    device: Option<Device>,
    pending: VecDeque<Swipe>,
}

static ACTIVE: Mutex<Option<Session>> = Mutex::new(None);

// Start and release are dispatched to the thread that owns this HWND.
pub(super) fn start(owner: usize) -> Option<u32> {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let hwnd = owner as HWND;
    let mut slot = ACTIVE.lock().ok()?;
    // SAFETY: hwnd is the app's top-level window. The subclass uses only a
    // static function and stores no borrowed references in the window.
    unsafe {
        if hwnd.is_null() || GetForegroundWindow() != hwnd {
            return None;
        }
        if slot.is_none() {
            let mut registered = [RAWINPUTDEVICE::default(); 32];
            let mut n = registered.len() as u32;
            let size = size_of::<RAWINPUTDEVICE>() as u32;
            let count = GetRegisteredRawInputDevices(registered.as_mut_ptr(), &mut n, size);
            // Do not replace another component's raw input subscription.
            if registered
                .get(..count as usize)?
                .iter()
                .any(|d| d.usUsagePage == DIGITIZER && d.usUsage == PAD)
            {
                return None;
            }
            let device = RAWINPUTDEVICE {
                usUsagePage: DIGITIZER,
                usUsage: PAD,
                dwFlags: 0,
                hwndTarget: hwnd,
            };
            if SetWindowSubclass(hwnd, Some(input), SUBCLASS, 0) == 0 {
                return None;
            }
            if RegisterRawInputDevices(&device, 1, size) == 0 {
                RemoveWindowSubclass(hwnd, Some(input), SUBCLASS);
                return None;
            }
        } else if slot.as_ref()?.owner != owner {
            return None;
        }
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    *slot = Some(Session {
        id,
        owner,
        renewed: Instant::now(),
        device: None,
        pending: VecDeque::new(),
    });
    Some(id)
}

pub(super) fn release(id: u32, only_if_expired: bool) -> bool {
    let Ok(mut slot) = ACTIVE.lock() else {
        return true;
    };
    let Some(s) = slot.as_ref().filter(|s| s.id == id) else {
        return true;
    };
    if only_if_expired && s.renewed.elapsed() < LEASE {
        return false;
    }
    let hwnd = s.owner as HWND;
    *slot = None;
    drop(slot);
    let device = RAWINPUTDEVICE {
        usUsagePage: DIGITIZER,
        usUsage: PAD,
        dwFlags: RIDEV_REMOVE,
        hwndTarget: null_mut(),
    };
    // SAFETY: removal uses the same collection and subclass as start.
    unsafe {
        RegisterRawInputDevices(&device, 1, size_of::<RAWINPUTDEVICE>() as u32);
        RemoveWindowSubclass(hwnd, Some(input), SUBCLASS);
    }
    true
}

pub(super) fn take(id: u32) -> Option<Gesture> {
    let mut slot = ACTIVE.lock().ok()?;
    let s = slot
        .as_mut()
        .filter(|s| s.id == id && s.renewed.elapsed() < LEASE)?;
    s.renewed = Instant::now();
    s.pending
        .pop_front()
        .map(|action| Gesture::Swipe { action })
}

unsafe extern "system" fn input(
    hwnd: HWND,
    message: u32,
    w: WPARAM,
    l: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    if message == WM_NCDESTROY || (message == WM_ACTIVATE && w & 0xffff == 0) {
        let id = ACTIVE.lock().ok().and_then(|s| {
            s.as_ref()
                .filter(|s| s.owner == hwnd as usize)
                .map(|s| s.id)
        });
        if let Some(id) = id {
            release(id, false);
        }
    } else if message == WM_INPUT
        && w == 0
        && let Ok(mut slot) = ACTIVE.try_lock()
        && let Some(s) = slot.as_mut()
        && s.owner == hwnd as usize
        && s.renewed.elapsed() < LEASE
        && unsafe { GetForegroundWindow() } == hwnd
    {
        s.read(l as HRAWINPUT);
    }
    // SAFETY: WM_INPUT requires normal processing for system cleanup.
    unsafe { DefSubclassProc(hwnd, message, w, l) }
}

impl Session {
    fn read(&mut self, handle: HRAWINPUT) -> Option<()> {
        const HEADER: usize = size_of::<RAWINPUTHEADER>();
        let mut size = 0;
        // SAFETY: Read the current message into aligned, size-checked storage.
        // RAWHID begins with two DWORDs, followed by a variable report array.
        let mut words;
        let (header, bytes) = unsafe {
            GetRawInputData(handle, RID_INPUT, null_mut(), &mut size, HEADER as u32);
            if !(HEADER + 8..=262144).contains(&(size as usize)) {
                return None;
            }
            words = vec![0u64; (size as usize).div_ceil(8)];
            let read = GetRawInputData(
                handle,
                RID_INPUT,
                words.as_mut_ptr().cast(),
                &mut size,
                HEADER as u32,
            );
            if read != size || read as usize > words.len() * 8 || (read as usize) < HEADER + 8 {
                return None;
            }
            let header = words.as_ptr().cast::<RAWINPUTHEADER>().read();
            let bytes = std::slice::from_raw_parts_mut(
                words.as_mut_ptr().cast::<u8>().add(HEADER),
                read as usize - HEADER,
            );
            (header, bytes)
        };
        if header.dwType != RIM_TYPEHID || header.hDevice.is_null() {
            return None;
        }
        let len = u32::from_ne_bytes(bytes[0..4].try_into().ok()?) as usize;
        let count = u32::from_ne_bytes(bytes[4..8].try_into().ok()?) as usize;
        if !(1..=4096).contains(&len) || !(1..=64).contains(&count) {
            return None;
        }
        if self
            .device
            .as_ref()
            .is_none_or(|d| d.handle != header.hDevice as usize)
        {
            self.device = Device::open(header.hDevice);
        }
        let device = self.device.as_mut()?;
        for report in bytes.get_mut(8..8 + len * count)?.chunks_exact_mut(len) {
            if let Some(action) = device.report(report) {
                if self.pending.len() == 4 {
                    self.pending.pop_front();
                }
                self.pending.push_back(action);
            }
        }
        Some(())
    }
}

struct Device {
    handle: usize,
    descriptor: Vec<u64>,
    fingers: Vec<u16>,
    count_link: Option<u16>,
    width: f64,
    height: f64,
    pad: Touchpad,
}

impl Device {
    fn open(handle: HANDLE) -> Option<Self> {
        let mut size = 0;
        let mut caps = HIDP_CAPS::default();
        // SAFETY: the descriptor comes from the same HID device as the
        // reports. Keep its aligned allocation alive for all HidP calls.
        let (descriptor, fields) = unsafe {
            GetRawInputDeviceInfoW(handle, RIDI_PREPARSEDDATA, null_mut(), &mut size);
            if size == 0 || size > 1 << 20 {
                return None;
            }
            let mut data = vec![0u64; (size as usize).div_ceil(8)];
            if GetRawInputDeviceInfoW(
                handle,
                RIDI_PREPARSEDDATA,
                data.as_mut_ptr().cast(),
                &mut size,
            ) == u32::MAX
            {
                return None;
            }
            let pre = data.as_ptr() as isize;
            if HidP_GetCaps(pre, &mut caps) != HIDP_STATUS_SUCCESS
                || caps.UsagePage != DIGITIZER
                || caps.Usage != PAD
            {
                return None;
            }
            let mut n = caps.NumberInputValueCaps;
            if n == 0 || n > 1024 {
                return None;
            }
            let mut fields = vec![HIDP_VALUE_CAPS::default(); n as usize];
            if HidP_GetValueCaps(HidP_Input, fields.as_mut_ptr(), &mut n, pre)
                != HIDP_STATUS_SUCCESS
            {
                return None;
            }
            fields.truncate(n as usize);
            (data, fields)
        };
        let mut fingers = Vec::new();
        let (mut count_link, mut width, mut height) = (None, 0., 0.);
        for cap in fields {
            // SAFETY: read the union arm selected by the HID parser.
            let has = |usage| unsafe {
                if cap.IsRange {
                    (cap.Anonymous.Range.UsageMin..=cap.Anonymous.Range.UsageMax).contains(&usage)
                } else {
                    cap.Anonymous.NotRange.Usage == usage
                }
            };
            if cap.UsagePage == DIGITIZER && has(COUNT) {
                count_link = Some(cap.LinkCollection);
            }
            if cap.UsagePage != HID_USAGE_PAGE_GENERIC || cap.LogicalMax <= 0 {
                continue;
            }
            if has(HID_USAGE_GENERIC_X) {
                width = f64::from(cap.LogicalMax);
                if !fingers.contains(&cap.LinkCollection) {
                    fingers.push(cap.LinkCollection);
                }
            }
            if has(HID_USAGE_GENERIC_Y) {
                height = f64::from(cap.LogicalMax);
            }
        }
        if width == 0. || height == 0. || fingers.is_empty() || fingers.len() > 10 {
            return None;
        }
        Some(Self {
            handle: handle as usize,
            descriptor,
            fingers,
            count_link,
            width,
            height,
            pad: Touchpad::default(),
        })
    }

    fn report(&mut self, report: &mut [u8]) -> Option<Swipe> {
        let pre = self.descriptor.as_ptr() as isize;
        let len = report.len() as u32;
        let ptr = report.as_mut_ptr();
        let value = |page, link, usage| {
            let mut v = 0;
            // SAFETY: both the descriptor and report are live for the whole call.
            let status =
                unsafe { HidP_GetUsageValue(HidP_Input, page, link, usage, &mut v, pre, ptr, len) };
            (status == HIDP_STATUS_SUCCESS).then_some(v)
        };
        let count = match self.count_link {
            Some(link) => value(DIGITIZER, link, COUNT)? as usize,
            None => self.fingers.len(),
        };
        let contacts = self.fingers.iter().filter_map(|&link| {
            let x = value(HID_USAGE_PAGE_GENERIC, link, HID_USAGE_GENERIC_X)?;
            let y = value(HID_USAGE_PAGE_GENERIC, link, HID_USAGE_GENERIC_Y)?;
            let mut tips = [0u16; 16];
            let mut n = tips.len() as u32;
            // SAFETY: n bounds the writable usage array, report length is checked above.
            let status = unsafe {
                HidP_GetUsages(
                    HidP_Input,
                    DIGITIZER,
                    link,
                    tips.as_mut_ptr(),
                    &mut n,
                    pre,
                    ptr,
                    len,
                )
            };
            if status != HIDP_STATUS_SUCCESS {
                return None;
            }
            let touching = tips
                .get(..n as usize)?
                .contains(&HID_USAGE_DIGITIZER_TIP_SWITCH);
            Some(touching.then(|| Contact {
                id: value(DIGITIZER, link, ID).unwrap_or(u32::from(link)),
                x: f64::from(x) / self.width,
                y: f64::from(y) / self.height,
            }))
        });
        self.pad.report(count, contacts)
    }
}
