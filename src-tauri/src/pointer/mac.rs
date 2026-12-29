/**
 * @Description 使用当前会话的非激活面板统一采集前台和后台跨屏输入。
 * @FilePath src-tauri/src/pointer/mac.rs
 */
use super::quartz;
use super::stream::{Events, Feed, PERIOD, Stream};
use objc2::runtime::{NSObjectProtocol, ProtocolObject};
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained};
use objc2_app_kit::{
    NSBackingStoreType, NSColor, NSCursor, NSEvent, NSEventModifierFlags as Flags,
    NSEventType as Kind, NSFloatingWindowLevel, NSPanel, NSScreen, NSTextInputClient, NSTextView,
    NSWindowCollectionBehavior as Behavior, NSWindowStyleMask,
};
use objc2_core_graphics::{
    CGAssociateMouseAndMouseCursorPosition, CGError, CGWarpMouseCursorPosition,
};
use objc2_foundation::{
    NSActivityOptions, NSArray, NSPoint, NSProcessInfo, NSRect, NSRunLoop, NSRunLoopCommonModes,
    NSSize, NSTimer, ns_string,
};
use std::{
    cell::{Cell, RefCell},
    sync::Arc,
    time::{Duration, Instant},
};

#[derive(Default)]
struct State {
    field: Option<Retained<NSTextView>>,
    buttons: Cell<u8>,
    overflow: Cell<bool>,
    events: RefCell<Events>,
}

define_class!(
    // SAFETY: NSPanel is subclassable, all state and callbacks are main-thread only.
    #[unsafe(super(NSPanel))]
    #[thread_kind = MainThreadOnly]
    #[name = "AutoBackupCrossScreenPanel"]
    #[ivars = State]
    struct InputPanel;

    impl InputPanel {
        #[unsafe(method(canBecomeKeyWindow))]
        fn can_become_key(&self) -> bool { true }

        #[unsafe(method(canBecomeMainWindow))]
        fn can_become_main(&self) -> bool { false }

        #[unsafe(method(samplePointer:))]
        fn sample_pointer(&self, _timer: &NSTimer) {
            self.sample(false);
        }

        #[unsafe(method(sendEvent:))]
        fn send_event(&self, event: &NSEvent) {
            let state = self.ivars();
            let kind = event.r#type();
            if self.isKeyWindow() {
                match kind {
                    Kind::MouseMoved | Kind::LeftMouseDragged | Kind::RightMouseDragged |
                    Kind::OtherMouseDragged => {
                        self.sample(true);
                        return;
                    }
                    Kind::KeyDown => {
                        if event.keyCode() == 53 {
                            state.events.borrow_mut().stopped = true;
                            self.orderOut(None);
                        } else if let Some(field) = &state.field {
                            state.key(event, field);
                        }
                        return;
                    }
                    Kind::LeftMouseDown | Kind::RightMouseDown | Kind::OtherMouseDown |
                    Kind::LeftMouseUp | Kind::RightMouseUp | Kind::OtherMouseUp => {
                        let bit = match event.buttonNumber() { 0 => 1, 1 => 2, 2 => 4, _ => return };
                        let held = state.buttons.get();
                        let down = matches!(kind, Kind::LeftMouseDown | Kind::RightMouseDown | Kind::OtherMouseDown);
                        let next = if down {held | bit} else {held & !bit};
                        let mut events = state.events.borrow_mut();
                        if events.changes.len() >= 32 { state.overflow.set(true); return; }
                        state.buttons.set(next);
                        events.changes.push(next);
                        return;
                    }
                    Kind::Magnify | Kind::SmartMagnify | Kind::Swipe => {
                        // Local fallback when Accessibility is not available.
                        if let Some(gesture) = quartz::local(event) {
                            state.events.borrow_mut().gesture(gesture);
                        }
                        return;
                    }
                    Kind::ScrollWheel => {
                        let precise = event.hasPreciseScrollingDeltas();
                        let unit = if precise { 40. } else { 1. };
                        let mut events = state.events.borrow_mut();
                        events.precise |= precise;
                        events.wheel -= event.scrollingDeltaY() / unit;
                        events.horizontal -= event.scrollingDeltaX() / unit;
                        return;
                    }
                    _ => {}
                }
            }
            // SAFETY: preserve the superclass handler for other AppKit events.
            unsafe { let _: () = msg_send![super(self), sendEvent: event]; }
        }
    }
);

