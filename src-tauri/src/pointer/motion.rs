// Use global cursor units throughout. On macOS the window origin and size
// are reported at the window's scale, not necessarily the primary scale.
pub(super) fn window_offset(global: f64, origin: i32, scale: f64) -> i32 {
    (global / scale - origin as f64).round() as i32
}

fn movement(current: [f64; 2], anchor: [f64; 2]) -> [f64; 2] {
    [current[0] - anchor[0], current[1] - anchor[1]]
}

pub(super) struct Capture {
    center: [f64; 2],
    half: [f64; 2],
    last: Option<[f64; 2]>,
}

impl Capture {
    pub(super) fn new(origin: [i32; 2], half_size: [i32; 2], scale: f64) -> Self {
        let half = half_size.map(|v| v as f64 * scale);
        Self {
            center: std::array::from_fn(|i| origin[i] as f64 * scale + half[i]),
            half,
            last: None,
        }
    }

    fn inside(&self, point: [f64; 2], fraction: f64) -> bool {
        (0..2).all(|i| (point[i] - self.center[i]).abs() < self.half[i] * fraction)
    }

    // set_cursor_position may only have queued the warp. A readback at the
    // old edge must never become the origin of the next relative movement.
    pub(super) fn land(&mut self, point: [f64; 2]) -> bool {
        if !self.inside(point, 0.5) {
            return false;
        }
        self.last = Some(point);
        true
    }

    // Use successive real samples until the cursor approaches the window
    // border. Moving it after every poll consumes genuine motion on some OSes.
    pub(super) fn sample(&mut self, point: [f64; 2]) -> Option<([f64; 2], bool)> {
        let delta = movement(point, self.last?);
        let recenter = !self.inside(point, 0.75);
        self.last = (!recenter).then_some(point);
        Some((delta, recenter))
    }
}

#[cfg(test)]
mod coordinates {
    use super::*;

    #[test]
    fn mixed_scale_warp_has_no_phantom_motion() {
        for k in [0.5, 1.0, 1.5, 2.0] {
            let center = -1200.0 * k;
            let actual = [center, center - 0.5];
            assert_eq!(movement(actual, actual), [0.0, 0.0]);
            assert_eq!(movement([center + 10.0, center - 0.5], actual), [10.0, 0.0]);
            assert_eq!(window_offset(center, -1600, k), 400);
        }
    }

    #[test]
    fn many_idle_samples_never_accumulate_warp_bias_or_swallow_one_pixel() {
        for bias in [-22.0, -1.0, -0.5, 0.25, 1.0] {
            let landing = [-640.0, 480.0 + bias];
            let total: f64 = (0..1000).map(|_| movement(landing, landing)[1]).sum();
            assert_eq!(total, 0.0);
            for dy in [-1.0, 1.0] {
                assert_eq!(movement([landing[0], landing[1] + dy], landing), [0.0, dy]);
            }
        }
    }

    #[test]
    fn return_can_land_outside_the_capture_window() {
        assert_eq!(window_offset(-128.0, 100, 2.0), -164);
        assert_eq!(window_offset(1903.0, -500, 1.0), 2403);
    }

    #[test]
    fn stale_edge_readback_never_becomes_a_reverse_crossing() {
        for edge in [[1919., 540.], [0., 540.], [960., 0.], [960., 1079.]] {
            let mut capture = Capture::new([560, 240], [400, 300], 1.);
            assert!(!capture.land(edge));
            assert_eq!(capture.sample([960., 540.]), None);
            assert!(capture.land([960., 539.5]));
            for _ in 0..1000 {
                assert_eq!(capture.sample([960., 539.5]), Some(([0., 0.], false)));
            }
            assert_eq!(capture.sample([961., 538.5]), Some(([1., -1.], false)));
        }
    }

    #[test]
    fn continuous_motion_only_rebases_at_the_guard_band() {
        let mut capture = Capture::new([-1600, -200], [400, 300], 1.5);
        assert!(capture.land([-1800., 149.]));
        for x in 1..450 {
            assert_eq!(
                capture.sample([-1800. + f64::from(x), 149.]),
                Some(([1., 0.], false))
            );
        }
        assert_eq!(capture.sample([-1350., 149.]), Some(([1., 0.], true)));
        assert!(!capture.land([-1350., 149.]));
        assert_eq!(capture.sample([-1800., 150.]), None);
        assert!(capture.land([-1799., 150.]));
        assert_eq!(capture.sample([-1799., 150.]), Some(([0., 0.], false)));
        assert_eq!(capture.sample([-1800., 150.]), Some(([-1., 0.], false)));
    }
}
