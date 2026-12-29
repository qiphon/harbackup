// Windows Precision Touchpad frames can span multiple HID reports. Only
// complete sets of contacts on the same pad participate in a swipe.
use super::gesture::Swipe;

#[derive(Clone, Copy)]
pub(super) struct Contact {
    pub id: u32,
    pub x: f64,
    pub y: f64,
}

#[derive(Default)]
pub(super) struct Touchpad {
    remaining: usize,
    pending: Vec<Contact>,
    origin: Vec<Contact>,
    candidate: Option<Swipe>,
    wait_for_lift: bool,
}

impl Touchpad {
    pub fn report(
        &mut self,
        count: usize,
        contacts: impl Iterator<Item = Option<Contact>>,
    ) -> Option<Swipe> {
        if count > 10 {
            *self = Self::default();
            return None;
        }
        if count != 0 {
            self.remaining = count;
            self.pending.clear();
        }
        if self.remaining == 0 {
            // Some devices send an empty final frame instead of reporting
            // each contact with its tip switch cleared. Ignore orphaned tips.
            if contacts.flatten().next().is_some() {
                return None;
            }
            self.pending.clear();
            self.origin.clear();
            self.wait_for_lift = false;
            return self.candidate.take();
        }
        for finger in contacts.take(self.remaining) {
            self.remaining -= 1;
            if let Some(finger) = finger {
                self.pending.push(finger);
            }
        }
        if self.remaining != 0 {
            return None;
        }
        let n = self.pending.len();
        // A gradual lift from four to three must not also switch apps.
        if n < self.origin.len() || self.wait_for_lift {
            self.origin.clear();
            self.wait_for_lift = n != 0;
            return self.candidate.take();
        }
        if n > 4 {
            self.wait_for_lift = true;
            self.candidate = None;
            return None;
        }
        if n < 3 {
            return None;
        }
        self.pending.sort_unstable_by_key(|c| c.id);
        if n != self.origin.len()
            || self
                .pending
                .iter()
                .zip(&self.origin)
                .any(|(a, b)| a.id != b.id)
        {
            self.origin.clone_from(&self.pending);
            self.candidate = None;
            return None;
        }
        self.candidate = self.direction();
        None
    }

    fn direction(&self) -> Option<Swipe> {
        let contacts = self.pending.iter().zip(&self.origin);
        let n = self.pending.len();
        let (mut x, mut y) = (0., 0.);
        for (a, b) in contacts.clone() {
            x += a.x - b.x;
            y += a.y - b.y;
        }
        let horizontal = x.abs() > y.abs();
        let (major, minor) = if horizontal { (x, y) } else { (y, x) };
        if major.abs() < 0.12 * n as f64 || major.abs() < minor.abs() * 1.25 {
            return None;
        }
        // Reject a pinch, a rotating hand, or a single wandering finger.
        for (a, b) in contacts {
            let delta = if horizontal { a.x - b.x } else { a.y - b.y };
            if delta * major.signum() < 0.04 {
                return None;
            }
        }
        Some(match (horizontal, major < 0., n) {
            (false, true, _) => Swipe::Overview,
            (false, false, _) => Swipe::Desktop,
            (true, true, 3) => Swipe::NextApp,
            (true, false, 3) => Swipe::PreviousApp,
            (true, true, _) => Swipe::SpaceRight,
            (true, false, _) => Swipe::SpaceLeft,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn frame(pad: &mut Touchpad, n: usize, dx: f64, dy: f64) -> Option<Swipe> {
        pad.report(
            n.max(1),
            (0..n.max(1)).map(|i| {
                (i < n).then_some(Contact {
                    id: i as u32,
                    x: 0.3 + i as f64 * 0.1 + dx,
                    y: 0.5 + dy,
                })
            }),
        )
    }

    #[test]
    fn three_and_four_finger_swipes_commit_once_even_with_staggered_release() {
        let mut pad = Touchpad::default();
        for (n, x, y, action) in [
            (3, 0., -0.25, Swipe::Overview),
            (4, 0., 0.25, Swipe::Desktop),
            (3, -0.25, 0., Swipe::NextApp),
            (3, 0.25, 0., Swipe::PreviousApp),
            (4, -0.25, 0., Swipe::SpaceRight),
            (4, 0.25, 0., Swipe::SpaceLeft),
        ] {
            assert_eq!(frame(&mut pad, 3, 0., 0.), None);
            assert_eq!(frame(&mut pad, n, 0., 0.), None);
            assert_eq!(frame(&mut pad, n, x, y), None);
            assert_eq!(frame(&mut pad, n - 1, x, y), Some(action));
            assert_eq!(frame(&mut pad, n - 1, -x, -y), None);
            assert_eq!(frame(&mut pad, 0, 0., 0.), None);
        }
    }

    #[test]
    fn ignores_two_finger_scroll_taps_reversals_and_ambiguous_motion() {
        for (n, x, y) in [
            (2, 0.3, 0.),
            (3, 0., 0.),
            (4, 0.01, 0.),
            (4, 0.3, 0.3),
            (5, 0., 0.3),
        ] {
            let mut pad = Touchpad::default();
            frame(&mut pad, n, 0., 0.);
            frame(&mut pad, n, 0.3, 0.);
            frame(&mut pad, n, x, y);
            assert_eq!(frame(&mut pad, 0, 0., 0.), None);
        }
    }

    #[test]
    fn empty_release_and_incomplete_frames_do_not_replay_previous_swipes() {
        let mut pad = Touchpad::default();
        frame(&mut pad, 4, 0., 0.);
        frame(&mut pad, 4, -0.3, 0.);
        assert_eq!(pad.report(0, [None].into_iter()), Some(Swipe::SpaceRight));
        assert_eq!(pad.report(0, [None].into_iter()), None);
        let finger = Contact {
            id: 1,
            x: 0.4,
            y: 0.2,
        };
        assert_eq!(pad.report(4, [Some(finger)].into_iter()), None);
        assert_eq!(frame(&mut pad, 0, 0., 0.), None);
        assert_eq!(pad.report(0, [Some(finger)].into_iter()), None);
    }

    #[test]
    fn hybrid_reports_wait_for_all_contacts_and_track_ids_across_reordering() {
        let mut pad = Touchpad::default();
        for (ids, dy) in [([1, 2, 3], 0.), ([2, 3, 1], -0.3)] {
            for (i, id) in ids.into_iter().enumerate() {
                let point = Contact {
                    id,
                    x: id as f64 * 0.1,
                    y: 0.5 + dy,
                };
                assert_eq!(
                    pad.report(if i == 0 { 3 } else { 0 }, [Some(point)].into_iter()),
                    None
                );
            }
        }
        assert_eq!(
            pad.report(3, [None, None, None].into_iter()),
            Some(Swipe::Overview)
        );
        assert_eq!(pad.report(0, [None].into_iter()), None);
    }
}
