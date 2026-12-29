// Each tap lives on the panel's main run loop and watches only gesture event
// types. Neither the tap nor its callback observes keys or pointer motion.
use super::gesture::{DockSwipe, Gesture, Phase, Swipe};
use objc2_app_kit::{NSEvent, NSEventPhase, NSEventType};
use objc2_core_foundation::{
    CFMachPort, CFRetained, CFRunLoop, CFRunLoopSource, kCFRunLoopCommonModes,
};
use objc2_core_graphics::{
    CGEvent, CGEventField as Field, CGEventTapLocation as Location, CGEventTapOptions,
    CGEventTapPlacement, CGEventTapProxy, CGEventType,
};
use std::{cell::RefCell, ffi::c_void, ptr::NonNull};

// WindowServer gesture fields are undocumented. Restrict decoding and
// synthesis to known values, and never forward raw event data across the LAN.
const MARK: i64 = 0x4142_4753;
const HID_KIND: Field = Field(110);
const MAGNIFICATION: Field = Field(113);
const MOTION: Field = Field(123);
const PROGRESS: Field = Field(124);
const VELOCITY: Field = Field(129);
const PHASE: Field = Field(132);

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

// Checking access must not prompt on app launch or a remembered connection.
pub(super) fn access(request: bool) -> Result<&'static str, String> {
    use objc2_core_graphics::{
        CGPreflightListenEventAccess, CGRequestListenEventAccess, CGRequestPostEventAccess,
    };
    // SAFETY: AXIsProcessTrusted has no parameters and only queries TCC.
    let (status, pane) = if !unsafe { AXIsProcessTrusted() } {
        if request {
            CGRequestPostEventAccess();
        }
        ("accessibility", "Privacy_Accessibility")
    } else if !CGPreflightListenEventAccess() {
        if request {
            CGRequestListenEventAccess();
        }
        ("monitoring", "Privacy_ListenEvent")
    } else {
        return Ok("ready");
    };
    if request {
        let url = format!("x-apple.systempreferences:com.apple.preference.security?{pane}");
        std::process::Command::new("/usr/bin/open")
            .arg(url)
            .status()
            .ok()
            .filter(|s| s.success())
            .ok_or("无法打开系统设置")?;
    }
    Ok(status)
}

pub(super) struct Tap {
    hid: bool,
    port: CFRetained<CFMachPort>,
    source: CFRetained<CFRunLoopSource>,
}

impl Tap {
    pub fn install() -> Vec<Self> {
        // Some drivers deliver gestures directly to the session. Events
        // consumed by the HID tap never reach the second tap.
        [Location::HIDEventTap, Location::SessionEventTap]
            .into_iter()
            .filter_map(Self::at)
            .collect()
    }

    fn at(location: Location) -> Option<Self> {
        let run_loop = CFRunLoop::main()?;
        let mask = [18, 19, 20, 29, 30, 31, 32]
            .into_iter()
            .fold(0, |m, event| m | (1u64 << event));
        let port = {
            // SAFETY: The static callback uses no context pointer. Its only
            // run loop source is installed on the main thread below.
            unsafe {
                CGEvent::tap_create(
                    location,
                    CGEventTapPlacement::HeadInsertEventTap,
                    CGEventTapOptions::Default,
                    mask,
                    Some(filter),
                    std::ptr::null_mut(),
                )
            }
        }?;
        let source = CFMachPort::new_run_loop_source(None, Some(&port), 0)?;
        // SAFETY: CoreFoundation exports the immutable common-modes constant.
        run_loop.add_source(Some(&source), unsafe { kCFRunLoopCommonModes });
        let tap = Self {
            hid: location == Location::HIDEventTap,
            port,
            source,
        };
        tap.enable();
        CGEvent::tap_is_enabled(&tap.port).then_some(tap)
    }

