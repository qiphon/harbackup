// AppKit samples the background input panel independently of WKWebView and HTTP.
// Only normalized, authorized packets enter the existing encrypted transport.
use super::{Packet, gesture::Gesture, input::Stroke};
use serde::Deserialize;
use std::{collections::VecDeque, sync::Mutex, time::Duration};
use tokio::sync::Notify;

pub(super) const PERIOD: Duration = Duration::from_millis(8);

// One sender owns the challenge chain. Keep just the latest absolute position
// during a slow reply, but preserve the position and order of discrete input.
#[derive(Default)]
pub(super) struct Feed {
    pending: Mutex<Pending>,
    ready: Notify,
}

#[derive(Default)]
struct Pending {
    actions: VecDeque<Queued>,
    motion: Option<Packet>,
    buttons: u8,
    target: Option<[f64; 2]>,
    ended: Option<Result<(), String>>,
}

struct Queued {
    packet: Packet,
    discrete: bool,
}

// Never merge across a click, key, gesture boundary or a change of gesture.
// Keep the latest coordinates and cap any delayed scroll to one normal packet.
fn merge_tail(prev: &mut Packet, next: &Packet) -> bool {
    if prev.pixels.is_some() != next.pixels.is_some() {
        return false;
    }
    match (&mut prev.gesture, next.gesture) {
        (Some(a), Some(b)) => {
            if !a.merge(b) {
                return false;
            }
        }
        (None, None) => {}
        _ => return false,
    }
    if let (Some(a), Some(b)) = (&mut prev.pixels, next.pixels) {
        for i in 0..2 {
            a[i] = a[i].saturating_add(b[i]).clamp(-320, 320);
        }
    }
    prev.x = next.x;
    prev.y = next.y;
    prev.wheel = prev.wheel.saturating_add(next.wheel).clamp(-8, 8);
    prev.horizontal = prev.horizontal.saturating_add(next.horizontal).clamp(-8, 8);
    true
}

impl Feed {
    pub fn push(&self, mut packet: Packet, target: Option<[f64; 2]>) -> bool {
        let mut q = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if q.ended.is_some() || q.target.is_some() {
            return false;
        }
        let discrete = packet.buttons != q.buttons || packet.stroke.is_some();
        let action = discrete
            || packet.pixels.is_some()
            || packet.gesture.is_some()
            || packet.wheel != 0
            || packet.horizontal != 0;
        q.buttons = packet.buttons;
        if target.is_some() {
            // A deliberate return releases the buttons. Never replay buffered
            // input after the user has pulled back across the boundary.
            q.actions.clear();
            q.target = target;
            q.motion = Some(packet);
        } else if action {
            q.motion = None;
            let merged = !discrete
                && q.actions
                    .back_mut()
                    .is_some_and(|last| !last.discrete && merge_tail(&mut last.packet, &packet));
            if !merged {
                if q.actions.len() >= 32 {
                    // Interleaved scroll, swipe and pinch can defeat adjacent
                    // merging. Discard stale gesture history, never a key or click.
                    q.actions.retain(|p| p.discrete);
                    packet.gesture = Some(Gesture::Cancel);
                }
                if q.actions.len() < 32 {
                    q.actions.push_back(Queued { packet, discrete });
                } else if discrete {
                    q.actions.clear();
                    q.ended = Some(Err("输入积压，已停止控制。".into()));
                }
            }
        } else {
            q.motion = Some(packet);
        }
        let running = q.ended.is_none() && q.target.is_none();
        drop(q);
        self.ready.notify_one();
        running
    }

    pub fn close(&self, result: Result<(), String>) {
        let mut q = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        q.ended.get_or_insert(result);
        q.actions.clear();
        q.motion = None;
        drop(q);
        self.ready.notify_one();
    }

    pub async fn next(&self) -> Result<Option<(Packet, Option<[f64; 2]>)>, String> {
        loop {
            {
                let mut q = self.pending.lock().map_err(|_| "鼠标服务不可用")?;
                if let Some(end) = &q.ended {
                    return end.clone().map(|()| None);
                }
                if let Some(Queued { packet, .. }) = q.actions.pop_front() {
                    return Ok(Some((packet, None)));
                }
                if let Some(packet) = q.motion.take() {
                    return Ok(Some((packet, q.target)));
                }
            }
            // notify_one retains a permit if the producer wins this race.
            self.ready.notified().await;
        }
    }
}