impl InputPanel {
    /**
     * 移动和拖动事件直接触发采样，定时器负责补采、保活和失焦检查。
     * 两个入口共用同一位置基准，防止重复计入位移或把回中当成反向移动。
     */
    fn sample(&self, motion_event: bool) {
        ACTIVE.with(|slot| {
            let Ok(mut slot) = slot.try_borrow_mut() else {
                return;
            };
            let Some(s) = slot.as_mut() else { return };
            let Some(sampler) = &s.sampler else { return };
            if !std::ptr::eq(self, &*s.panel) || !sampler.timer.isValid() {
                return;
            }
            if motion_event && sampler.last.elapsed() < PERIOD / 2 {
                return;
            }
            let sample = s.poll();
            if let Some(sampler) = &mut s.sampler
                && !sampler.publish(sample)
            {
                sampler.timer.invalidate();
            }
        });
    }
}

impl State {
    fn key(&self, event: &NSEvent, field: &NSTextView) {
        let flags = event.modifierFlags();
        let shortcut = flags.intersects(Flags::Control | Flags::Command | Flags::Option);
        let named = match event.keyCode() {
            36 | 76 => "Enter",
            48 => "Tab",
            51 => "Backspace",
            117 => "Delete",
            123 => "ArrowLeft",
            124 => "ArrowRight",
            125 => "ArrowDown",
            126 => "ArrowUp",
            115 => "Home",
            119 => "End",
            116 => "PageUp",
            121 => "PageDown",
            122 => "F1",
            120 => "F2",
            99 => "F3",
            118 => "F4",
            96 => "F5",
            97 => "F6",
            98 => "F7",
            100 => "F8",
            101 => "F9",
            109 => "F10",
            103 => "F11",
            111 => "F12",
            _ => "",
        };
        let emit = |key: String, physical: bool| {
            let mut events = self.events.borrow_mut();
            if events.strokes.len() >= 128 {
                self.overflow.set(true);
                return;
            }
            events.strokes.push(super::input::Stroke {
                key,
                physical,
                primary: physical && flags.contains(Flags::Command),
                shift: physical && flags.contains(Flags::Shift),
                alt: physical && flags.contains(Flags::Option),
                ctrl: physical && flags.contains(Flags::Control),
            });
        };
        let marked = field.hasMarkedText();
        if !marked && !named.is_empty() {
            emit(named.into(), true);
        } else if !marked && shortcut {
            if let Some(s) = event.charactersIgnoringModifiers() {
                let s = s.to_string();
                if s.chars().count() == 1 && !s.contains(char::is_control) {
                    emit(s, true);
                }
            }
        } else {
            // Let AppKit compose text. Never send marked (uncommitted) letters.
            field.interpretKeyEvents(&NSArray::from_slice(&[event]));
            if !field.hasMarkedText() {
                let text = field.string().to_string();
                field.setString(ns_string!(""));
                for ch in text.chars().filter(|c| !c.is_control()) {
                    emit(ch.to_string(), !marked && text.len() == 1);
                }
            }
        }
    }
}

struct Sampler {
    timer: Retained<NSTimer>,
    activity: Retained<ProtocolObject<dyn NSObjectProtocol>>,
    feed: Arc<Feed>,
    stream: Stream,
    last: Instant,
}

impl Sampler {
    fn publish(&mut self, sample: Result<(f64, f64, Events), String>) -> bool {
        if matches!(&sample, Ok((_, _, events)) if events.stopped) {
            self.feed.close(Ok(()));
            return false;
        }
        match sample
            .and_then(|(dx, dy, events)| self.stream.update(dx, dy, events, self.last.elapsed()))
        {
            Ok(Some(packet)) => {
                self.last = Instant::now();
                self.feed.push(packet, self.stream.return_point())
            }
            Ok(None) => true,
            Err(error) => {
                self.feed.close(Err(error));
                false
            }
        }
    }
}

