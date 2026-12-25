// Gesture packets carry bounded actions, never platform event records or arbitrary key codes.
use enigo::{Direction, Key, Keyboard, Mouse};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Phase {
    Begin,
    Change,
    End,
    Cancel,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(super) enum Gesture {
    Zoom {
        phase: Phase,
        delta: f64,
    },
    Dock {
        phase: Phase,
        motion: u8,
        progress: f64,
        velocity: f64,
    },
    SmartZoom,
    Back,
    Forward,
    Cancel,
    #[serde(other)]
    Unknown,
}

impl Gesture {
    pub(super) fn bounded(self) -> Option<Self> {
        Some(match self {
            Self::Zoom { phase, delta } if delta.is_finite() => Self::Zoom {
                phase,
                delta: delta.clamp(-1., 1.),
            },
            Self::Dock {
                phase,
                motion: motion @ 1..=4,
                progress,
                velocity,
            } if progress.is_finite() && velocity.is_finite() => Self::Dock {
                phase,
                motion: motion.min(3),
                progress: progress.clamp(-1., 1.),
                velocity: velocity.clamp(-100., 100.),
            },
            Self::Zoom { .. } | Self::Dock { .. } | Self::Unknown => return None,
            other => other,
        })
    }

    // Zoom reports increments, whereas Dock reports absolute progress.
    #[cfg(any(target_os = "macos", test))]
    pub(super) fn merge(&mut self, next: Self) -> bool {
        match (*self, next) {
            (
                Self::Zoom {
                    phase: Phase::Change,
                    delta: a,
                },
                Self::Zoom {
                    phase: Phase::Change,
                    delta: b,
                },
            ) => {
                *self = Self::Zoom {
                    phase: Phase::Change,
                    delta: (a + b).clamp(-1., 1.),
                };
            }
            (
                Self::Dock {
                    phase: Phase::Change,
                    motion: a,
                    ..
                },
                Self::Dock {
                    phase: Phase::Change,
                    motion: b,
                    ..
                },
            ) if a == b => *self = next,
            _ => return false,
        }
        true
    }

    fn phase(self) -> Option<Phase> {
        match self {
            Self::Zoom { phase, .. } | Self::Dock { phase, .. } => Some(phase),
            _ => None,
        }
    }

    fn boundary(self, phase: Phase) -> Self {
        match self {
            Self::Zoom { .. } => Self::Zoom { phase, delta: 0. },
            Self::Dock { motion, .. } => Self::Dock {
                phase,
                motion,
                progress: 0.,
                velocity: 0.,
            },
            _ => self,
        }
    }
}

#[derive(Default)]
pub(super) struct Playback {
    active: Option<(Gesture, Instant)>,
    #[cfg(not(target_os = "macos"))]
    zoom: f64,
}

impl Playback {
    pub fn deadline(&self) -> Option<Instant> {
        self.active.map(|(gesture, at)| {
            // A user can pause mid-swipe while choosing a desktop.
            at + if matches!(gesture, Gesture::Dock { .. }) {
                Duration::from_secs(3)
            } else {
                Duration::from_millis(900)
            }
        })
    }

    pub fn cancel(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some((gesture, _)) = self.active {
            super::quartz::post(gesture.boundary(Phase::Cancel));
        }
        #[cfg(not(target_os = "macos"))]
        {
            self.zoom = 0.;
        }
        self.active = None;
    }

    pub fn apply(
        &mut self,
        device: &mut (impl Mouse + Keyboard),
        gesture: Gesture,
        keyboard: bool,
    ) {
        let Some(gesture) = gesture.bounded() else {
            return;
        };
        if gesture == Gesture::Cancel {
            self.cancel();
            return;
        }
        if let Some(phase) = gesture.phase() {
            let begin = gesture.boundary(Phase::Begin);
            if phase == Phase::Begin || self.active.is_none_or(|(g, _)| g != begin) {
                if matches!(phase, Phase::End | Phase::Cancel) {
                    return;
                }
                self.cancel();
                #[cfg(target_os = "macos")]
                if phase == Phase::Change {
                    super::quartz::post(begin);
                }
            }
            self.active =
                matches!(phase, Phase::Begin | Phase::Change).then(|| (begin, Instant::now()));
            #[cfg(target_os = "macos")]
            {
                super::quartz::post(gesture);
                return;
            }
        }
        // Optional shortcuts require both keyboard sharing and a keyboard grant.
        // A missing shortcut/unsupported gesture must not terminate pointer control.
        match gesture {
            Gesture::SmartZoom if keyboard => {
                chord(
                    device,
                    &[if cfg!(target_os = "macos") {
                        Key::Meta
                    } else {
                        Key::Control
                    }],
                    Key::Unicode('0'),
                );
            }
            Gesture::Back | Gesture::Forward => {
                let back = gesture == Gesture::Back;
                #[cfg(target_os = "macos")]
                if keyboard {
                    chord(
                        device,
                        &[Key::Meta],
                        Key::Unicode(if back { '[' } else { ']' }),
                    );
                }
                #[cfg(not(target_os = "macos"))]
                let _ = device.button(
                    if back {
                        enigo::Button::Back
                    } else {
                        enigo::Button::Forward
                    },
                    Direction::Click,
                );
            }
            #[cfg(not(target_os = "macos"))]
            Gesture::Zoom { phase, delta } if keyboard && phase != Phase::Cancel => {
                self.zoom += delta;
                let steps = (self.zoom / 0.15).trunc() as i32;
                self.zoom -= f64::from(steps) * 0.15;
                if steps != 0 && device.key(Key::Control, Direction::Press).is_ok() {
                    let _ = device.scroll(-steps, enigo::Axis::Vertical);
                    let _ = device.key(Key::Control, Direction::Release);
                }
            }
            #[cfg(not(target_os = "macos"))]
            Gesture::Dock {
                phase: Phase::End,
                motion,
                progress,
                ..
            } if keyboard && progress.abs() > 0.1 => {
                let negative = progress < 0.;
                match (motion, negative) {
                    (1, _) => chord(
                        device,
                        &[Key::Control, Key::Meta],
                        if negative {
                            Key::LeftArrow
                        } else {
                            Key::RightArrow
                        },
                    ),
                    (2, true) => chord(device, &[Key::Meta], Key::Tab),
                    (3, true) => chord(device, &[], Key::Meta),
                    _ => chord(device, &[Key::Meta], Key::Unicode('d')),
                }
            }
            _ => {}
        }
    }
}

fn chord(device: &mut impl Keyboard, modifiers: &[Key], key: Key) {
    let mut held = 0;
    for &modifier in modifiers {
        if device.key(modifier, Direction::Press).is_err() {
            break;
        }
        held += 1;
    }
    if held == modifiers.len() {
        let _ = device.key(key, Direction::Click);
    }
    for &modifier in modifiers[..held].iter().rev() {
        let _ = device.key(modifier, Direction::Release);
    }
}