    // Recover a disabled tap even if its timeout notification was missed.
    // Replace an invalid port once. Never keep requesting a refused tap.
    pub fn refresh(taps: &mut Vec<Self>) -> bool {
        taps.retain_mut(|tap| {
            if !tap.port.is_valid() {
                let location = if tap.hid {
                    Location::HIDEventTap
                } else {
                    Location::SessionEventTap
                };
                let Some(replacement) = Self::at(location) else {
                    return false;
                };
                *tap = replacement;
            } else if !CGEvent::tap_is_enabled(&tap.port) {
                tap.enable();
            }
            true
        });
        taps.iter().any(Self::intercepts_system)
    }

    pub fn intercepts_system(&self) -> bool {
        self.hid && self.port.is_valid() && CGEvent::tap_is_enabled(&self.port)
    }

    pub fn enable(&self) {
        CGEvent::tap_enable(&self.port, true);
    }
}

impl Drop for Tap {
    fn drop(&mut self) {
        CGEvent::tap_enable(&self.port, false);
        self.source.invalidate();
        self.port.invalidate();
    }
}

// The edge window is a separate WebKit surface. Only handle Dock controls
// here, leaving scrolling and other webview events to the window.
struct Edge {
    owner: usize,
    taps: Vec<Tap>,
    dock: Option<u8>,
    swipe: DockSwipe,
    send: Box<dyn Fn(Swipe)>,
}

thread_local! {
    static EDGE: RefCell<Option<Edge>> = const { RefCell::new(None) };
}

pub(super) fn start_edge(owner: usize, send: impl Fn(Swipe) + 'static) {
    let taps = Tap::install();
    EDGE.set(Some(Edge {
        owner,
        taps,
        dock: None,
        swipe: DockSwipe::default(),
        send: Box::new(send),
    }));
}

pub(crate) fn stop_edge(owner: usize) {
    EDGE.with_borrow_mut(|slot| {
        slot.take_if(|edge| edge.owner == owner);
    });
}

fn capture_edge(event: &CGEvent) -> bool {
    if CGEvent::integer_value_field(Some(event), HID_KIND) != 23 {
        return false;
    }
    EDGE.with(|slot| {
        let Ok(mut slot) = slot.try_borrow_mut() else {
            return false;
        };
        let Some(edge) = slot.as_mut() else {
            return false;
        };
        let Some(mtm) = objc2::MainThreadMarker::new() else {
            return false;
        };
        // Compare identities only. Never dereference a saved window pointer.
        let app = objc2_app_kit::NSApplication::sharedApplication(mtm);
        if !app
            .keyWindow()
            .is_some_and(|key| objc2::rc::Retained::as_ptr(&key) as usize == edge.owner)
        {
            return false;
        }
        if let Some(frame) = decode(event, &mut edge.dock)
            && let Some(action) = edge.swipe.update(frame)
        {
            (edge.send)(action);
        }
        true
    })
}

unsafe extern "C-unwind" fn filter(
    _: CGEventTapProxy,
    kind: CGEventType,
    event: NonNull<CGEvent>,
    _: *mut c_void,
) -> *mut CGEvent {
    if matches!(
        kind,
        CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput
    ) {
        super::mac::restore_tap();
        EDGE.with(|slot| {
            if let Ok(slot) = slot.try_borrow()
                && let Some(edge) = slot.as_ref()
            {
                for tap in &edge.taps {
                    tap.enable();
                }
            }
        });
        return event.as_ptr();
    }
    // SAFETY: Quartz lends the event only for this callback. Pass it back
    // unchanged, or consume it without retaining or releasing it.
    let borrowed = unsafe { event.as_ref() };
    if CGEvent::integer_value_field(Some(borrowed), Field::EventSourceUserData) != MARK
        && (super::mac::capture_gesture(borrowed) || capture_edge(borrowed))
    {
        std::ptr::null_mut()
    } else {
        event.as_ptr()
    }
}