impl Drop for Sampler {
    fn drop(&mut self) {
        self.timer.invalidate();
        self.feed.close(Ok(()));
        // SAFETY: This is the original activity token and its only end call.
        unsafe { NSProcessInfo::processInfo().endActivity(&self.activity) };
    }
}

pub(super) fn attach(id: u32, stream: Stream, feed: Arc<Feed>) -> Result<(), String> {
    ACTIVE.with_borrow_mut(|slot| {
        let s = slot
            .as_mut()
            .filter(|s| s.id == id && s.sampler.is_none())
            .ok_or("跨屏控制会话已结束或正在使用。")?;
        // SAFETY: InputPanel implements samplePointer: with a single NSTimer
        // argument. Creation, callback and invalidation all run on AppKit.
        let timer = unsafe {
            NSTimer::timerWithTimeInterval_target_selector_userInfo_repeats(
                PERIOD.as_secs_f64(),
                &s.panel,
                objc2::sel!(samplePointer:),
                None,
                true,
            )
        };
        timer.setTolerance(0.);
        let activity = NSProcessInfo::processInfo().beginActivityWithOptions_reason(
            NSActivityOptions::UserInitiatedAllowingIdleSystemSleep
                | NSActivityOptions::LatencyCritical,
            ns_string!("AutoBackup cross-screen pointer control"),
        );
        // SAFETY: Install on the current (main) run loop, including tracking modes.
        unsafe { NSRunLoop::mainRunLoop().addTimer_forMode(&timer, NSRunLoopCommonModes) };
        s.sampler = Some(Sampler {
            timer,
            activity,
            feed,
            stream,
            last: Instant::now(),
        });
        Ok(())
    })
}

struct Session {
    id: u32,
    panel: Retained<InputPanel>,
    sampler: Option<Sampler>,
    renewed: Instant,
    scale: f64,
    primary_height: f64,
    center: NSPoint,
    motion: super::Capture,
    warped_at: Instant,
    taps: Vec<quartz::Tap>,
    dock: Option<u8>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Session>> = const { RefCell::new(None) };
    static NEXT: Cell<u32> = const { Cell::new(0) };
}

/**
 * 回中及回屏后立即恢复鼠标关联，避免系统短暂停止响应物理移动。
 * 非激活面板可能无法更改关联，此时保留已生效的定位结果。
 */
fn warp(point: NSPoint) -> Result<(), String> {
    if CGWarpMouseCursorPosition(point) != CGError::Success {
        return Err(super::POSITION_ERROR.into());
    }
    let _ = CGAssociateMouseAndMouseCursorPosition(true);
    Ok(())
}

impl Drop for Session {
    fn drop(&mut self) {
        self.taps.clear();
        self.sampler.take();
        self.panel.orderOut(None);
        NSCursor::unhide();
    }
}