#[derive(Deserialize)]
pub struct Route {
    display: [f64; 5],
    vertical: bool,
    forward: bool,
    x: u16,
    y: u16,
    pub(super) keyboard: bool,
}

#[derive(Default)]
pub(super) struct Events {
    pub changes: Vec<u8>,
    pub wheel: f64,
    pub horizontal: f64,
    pub precise: bool,
    pub strokes: Vec<Stroke>,
    pub gestures: VecDeque<Gesture>,
    pub stopped: bool,
}

// Gesture changes can arrive faster than both the sampler and the network.
fn queue_gesture(queue: &mut VecDeque<Gesture>, gesture: Gesture) {
    if let Some(g) = gesture.bounded()
        && !queue.back_mut().is_some_and(|last| last.merge(g))
    {
        if queue.len() >= 32 {
            // Abandon a pathological gesture sequence without losing the session.
            queue.clear();
            queue.push_back(Gesture::Cancel);
        } else {
            queue.push_back(g);
        }
    }
}

impl Events {
    pub fn gesture(&mut self, gesture: Gesture) {
        queue_gesture(&mut self.gestures, gesture);
    }
}

pub(super) struct Stream {
    route: Route,
    overshoot: f64,
    returning: bool,
    buttons: u8,
    changes: VecDeque<u8>,
    strokes: VecDeque<Stroke>,
    gestures: VecDeque<Gesture>,
    wheel: f64,
    horizontal: f64,
}

impl Stream {
    pub fn new(route: Route) -> Result<Self, String> {
        let [_, _, w, h, scale] = route.display;
        if !route.display.iter().all(|x| x.is_finite()) || w < 1. || h < 1. || scale <= 0. {
            return Err("无法获取本机屏幕尺寸。".into());
        }
        Ok(Self {
            route,
            overshoot: 0.,
            returning: false,
            buttons: 0,
            changes: VecDeque::new(),
            strokes: VecDeque::new(),
            gestures: VecDeque::new(),
            wheel: 0.,
            horizontal: 0.,
        })
    }

    // Match mouseEdge.ts on mixed-scale displays, including negative origins.
    pub fn return_point(&self) -> Option<[f64; 2]> {
        let Route {
            display: [left, top, w, h, scale],
            vertical,
            forward,
            x,
            y,
            ..
        } = self.route;
        if !self.returning {
            return None;
        }
        let (span, across, offset) = if vertical { (h, w, x) } else { (w, h, y) };
        let inset = (16. * scale).min((span / 2.).floor());
        let along = if forward { span - 1. - inset } else { inset };
        let other = (f64::from(offset) / 65535. * (across - 1.)).round();
        Some(if vertical {
            [left + other, top + along]
        } else {
            [left + along, top + other]
        })
    }