pub(super) fn local(event: &NSEvent) -> Option<Gesture> {
    match event.r#type() {
        NSEventType::Magnify => {
            let p = event.phase();
            let phase = if p.contains(NSEventPhase::Cancelled) {
                Phase::Cancel
            } else if p.contains(NSEventPhase::Ended) {
                Phase::End
            } else if p.contains(NSEventPhase::Began) {
                Phase::Begin
            } else {
                Phase::Change
            };
            Some(Gesture::Zoom {
                phase,
                delta: event.magnification(),
            })
        }
        NSEventType::SmartMagnify => Some(Gesture::SmartZoom),
        NSEventType::Swipe if event.deltaY().abs() > event.deltaX().abs() => Some(Gesture::Swipe {
            action: if event.deltaY() > 0. {
                Swipe::Overview
            } else {
                Swipe::AppWindows
            },
        }),
        NSEventType::Swipe if event.deltaX() > 0. => Some(Gesture::Back),
        NSEventType::Swipe if event.deltaX() < 0. => Some(Gesture::Forward),
        _ => None,
    }
}

pub(super) fn decode(event: &CGEvent, dock: &mut Option<u8>) -> Option<Gesture> {
    let int = |field| CGEvent::integer_value_field(Some(event), field);
    if int(HID_KIND) != 23 {
        return local(&*NSEvent::eventWithCGEvent(event)?);
    }
    let primary = int(PHASE) & 15;
    let flags = if primary != 0 {
        primary
    } else {
        int(Field(134)) & 15
    };
    let phase = match flags {
        flags if flags & 8 != 0 => Phase::Cancel,
        flags if flags & 4 != 0 => Phase::End,
        flags if flags & 1 != 0 => Phase::Begin,
        2 => Phase::Change,
        _ => return None,
    };
    // Some end packets carry no direction. Only reuse a value from this swipe.
    if phase == Phase::Begin || dock.is_none() {
        *dock = [MOTION, Field(165)].into_iter().find_map(|field| {
            u8::try_from(int(field))
                .ok()
                .filter(|v| (1..=4).contains(v))
        });
    }
    let motion = (*dock)?;
    if matches!(phase, Phase::End | Phase::Cancel) {
        *dock = None;
    }
    let mut progress = CGEvent::double_value_field(Some(event), PROGRESS);
    if progress == 0. {
        progress = f64::from(f32::from_bits(int(Field(135)) as u32));
    }
    Some(super::gesture::dock_frame(
        phase,
        motion,
        progress,
        CGEvent::double_value_field(Some(event), VELOCITY),
        modern_dock(),
    ))
}

fn tagged(kind: u32) -> Option<CFRetained<CGEvent>> {
    let e = CGEvent::new(None)?;
    CGEvent::set_integer_value_field(Some(&e), Field(55), i64::from(kind));
    CGEvent::set_integer_value_field(Some(&e), Field::EventSourceUserData, MARK);
    Some(e)
}

fn bits(phase: Phase) -> i64 {
    match phase {
        Phase::Begin => 1,
        Phase::Change => 2,
        Phase::End => 4,
        Phase::Cancel => 8,
    }
}

// macOS 27 switched Dock to HID-backed swipes. The old CGEvent pair
// silently does nothing there. Keep native pinch and older Dock animations.
fn modern_dock() -> bool {
    static MODERN: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| {
        objc2_foundation::NSProcessInfo::processInfo()
            .operatingSystemVersion()
            .majorVersion
            >= 27
    });
    *MODERN
}

pub(super) fn post(gesture: Gesture) -> bool {
    if matches!(gesture, Gesture::Dock { .. }) && modern_dock() {
        return false;
    }
    emit(gesture, |event| {
        CGEvent::post(Location::SessionEventTap, Some(event))
    });
    true
}