pub(super) fn start(mtm: MainThreadMarker, keyboard: bool) -> Result<(u32, bool), String> {
    ACTIVE.with_borrow_mut(|slot| slot.take());
    let screens = NSScreen::screens(mtm);
    let primary = screens.firstObject().ok_or("没有主屏幕")?;
    let primary_height = primary.frame().size.height;
    let scale = primary.backingScaleFactor();
    let mouse = NSEvent::mouseLocation();
    let screen = screens
        .iter()
        .find(|s| {
            let frame = s.frame();
            (mouse.x - frame.mid().x).abs() <= frame.size.width / 2.
                && (mouse.y - frame.mid().y).abs() <= frame.size.height / 2.
        })
        .unwrap_or(primary);
    let frame = screen.visibleFrame();
    let center = frame.mid();
    let size = NSSize::new(frame.size.width.min(700.), frame.size.height.min(500.));
    let rect = NSRect::new(
        NSPoint::new(center.x - size.width / 2., center.y - size.height / 2.),
        size,
    );
    let field = keyboard.then(|| {
        let view =
            NSTextView::initWithFrame(NSTextView::alloc(mtm), NSRect::new(NSPoint::ZERO, size));
        view.setDrawsBackground(false);
        view.setTextColor(Some(&NSColor::clearColor()));
        view.setInsertionPointColor(Some(&NSColor::clearColor()));
        view.setRichText(false);
        view.setAllowsUndo(false);
        view
    });
    let allocated = InputPanel::alloc(mtm).set_ivars(State {
        field,
        ..Default::default()
    });
    // SAFETY: NSPanel's designated initializer with a valid rect, on the main thread.
    let panel: Retained<InputPanel> = unsafe {
        msg_send![super(allocated),
        initWithContentRect: rect, styleMask: NSWindowStyleMask::NonactivatingPanel,
        backing: NSBackingStoreType::Buffered, defer: false]
    };
    panel.setHasShadow(false);
    panel.setAcceptsMouseMovedEvents(true);
    panel.setBecomesKeyOnlyIfNeeded(false);
    panel.setOpaque(false);
    // A completely clear pixel is click-through on macOS.
    panel.setBackgroundColor(Some(&NSColor::colorWithWhite_alpha(0., 1. / 255.)));
    panel.setExcludedFromWindowsMenu(true);
    panel.setHidesOnDeactivate(false);
    panel.setLevel(NSFloatingWindowLevel);
    panel.setCollectionBehavior(
        Behavior::MoveToActiveSpace | Behavior::FullScreenAuxiliary | Behavior::Transient,
    );
    if let Some(field) = &panel.ivars().field {
        panel.setContentView(Some(field));
        panel.makeFirstResponder(Some(field));
    }
    panel.makeKeyAndOrderFront(None);
    NSCursor::hide();
    let id = NEXT.with(|n| {
        n.set(n.get().wrapping_add(1).max(1));
        n.get()
    });
    let motion = super::Capture::new(
        [rect.origin.x.round() as i32, rect.origin.y.round() as i32],
        [(size.width / 2.) as i32, (size.height / 2.) as i32],
        1.,
    );
    let mut session = Session {
        id,
        panel,
        sampler: None,
        renewed: Instant::now(),
        scale,
        primary_height,
        center,
        motion,
        warped_at: Instant::now(),
        taps: quartz::Tap::install(),
        dock: None,
    };
    session.recenter()?;
    let has_tap = session.taps.iter().any(quartz::Tap::intercepts_system);
    ACTIVE.with_borrow_mut(|slot| *slot = Some(session));
    Ok((id, has_tap))
}

pub(super) fn restore_tap() {
    ACTIVE.with(|slot| {
        if let Ok(slot) = slot.try_borrow()
            && let Some(session) = slot.as_ref()
        {
            for tap in &session.taps {
                tap.enable();
            }
        }
    });
}

pub(super) fn capture_gesture(event: &objc2_core_graphics::CGEvent) -> bool {
    ACTIVE.with(|slot| {
        let Ok(mut slot) = slot.try_borrow_mut() else {
            return false;
        };
        let Some(s) = slot.as_mut() else { return false };
        if s.taps.is_empty()
            || !s.panel.isKeyWindow()
            || s.renewed.elapsed() >= super::LEASE
            || s.sampler
                .as_ref()
                .is_none_or(|sampler| !sampler.timer.isValid())
        {
            return false;
        }
        let Ok(mut events) = s.panel.ivars().events.try_borrow_mut() else {
            return false;
        };
        if events.stopped {
            return false;
        }
        if let Some(gesture) = quartz::decode(event, &mut s.dock) {
            events.gesture(gesture);
        }
        // Consume the entire gesture family, including begin/end wrappers, so
        // the local Dock cannot take focus mid-swipe.
        true
    })
}

impl Session {
    fn recenter(&mut self) -> Result<(), String> {
        warp(NSPoint::new(
            self.center.x,
            self.primary_height - self.center.y,
        ))?;
        // A queued Quartz warp may still read back the old edge. Never count
        // that jump as a physical movement back to the original screen.
        let p = NSEvent::mouseLocation();
        self.motion.land([p.x, p.y]);
        self.warped_at = Instant::now();
        Ok(())
    }
}

