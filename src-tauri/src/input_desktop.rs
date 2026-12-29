// One instance per locally approved session. Never release keys/buttons that
// weren't pressed by this session, including after a stale key-up or reset.
use autobackup_lan::input::InputEvent;
use enigo::{
    Axis, Button, Coordinate, Direction,
    Direction::{Press, Release},
    Enigo, InputResult, Key, Keyboard, Mouse, Settings,
};
use keycode::{KeyMap, KeyMappingCode};

#[derive(Clone, Copy)]
enum PhysicalKey {
    Named(Key),
    Scan(u16),
}

impl PhysicalKey {
    fn send(self, driver: &mut impl Keyboard, direction: Direction) -> InputResult<()> {
        match self {
            Self::Named(key) => driver.key(key, direction),
            Self::Scan(code) => driver.raw(code, direction),
        }
    }
}

fn modifier(code: &str) -> u8 {
    match code {
        "ShiftLeft" | "ShiftRight" => 1,
        "ControlLeft" | "ControlRight" => 2,
        "AltLeft" | "AltRight" => 4,
        "MetaLeft" | "MetaRight" => 8,
        _ => 0,
    }
}

fn physical_key(code: &str, swap: bool) -> Option<PhysicalKey> {
    let code = match (code, swap) {
        ("ControlLeft", true) => "MetaLeft",
        ("ControlRight", true) => "MetaRight",
        ("MetaLeft", true) => "ControlLeft",
        ("MetaRight", true) => "ControlRight",
        _ => code,
    };
    // Use named keys for modifiers and navigation, where e.g. Windows
    // distinguishes extended keys from keys sharing their numeric scan code.
    Some(PhysicalKey::Named(match code {
        "ControlLeft" => Key::LControl,
        "ControlRight" => Key::RControl,
        "ShiftLeft" => Key::LShift,
        "ShiftRight" => Key::RShift,
        "MetaLeft" => Key::Meta,
        "AltLeft" => Key::Alt,
        #[cfg(target_os = "macos")]
        "MetaRight" => Key::RCommand,
        #[cfg(target_os = "windows")]
        "MetaRight" => Key::RWin,
        #[cfg(target_os = "macos")]
        "AltRight" => Key::ROption,
        #[cfg(target_os = "windows")]
        "AltRight" => Key::RMenu,
        "ArrowUp" => Key::UpArrow,
        "ArrowDown" => Key::DownArrow,
        "ArrowLeft" => Key::LeftArrow,
        "ArrowRight" => Key::RightArrow,
        "Home" => Key::Home,
        "End" => Key::End,
        "PageDown" => Key::PageDown,
        "PageUp" => Key::PageUp,
        "Delete" => Key::Delete,
        "AudioVolumeUp" => Key::VolumeUp,
        "AudioVolumeDown" => Key::VolumeDown,
        "AudioVolumeMute" => Key::VolumeMute,
        "MediaPlayPause" => Key::MediaPlayPause,
        "MediaTrackNext" => Key::MediaNextTrack,
        "MediaTrackPrevious" => Key::MediaPrevTrack,
        "Power" | "Sleep" | "WakeUp" => return None,
        _ => {
            // Browser codes denote physical positions. Translating them to
            // characters would break shortcuts and non-US keyboard layouts.
            let mapping = KeyMap::from(code.parse::<KeyMappingCode>().ok()?);
            if KeyMap::from_usb_code(7, mapping.usb).ok()? != mapping {
                return None; // Only accept the HID keyboard/keypad usage page.
            }
            #[cfg(target_os = "macos")]
            let scan = (mapping.mac != 0xffff).then_some(mapping.mac)?;
            #[cfg(target_os = "windows")]
            let scan = (mapping.win != 0).then_some(mapping.win)?;
            #[cfg(target_os = "linux")]
            let scan = (8..=255).contains(&mapping.xkb).then_some(mapping.xkb)?;
            return Some(PhysicalKey::Scan(scan));
        }
    }))
}

pub(crate) struct Desktop<D: Keyboard + Mouse = Enigo> {
    driver: D,
    keys: Vec<(String, PhysicalKey)>,
    buttons: Vec<Button>,
}