fn emit(gesture: Gesture, mut send: impl FnMut(&CGEvent)) {
    let Some(event) = tagged(29) else { return };
    match gesture {
        Gesture::Zoom { phase, delta } => {
            CGEvent::set_integer_value_field(Some(&event), HID_KIND, 8);
            CGEvent::set_integer_value_field(Some(&event), PHASE, bits(phase));
            CGEvent::set_double_value_field(Some(&event), MAGNIFICATION, delta);
        }
        Gesture::Dock {
            phase,
            motion,
            progress,
            velocity,
        } => {
            // A Dock update is a control record followed by a gesture marker.
            let Some(control) = tagged(30) else { return };
            for e in [&*control, &*event] {
                CGEvent::set_integer_value_field(Some(e), Field(41), 33231);
            }
            for (field, value) in [
                (HID_KIND, 23),
                (PHASE, bits(phase)),
                (Field(134), bits(phase)),
                (Field(135), i64::from((progress as f32).to_bits())),
            ] {
                CGEvent::set_integer_value_field(Some(&control), field, value);
            }
            CGEvent::set_double_value_field(Some(&control), PROGRESS, progress);
            // Companion fields encode the integer motion as float bits.
            for field in [Field(119), Field(139)] {
                CGEvent::set_double_value_field(
                    Some(&control),
                    field,
                    f64::from(f32::from_bits(u32::from(motion))),
                );
            }
            for field in [MOTION, Field(165)] {
                CGEvent::set_double_value_field(Some(&control), field, f64::from(motion));
            }
            if matches!(phase, Phase::End | Phase::Cancel) {
                for field in [VELOCITY, Field(130)] {
                    CGEvent::set_double_value_field(Some(&control), field, velocity);
                }
            }
            send(&control);
        }
        _ => return,
    }
    send(&event);
}

pub(super) fn scroll([x, y]: [i16; 2]) -> bool {
    let delta = |n: i16| -i32::from(n.clamp(-320, 320));
    let Some(event) = CGEvent::new_scroll_wheel_event2(
        None,
        objc2_core_graphics::CGScrollEventUnit::Pixel,
        2,
        delta(y),
        delta(x),
        0,
    ) else {
        return false;
    };
    CGEvent::set_integer_value_field(Some(&event), Field::EventSourceUserData, MARK);
    CGEvent::post(Location::SessionEventTap, Some(&event));
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dock_control_and_marker_are_tagged_and_round_trip_without_posting() {
        let mut dock = None;
        for phase in [
            Phase::Begin,
            Phase::Change,
            Phase::End,
            Phase::Begin,
            Phase::Cancel,
        ] {
            let gesture = Gesture::Dock {
                phase,
                motion: 2,
                progress: -0.5,
                velocity: 0.,
            };
            let mut types = vec![];
            emit(gesture, |event| {
                let field = |key| CGEvent::integer_value_field(Some(event), key);
                assert_eq!(field(Field::EventSourceUserData), MARK);
                types.push(field(Field(55)));
                if field(HID_KIND) == 23 {
                    let expected =
                        super::super::gesture::dock_frame(phase, 2, -0.5, 0., modern_dock());
                    assert_eq!(decode(event, &mut dock), Some(expected));
                }
            });
            assert_eq!(types, [30, 29]);
            assert_eq!(
                dock.is_some(),
                matches!(phase, Phase::Begin | Phase::Change)
            );
        }
    }

    #[test]
    fn magnify_uses_hid_phase_bits_and_incremental_delta() {
        let mut phases = vec![];
        for phase in [Phase::Begin, Phase::Change, Phase::End, Phase::Cancel] {
            emit(
                Gesture::Zoom {
                    phase,
                    delta: 0.125,
                },
                |event| {
                    phases.push(CGEvent::integer_value_field(Some(event), PHASE));
                    assert_eq!(CGEvent::integer_value_field(Some(event), HID_KIND), 8);
                    assert_eq!(
                        CGEvent::double_value_field(Some(event), MAGNIFICATION),
                        0.125
                    );
                },
            );
        }
        assert_eq!(phases, [1, 2, 4, 8]);
    }
}