// Only the owner in the webview may renew the session. The native input
// loop must never keep its own authorization alive after a crash or reload.
pub(super) fn renew(id: u32) -> Option<bool> {
    ACTIVE.with_borrow_mut(|slot| {
        let s = slot.as_mut().filter(|s| s.id == id)?;
        if s.renewed.elapsed() > super::LEASE {
            return None;
        }
        s.renewed = Instant::now();
        Some(quartz::Tap::refresh(&mut s.taps))
    })
}

/** 用实际等待时间判断回中超时，避免高频移动事件提前耗尽重试次数。 */
fn panel_motion(
    motion: &mut super::Capture,
    point: [f64; 2],
    since_warp: Duration,
) -> Result<([f64; 2], bool), String> {
    if let Some(sample) = motion.sample(point) {
        return Ok(sample);
    }
    if !motion.land(point) && since_warp >= PERIOD * 8 {
        return Err(super::POSITION_ERROR.into());
    }
    Ok(([0., 0.], false))
}

impl Session {
    fn poll(&mut self) -> Result<(f64, f64, Events), String> {
        if self.renewed.elapsed() > super::LEASE {
            return Err("跨屏控制会话已超时。".into());
        }
        let (mut x, mut y) = (0., 0.);
        let state = self.panel.ivars();
        let events = state.events.take();
        if !events.stopped {
            if !self.panel.isKeyWindow() {
                return Err("跨屏控制已失去焦点。".into());
            }
            if state.overflow.get() {
                return Err("输入积压，已停止控制。".into());
            }
            let p = NSEvent::mouseLocation();
            let ([dx, dy], recenter) =
                panel_motion(&mut self.motion, [p.x, p.y], self.warped_at.elapsed())?;
            x = dx * self.scale;
            y = -dy * self.scale;
            if recenter {
                self.recenter()?;
            }
        }
        Ok((x, y, events))
    }
}

pub(super) fn finish(id: u32, target: Option<[f64; 2]>) -> Result<(), String> {
    let Some(session) = ACTIVE.with_borrow_mut(|slot| slot.take_if(|s| s.id == id)) else {
        return Ok(());
    };
    if let Some([x, y]) = target {
        warp(NSPoint::new(x / session.scale, y / session.scale))?;
    }
    Ok(())
}

pub(super) fn expire(id: u32) -> bool {
    ACTIVE.with_borrow_mut(|slot| {
        if let Some(s) = slot.as_ref().filter(|s| s.id == id) {
            if s.renewed.elapsed() <= super::LEASE {
                return false;
            }
            slot.take();
        }
        true
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn motion_events_and_timer_share_one_anchor_through_repeated_warps() {
        let mut motion = super::super::Capture::new([610, 290], [350, 250], 1.);
        let center = [960., 540.];
        let idle = Ok(([0., 0.], false));
        assert!(motion.land(center));
        for delta in [[270., 0.], [-270., 0.], [0., 190.], [0., -190.]] {
            let edge = [center[0] + delta[0], center[1] + delta[1]];
            assert_eq!(panel_motion(&mut motion, edge, PERIOD), Ok((delta, true)));
            for ms in 0..64 {
                assert_eq!(
                    panel_motion(&mut motion, edge, Duration::from_millis(ms)),
                    idle
                );
            }
            assert_eq!(panel_motion(&mut motion, center, PERIOD * 8), idle);
            let next = [center[0] + 1., center[1] - 1.];
            assert_eq!(
                panel_motion(&mut motion, next, PERIOD * 9),
                Ok(([1., -1.], false))
            );
            assert_eq!(panel_motion(&mut motion, next, PERIOD * 10), idle);
            assert_eq!(
                panel_motion(&mut motion, center, PERIOD * 11),
                Ok(([-1., 1.], false))
            );
        }
    }

    #[test]
    fn stalled_warp_expires_even_without_motion_events() {
        let mut motion = super::super::Capture::new([610, 290], [350, 250], 1.);
        assert_eq!(
            panel_motion(&mut motion, [1919., 540.], Duration::from_millis(64)),
            Err(super::super::POSITION_ERROR.into())
        );
    }
}