    pub fn update(
        &mut self,
        dx: f64,
        dy: f64,
        events: Events,
        elapsed: Duration,
    ) -> Result<Option<Packet>, String> {
        if self.changes.len() + events.changes.len() > 32
            || self.strokes.len() + events.strokes.len() > 128
        {
            return Err("输入积压，已停止控制。".into());
        }
        self.changes.extend(events.changes);
        for gesture in events.gestures {
            queue_gesture(&mut self.gestures, gesture);
        }
        if self.route.keyboard {
            self.strokes.extend(events.strokes);
        }
        self.wheel = (self.wheel + events.wheel).clamp(-8., 8.);
        self.horizontal = (self.horizontal + events.horizontal).clamp(-8., 8.);
        let pixels = events
            .precise
            .then(|| {
                [events.horizontal, events.wheel]
                    .map(|lines| (lines * 40.).round().clamp(-320., 320.) as i16)
            })
            .filter(|delta| *delta != [0, 0]);
        let route = &mut self.route;
        let [_, _, w, h, scale] = route.display;
        let (axis, span, delta) = if route.vertical {
            (route.y, h, dy)
        } else {
            (route.x, w, dx)
        };
        let remaining =
            f64::from(if route.forward { axis } else { u16::MAX - axis }) * span / 65535.;
        let outward = if route.forward { -delta } else { delta };
        route.x = (f64::from(route.x) + dx * 65535. / w).round() as u16;
        route.y = (f64::from(route.y) + dy * 65535. / h).round() as u16;
        let axis = if route.vertical { route.y } else { route.x };
        if axis != (if route.forward { 0 } else { u16::MAX })
            || !self.changes.is_empty()
            || outward < 0.
        {
            self.overshoot = 0.;
        } else {
            self.overshoot += (outward - remaining).max(0.);
        }
        self.returning = self.overshoot >= (if self.buttons == 0 { 6. } else { 64. }) * scale;
        let wheel = self.wheel as i8;
        let horizontal = self.horizontal as i8;
        if !self.returning
            && dx == 0.
            && dy == 0.
            && self.changes.is_empty()
            && self.strokes.is_empty()
            && self.gestures.is_empty()
            && pixels.is_none()
            && wheel == 0
            && horizontal == 0
            && (self.buttons == 0 || elapsed < Duration::from_millis(200))
        {
            return Ok(None);
        }
        self.wheel -= f64::from(wheel);
        self.horizontal -= f64::from(horizontal);
        let stroke = if self.returning {
            self.buttons = 0;
            None
        } else if let Some(buttons) = self.changes.pop_front() {
            self.buttons = buttons;
            None
        } else {
            self.strokes.pop_front()
        };
        let gesture = if self.returning {
            Some(Gesture::Cancel)
        } else if stroke.is_none() {
            self.gestures.pop_front()
        } else {
            None
        };
        Ok(Some(Packet {
            x: route.x,
            y: route.y,
            buttons: self.buttons,
            wheel,
            horizontal,
            stroke,
            gesture,
            pixels,
            gesture_keys: false,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route() -> Route {
        Route {
            display: [0., 0., 1920., 1080., 1.],
            vertical: false,
            forward: true,
            x: 512,
            y: 30368,
            keyboard: true,
        }
    }

    fn stroke() -> Stroke {
        Stroke {
            key: "a".into(),
            physical: true,
            primary: false,
            ctrl: false,
            alt: false,
            shift: false,
        }
    }

    #[tokio::test]
    async fn slow_ack_coalesces_motion_without_replaying_missed_ticks() {
        assert_eq!(PERIOD, Duration::from_millis(8));
        let mut state = Stream::new(route()).unwrap();
        let feed = Feed::default();
        let first = state
            .update(5., 0., Events::default(), PERIOD)
            .unwrap()
            .unwrap();
        assert!(feed.push(first, None));
        let (sent, _) = feed.next().await.unwrap().unwrap();
        // Simulate a delayed ACK while 64 more AppKit samples arrive.
        for _ in 0..64 {
            let p = state
                .update(3., 1., Events::default(), PERIOD)
                .unwrap()
                .unwrap();
            assert!(feed.push(p, None));
        }
        let (latest, _) = feed.next().await.unwrap().unwrap();
        assert_eq!((latest.x, latest.y), (sent.x + 64 * 102, sent.y + 64 * 61));
        assert!(tokio::time::timeout(PERIOD, feed.next()).await.is_err());
    }

    #[tokio::test]
    async fn scroll_burst_keeps_sub_line_pixels_and_never_fills_the_click_queue() {
        let mut state = Stream::new(route()).unwrap();
        let feed = Feed::default();
        // More than 32 precise samples arrive during one delayed reply.
        for i in 0..128 {
            let events = Events {
                wheel: 0.025,
                horizontal: -0.05,
                precise: true,
                changes: if i == 64 { vec![1] } else { vec![] },
                ..Default::default()
            };
            let packet = state.update(0., 0., events, PERIOD).unwrap().unwrap();
            assert_eq!(packet.pixels, Some([-2, 1]));
            assert!(feed.push(packet, None));
        }
        let mut lines = [0, 0];
        for (buttons, pixels) in [(0, [-128, 64]), (1, [-2, 1]), (1, [-126, 63])] {
            let (p, _) = feed.next().await.unwrap().unwrap();
            assert_eq!((p.buttons, p.pixels), (buttons, Some(pixels)));
            lines[0] += p.horizontal;
            lines[1] += p.wheel;
        }
        assert_eq!(lines, [-6, 3]); // fallback for older and non-Mac peers
        assert!(tokio::time::timeout(PERIOD, feed.next()).await.is_err());
    }

    #[tokio::test]
    async fn pinch_and_dock_coalesce_only_changes_and_return_cancels_the_gesture() {
        use super::super::gesture::Phase::*;
        let mut state = Stream::new(route()).unwrap();
        let feed = Feed::default();
        let zoom = |phase, delta| Gesture::Zoom { phase, delta };
        let dock = |phase, progress| Gesture::Dock {
            phase,
            motion: 2,
            progress,
            velocity: 0.,
        };
        let mut send = |g| {
            let mut events = Events::default();
            events.gesture(g);
            let packet = state.update(0., 0., events, PERIOD).unwrap().unwrap();
            assert!(feed.push(packet, None));
        };
        send(zoom(Begin, 0.));
        for _ in 0..64 {
            send(zoom(Change, 1. / 128.));
        }
        send(zoom(End, 0.));
        send(dock(Begin, 0.));
        for i in 1..=64 {
            send(dock(Change, -(i as f64) / 128.));
        }
        send(dock(Cancel, 0.));
        for g in [
            zoom(Begin, 0.),
            zoom(Change, 0.5),
            zoom(End, 0.),
            dock(Begin, 0.),
            dock(Change, -0.5),
            dock(Cancel, 0.),
        ] {
            let (p, _) = feed.next().await.unwrap().unwrap();
            assert_eq!(p.gesture, Some(g));
            assert!(p.stroke.is_none());
        }
        let mut events = Events::default();
        events.gesture(zoom(Begin, 0.));
        for _ in 0..200 {
            events.gesture(zoom(Change, 0.001));
        }
        assert_eq!(events.gestures.len(), 2);
        let p = state.update(-500., 0., events, PERIOD).unwrap().unwrap();
        assert_eq!(p.gesture, Some(Gesture::Cancel));
        assert!(state.return_point().is_some());
    }

    #[tokio::test]
    async fn mixed_gesture_overload_keeps_keys_and_button_transitions() {
        let mut state = Stream::new(route()).unwrap();
        let feed = Feed::default();
        for i in 0..130 {
            let mut events = Events::default();
            match i {
                0 => events.changes.push(1),
                30 => events.strokes.push(stroke()),
                129 => events.changes.push(0),
                n if n % 2 == 0 => events.gesture(Gesture::SmartZoom),
                _ => events.wheel = 1.,
            }
            let packet = state.update(0., 0., events, PERIOD).unwrap().unwrap();
            assert!(feed.push(packet, None));
        }
        let mut actions = vec![];
        while let Ok(Ok(Some((p, _)))) = tokio::time::timeout(PERIOD, feed.next()).await {
            if p.stroke.is_some() || p.buttons == 0 || actions.is_empty() {
                actions.push((p.buttons, p.stroke.is_some()));
            }
        }
        assert_eq!(actions, [(1, false), (1, true), (0, false)]);
    }

    #[tokio::test]
    async fn slow_ack_keeps_click_coordinates_scroll_and_keystrokes_in_order() {
        let mut state = Stream::new(route()).unwrap();
        let feed = Feed::default();
        for events in [
            Events::default(),
            Events {
                changes: vec![1],
                ..Default::default()
            },
            Events {
                changes: vec![0],
                ..Default::default()
            },
            Events {
                strokes: vec![stroke()],
                ..Default::default()
            },
            Events {
                wheel: 2.,
                ..Default::default()
            },
            Events::default(),
        ] {
            let p = state.update(3., 0., events, PERIOD).unwrap().unwrap();
            assert!(feed.push(p, None));
        }
        for (i, buttons) in [1, 0, 0, 0, 0].into_iter().enumerate() {
            let (p, target) = feed.next().await.unwrap().unwrap();
            assert_eq!(p.x, 512 + (i as u16 + 2) * 102);
            assert_eq!(p.buttons, buttons);
            assert_eq!(p.stroke.is_some(), i == 2);
            assert_eq!(p.wheel, if i == 3 { 2 } else { 0 });
            assert!(target.is_none());
        }
    }

    #[tokio::test]
    async fn stop_focus_loss_overflow_and_return_discard_pending_input() {
        for result in [Ok(()), Err("失去焦点".to_owned())] {
            let feed = Feed::default();
            let mut state = Stream::new(route()).unwrap();
            let p = state
                .update(2., 0., Events::default(), PERIOD)
                .unwrap()
                .unwrap();
            assert!(feed.push(p, None));
            feed.close(result.clone());
            feed.close(Ok(()));
            assert_eq!(
                feed.next().await.map(|p| p.is_some()),
                result.map(|_| false)
            );
        }
        let mut state = Stream::new(route()).unwrap();
        let feed = Feed::default();
        for i in 0..33 {
            let e = Events {
                strokes: vec![stroke()],
                ..Default::default()
            };
            let p = state.update(0., 0., e, PERIOD).unwrap().unwrap();
            assert_eq!(feed.push(p, None), i < 32);
        }
        assert!(feed.next().await.is_err());
        let feed = Feed::default();
        let p = state
            .update(
                0.,
                0.,
                Events {
                    changes: vec![1],
                    ..Default::default()
                },
                PERIOD,
            )
            .unwrap()
            .unwrap();
        assert!(feed.push(p, None));
        let end = state
            .update(-200., 0., Events::default(), PERIOD)
            .unwrap()
            .unwrap();
        assert!(!feed.push(end, state.return_point()));
        let (p, target) = feed.next().await.unwrap().unwrap();
        assert_eq!((p.buttons, target), (0, Some([1903., 500.])));
    }

    #[test]
    fn minimized_panel_preserves_click_order_and_normalized_return_point() {
        let mut state = Stream::new(route()).unwrap();
        let events = Events {
            changes: vec![1, 0],
            wheel: 1.5,
            horizontal: -1.,
            strokes: vec![stroke()],
            ..Events::default()
        };
        let press = state
            .update(15., 0., events, Duration::ZERO)
            .unwrap()
            .unwrap();
        assert_eq!(
            (
                press.x,
                press.y,
                press.buttons,
                press.wheel,
                press.horizontal
            ),
            (1024, 30368, 1, 1, -1)
        );
        assert!(press.stroke.is_none());
        let release = state
            .update(0., 0., Events::default(), Duration::ZERO)
            .unwrap()
            .unwrap();
        assert_eq!(release.buttons, 0);
        assert!(release.stroke.is_none());
        let typed = state
            .update(
                0.,
                0.,
                Events {
                    wheel: 0.5,
                    ..Default::default()
                },
                Duration::ZERO,
            )
            .unwrap()
            .unwrap();
        assert_eq!(typed.stroke.unwrap().key, "a");
        assert_eq!(typed.wheel, 1);
        assert_eq!(state.return_point(), None);
        state
            .update(-100., 0., Events::default(), Duration::ZERO)
            .unwrap();
        assert_eq!(state.return_point(), Some([1903., 500.]));
    }

    #[test]
    fn pointer_only_never_sends_text_or_idle_traffic_and_caps_queues() {
        let mut state = Stream::new(Route {
            keyboard: false,
            ..route()
        })
        .unwrap();
        for _ in 0..500 {
            let e = Events {
                strokes: vec![stroke()],
                ..Default::default()
            };
            assert!(
                state
                    .update(0., 0., e, Duration::from_secs(10))
                    .unwrap()
                    .is_none()
            );
        }
        let e = Events {
            changes: vec![1; 33],
            ..Default::default()
        };
        assert!(state.update(0., 0., e, Duration::ZERO).is_err());
        let e = Events {
            strokes: (0..129).map(|_| stroke()).collect(),
            ..Default::default()
        };
        assert!(state.update(0., 0., e, Duration::ZERO).is_err());
    }

    #[test]
    fn drag_uses_keepalives_then_releases_on_deliberate_return() {
        let mut state = Stream::new(Route {
            display: [-2560., -400., 2560., 1600., 2.],
            vertical: true,
            forward: false,
            x: 0,
            y: 65023,
            ..route()
        })
        .unwrap();
        let events = Events {
            changes: vec![1],
            ..Default::default()
        };
        state.update(0., 0., events, Duration::ZERO).unwrap();
        assert!(
            state
                .update(0., 0., Events::default(), Duration::from_millis(199))
                .unwrap()
                .is_none()
        );
        let keepalive = state
            .update(0., 0., Events::default(), Duration::from_millis(200))
            .unwrap()
            .unwrap();
        assert_eq!(keepalive.buttons, 1);
        state
            .update(0., 60., Events::default(), Duration::ZERO)
            .unwrap();
        assert_eq!(state.return_point(), None);
        let end = state
            .update(
                0.,
                100.,
                Events {
                    strokes: vec![stroke()],
                    ..Default::default()
                },
                Duration::ZERO,
            )
            .unwrap()
            .unwrap();
        assert_eq!(end.buttons, 0);
        assert!(end.stroke.is_none());
        assert_eq!(state.return_point(), Some([-2560., -368.]));
    }

    #[test]
    fn rejects_invalid_displays_and_clamps_large_motion() {
        assert!(
            Stream::new(Route {
                display: [0.; 5],
                ..route()
            })
            .is_err()
        );
        let mut state = Stream::new(route()).unwrap();
        let end = state
            .update(4000., -5000., Events::default(), Duration::ZERO)
            .unwrap()
            .unwrap();
        assert_eq!((end.x, end.y), (65535, 0));
        assert!(state.return_point().is_none());
    }
}
