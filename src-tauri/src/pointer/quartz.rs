// The tap lives on the panel's main run loop and watches only gesture event
// types. Neither the tap nor its callback observes keys or pointer motion.
use super::gesture::{Gesture, Phase};
use objc2_app_kit::{NSEvent, NSEventPhase, NSEventType};
use objc2_core_foundation::{
    CFMachPort, CFRetained, CFRunLoop, CFRunLoopSource, kCFRunLoopCommonModes,
};
use objc2_core_graphics::{
    CGEvent, CGEventField as Field, CGEventTapLocation as Location, CGEventTapOptions,
    CGEventTapPlacement, CGEventTapProxy, CGEventType,
};
use std::{ffi::c_void, ptr::NonNull};

// WindowServer gesture fields are undocumented. Restrict decoding and
// synthesis to known values, and never forward raw event data across the LAN.
const MARK: i64 = 0x4142_4753;
const HID_KIND: Field = Field(110);
const MAGNIFICATION: Field = Field(113);
const MOTION: Field = Field(123);
const PROGRESS: Field = Field(124);
const VELOCITY: Field = Field(129);
const PHASE: Field = Field(132);

pub(super) struct Tap {
    port: CFRetained<CFMachPort>,
    source: CFRetained<CFRunLoopSource>,
}

impl Tap {
    pub fn install() -> Option<Self> {
        let run_loop = CFRunLoop::main()?;
        let mask = [18, 19, 20, 29, 30, 31, 32]
            .into_iter()
            .fold(0, |m, event| m | (1u64 << event));
        let port = [Location::HIDEventTap, Location::SessionEventTap]
            .into_iter()
            .find_map(|location| {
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
            })?;
        let source = CFMachPort::new_run_loop_source(None, Some(&port), 0)?;
        // SAFETY: CoreFoundation exports the immutable common-modes constant.
        run_loop.add_source(Some(&source), unsafe { kCFRunLoopCommonModes });
        let tap = Self { port, source };
        tap.enable();
        CGEvent::tap_is_enabled(&tap.port).then_some(tap)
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
        return event.as_ptr();
    }
    // SAFETY: Quartz lends the event only for this callback. Pass it back
    // unchanged, or consume it without retaining or releasing it.
    let borrowed = unsafe { event.as_ref() };
    if CGEvent::integer_value_field(Some(borrowed), Field::EventSourceUserData) != MARK
        && super::mac::capture_gesture(borrowed)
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
    let phase = match int(PHASE) {
        1 => Phase::Begin,
        2 => Phase::Change,
        4 => Phase::End,
        8 => Phase::Cancel,
        _ => return None,
    };
    // Some end packets carry no direction. Only reuse a value from this swipe.
    if phase == Phase::Begin || dock.is_none() {
        *dock = u8::try_from(int(MOTION))
            .ok()
            .filter(|v| (1..=4).contains(v));
    }
    let motion = (*dock)?;
    if matches!(phase, Phase::End | Phase::Cancel) {
        *dock = None;
    }
    Some(Gesture::Dock {
        phase,
        motion,
        progress: CGEvent::double_value_field(Some(event), PROGRESS),
        velocity: CGEvent::double_value_field(Some(event), VELOCITY),
    })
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

pub(super) fn post(gesture: Gesture) {
    emit(gesture, |event| {
        CGEvent::post(Location::SessionEventTap, Some(event))
    });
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
                    assert_eq!(decode(event, &mut dock), Some(gesture));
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