impl Desktop {
    pub(crate) fn new() -> Result<Self, String> {
        Enigo::new(&Settings {
            linux_delay: 0,
            ..Default::default()
        })
        .map(Self::with_driver)
        .map_err(|_| "无法控制桌面，请检查辅助功能权限或 X11 显示连接。".into())
    }
}

impl<D: Keyboard + Mouse> Desktop<D> {
    fn with_driver(driver: D) -> Self {
        Self {
            driver,
            keys: vec![],
            buttons: vec![],
        }
    }

    pub(crate) fn apply(&mut self, event: &InputEvent) -> Result<(), String> {
        self.dispatch(event)
            .map_err(|_| "本机无法执行此键鼠操作。".into())
    }

    fn dispatch(&mut self, event: &InputEvent) -> InputResult<()> {
        match *event {
            InputEvent::Move { dx, dy } => self.driver.move_mouse(dx, dy, Coordinate::Rel)?,
            InputEvent::Point { x, y } => {
                let (w, h) = self.driver.main_display()?;
                let pixel = |value: u16, size: i32| {
                    (f64::from(value) * f64::from(size - 1) / 65535.).round() as i32
                };
                self.driver
                    .move_mouse(pixel(x, w), pixel(y, h), Coordinate::Abs)?;
            }
            InputEvent::Button { button, down } => {
                let buttons = [
                    Button::Left,
                    Button::Middle,
                    Button::Right,
                    Button::Back,
                    Button::Forward,
                ];
                let &button = buttons
                    .get(usize::from(button))
                    .ok_or(enigo::InputError::InvalidInput("button"))?;
                let held = self.buttons.iter().position(|b| *b == button);
                if down && held.is_none() {
                    self.driver.button(button, Press)?;
                    self.buttons.push(button);
                } else if let (false, Some(i)) = (down, held) {
                    self.driver.button(button, Release)?;
                    self.buttons.remove(i);
                }
            }
            InputEvent::Scroll { dx, dy } => {
                if dx != 0 {
                    self.driver.scroll(dx, Axis::Horizontal)?;
                }
                if dy != 0 {
                    self.driver.scroll(dy, Axis::Vertical)?;
                }
            }
            InputEvent::Key {
                ref code,
                down,
                mods,
                swap,
            } => self.key(code, down, mods, swap)?,
            InputEvent::Text { ref text } => self.driver.text(text)?,
            InputEvent::Reset => self.release()?,
            InputEvent::Action { ref name } => {
                if !crate::pointer::desktop_swipe(&mut self.driver, name) {
                    return Err(enigo::InputError::InvalidInput("unsupported action"));
                }
            }
        }
        Ok(())
    }

    fn key(&mut self, code: &str, down: bool, mods: Option<u8>, swap: bool) -> InputResult<()> {
        // A key-up may have been intercepted by the controller OS. Compare
        // the source-side modifier mask before translating Control/Command.
        if let (true, Some(mask)) = (down, mods) {
            for i in (0..self.keys.len()).rev() {
                let (source, key) = &self.keys[i];
                if source != code && modifier(source) & !mask != 0 {
                    key.send(&mut self.driver, Release)?;
                    self.keys.remove(i);
                }
            }
        }
        if let Some(i) = self.keys.iter().position(|(source, _)| source == code) {
            self.keys[i]
                .1
                .send(&mut self.driver, if down { Press } else { Release })?;
            if !down {
                self.keys.remove(i);
            }
        } else if down {
            let key = physical_key(code, swap).ok_or(enigo::InputError::InvalidInput("key"))?;
            key.send(&mut self.driver, Press)?;
            self.keys.push((code.into(), key));
        }
        Ok(())
    }

    fn release(&mut self) -> InputResult<()> {
        // Attempt every release, even when one fails. Keep failed entries
        // for another attempt at session teardown.
        let mut error = None;
        let mut retain_failed = |result: InputResult<()>| {
            if let Err(failure) = result {
                error = Some(failure);
                true
            } else {
                false
            }
        };
        self.buttons
            .retain(|button| retain_failed(self.driver.button(*button, Release)));
        self.keys.reverse();
        self.keys
            .retain(|(_, key)| retain_failed(key.send(&mut self.driver, Release)));
        error.map_or(Ok(()), Err)
    }
}

impl<D: Keyboard + Mouse> Drop for Desktop<D> {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

#[cfg(test)]
mod tests;
