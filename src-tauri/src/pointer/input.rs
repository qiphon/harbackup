use enigo::{Direction, Key, Keyboard};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
pub(super) struct Stroke {
    pub(super) key: String,
    #[serde(default)]
    pub(super) physical: bool,
    pub(super) primary: bool,
    pub(super) shift: bool,
    pub(super) alt: bool,
    pub(super) ctrl: bool,
}

fn named(s: &str) -> Option<Key> {
    Some(match s {
        "Enter" => Key::Return,
        "Backspace" => Key::Backspace,
        "Delete" => Key::Delete,
        "Tab" => Key::Tab,
        "ArrowUp" => Key::UpArrow,
        "ArrowDown" => Key::DownArrow,
        "ArrowLeft" => Key::LeftArrow,
        "ArrowRight" => Key::RightArrow,
        "Home" => Key::Home,
        "End" => Key::End,
        "PageUp" => Key::PageUp,
        "PageDown" => Key::PageDown,
        "F1" => Key::F1,
        "F2" => Key::F2,
        "F3" => Key::F3,
        "F4" => Key::F4,
        "F5" => Key::F5,
        "F6" => Key::F6,
        "F7" => Key::F7,
        "F8" => Key::F8,
        "F9" => Key::F9,
        "F10" => Key::F10,
        "F11" => Key::F11,
        "F12" => Key::F12,
        _ => return None,
    })
}

// One complete chord per packet, so a lost key-up cannot leave a modifier held.
pub(super) fn type_key(kb: &mut impl Keyboard, s: &Stroke) -> Result<(), ()> {
    let key = if let Some(key) = named(&s.key) {
        key
    } else {
        let mut chars = s.key.chars();
        let ch = chars.next().filter(|c| !c.is_control()).ok_or(())?;
        if chars.next().is_some() {
            return Err(());
        }
        // Text injection (VK_PACKET on Windows) is ignored by many shortcut
        // handlers. Keep IME commits as text, but send real key clicks for typing.
        let physical = s.physical
            && (ch.is_ascii_lowercase() && !s.shift
                || ch.is_ascii_uppercase() && s.shift
                || ch.is_ascii_digit() && !s.shift
                || ch == ' ');
        if !physical && !s.primary && !s.alt && !s.ctrl {
            return kb.text(&s.key).map_err(|_| ());
        }
        if ch == ' ' {
            Key::Space
        } else {
            Key::Unicode(ch.to_ascii_lowercase())
        }
    };
    let mac = cfg!(target_os = "macos");
    let mut held = Vec::new();
    let mut result = (|| {
        for (enabled, modifier) in [
            (s.primary && mac, Key::Meta),
            (s.ctrl || (s.primary && !mac), Key::Control),
            (s.alt, Key::Alt),
            (s.shift, Key::Shift),
        ] {
            if enabled {
                kb.key(modifier, Direction::Press).map_err(|_| ())?;
                held.push(modifier);
            }
        }
        kb.key(key, Direction::Click).map_err(|_| ())
    })();
    for modifier in held.into_iter().rev() {
        if kb.key(modifier, Direction::Release).is_err() {
            result = Err(());
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_navigation_but_reserves_escape() {
        assert_eq!(named("ArrowUp"), Some(Key::UpArrow));
        assert_eq!(named("Enter"), Some(Key::Return));
        assert_eq!(named("Escape"), None);
        assert_eq!(named("Control"), None);
    }

    #[derive(Default)]
    struct Device(Vec<(Key, Direction)>, String, bool);
    impl Keyboard for Device {
        fn fast_text(&mut self, text: &str) -> enigo::InputResult<Option<()>> {
            self.1.push_str(text);
            Ok(Some(()))
        }
        fn raw(&mut self, _: u16, _: Direction) -> enigo::InputResult<()> {
            unreachable!()
        }
        fn key(&mut self, key: Key, action: Direction) -> enigo::InputResult<()> {
            self.0.push((key, action));
            if self.2 && action == Direction::Click {
                return Err(enigo::InputError::Simulate("failed"));
            }
            Ok(())
        }
    }
    #[test]
    fn separates_physical_keys_from_ime_and_legacy_text() {
        let mut kb = Device::default();
        let mut s: Stroke = serde_json::from_str(
            r#"{"key":"a","primary":false,"shift":false,"ctrl":false,"alt":false}"#,
        )
        .unwrap();
        for key in ["a", "中", "🙂"] {
            s.key = key.into();
            type_key(&mut kb, &s).unwrap();
        }
        assert_eq!(kb.1, "a中🙂");
        assert!(kb.0.is_empty());
        s.physical = true;
        for key in ["a", " ", "F5", "ArrowRight"] {
            s.key = key.into();
            type_key(&mut kb, &s).unwrap();
        }
        assert_eq!(
            kb.0,
            [
                (Key::Unicode('a'), Direction::Click),
                (Key::Space, Direction::Click),
                (Key::F5, Direction::Click),
                (Key::RightArrow, Direction::Click),
            ]
        );
    }
    #[test]
    fn failed_shortcut_releases_all_modifiers() {
        let mut kb = Device::default();
        kb.2 = true;
        let s = Stroke {
            key: "c".into(),
            physical: true,
            primary: true,
            shift: true,
            ctrl: false,
            alt: false,
        };
        assert!(type_key(&mut kb, &s).is_err());
        let main = if cfg!(target_os = "macos") {
            Key::Meta
        } else {
            Key::Control
        };
        assert_eq!(
            kb.0,
            [
                (main, Direction::Press),
                (Key::Shift, Direction::Press),
                (Key::Unicode('c'), Direction::Click),
                (Key::Shift, Direction::Release),
                (main, Direction::Release)
            ]
        );
    }
}
