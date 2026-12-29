// Regression scenarios from TwinDesk's windows/test/remote-input.test.js and
// shared/test/linux-remote-input-mods.js, exercised without driving a real desktop.
use super::*;
use enigo::InputResult;
use std::{cell::RefCell, rc::Rc};

#[derive(Debug, PartialEq)]
enum Output {
    Key(Key, Direction),
    Raw(u16, Direction),
    Text(String),
    Button(Button, Direction),
    Move(i32, i32, Coordinate),
    Scroll(i32, Axis),
}

#[derive(Default, Clone)]
struct Recorder(Rc<RefCell<Vec<Output>>>);

impl Recorder {
    fn push(&self, output: Output) -> InputResult<()> {
        self.0.borrow_mut().push(output);
        Ok(())
    }

    fn take(&self) -> Vec<Output> {
        self.0.take()
    }
}

impl Keyboard for Recorder {
    fn fast_text(&mut self, text: &str) -> InputResult<Option<()>> {
        self.push(Output::Text(text.into())).map(Some)
    }

    fn key(&mut self, key: Key, dir: Direction) -> InputResult<()> {
        self.push(Output::Key(key, dir))
    }

    fn raw(&mut self, code: u16, dir: Direction) -> InputResult<()> {
        self.push(Output::Raw(code, dir))
    }
}

impl Mouse for Recorder {
    fn move_mouse(&mut self, x: i32, y: i32, mode: Coordinate) -> InputResult<()> {
        self.push(Output::Move(x, y, mode))
    }

    fn button(&mut self, button: Button, dir: Direction) -> InputResult<()> {
        self.push(Output::Button(button, dir))
    }

    fn scroll(&mut self, steps: i32, axis: Axis) -> InputResult<()> {
        self.push(Output::Scroll(steps, axis))
    }

    fn main_display(&self) -> InputResult<(i32, i32)> {
        Ok((1920, 1080))
    }

    fn location(&self) -> InputResult<(i32, i32)> {
        Ok((0, 0))
    }
}

fn key(code: &str, down: bool, mods: Option<u8>, swap: bool) -> InputEvent {
    InputEvent::Key {
        code: code.into(),
        down,
        mods,
        swap,
    }
}

use enigo::Direction::{Press, Release};

#[test]
fn repeat_and_release_reuse_mapping_even_after_preferences_change() {
    let output = Recorder::default();
    let mut desktop = Desktop::with_driver(output.clone());
    desktop
        .apply(&key("MetaLeft", true, Some(8), true))
        .unwrap();
    desktop
        .apply(&key("MetaLeft", true, Some(8), false))
        .unwrap();
    desktop.apply(&key("MetaLeft", false, None, false)).unwrap();
    desktop.apply(&key("MetaLeft", true, None, false)).unwrap();
    assert_eq!(
        output.take(),
        [
            Output::Key(Key::LControl, Press),
            Output::Key(Key::LControl, Press),
            Output::Key(Key::LControl, Release),
            Output::Key(Key::Meta, Press),
        ]
    );
}

#[test]
fn a_lost_modifier_up_is_repaired_before_the_next_key_with_a_snapshot() {
    let output = Recorder::default();
    let mut desktop = Desktop::with_driver(output.clone());
    desktop
        .apply(&key("ShiftRight", true, Some(1), false))
        .unwrap();
    desktop
        .apply(&key("MetaLeft", true, Some(9), true))
        .unwrap();
    desktop.apply(&key("ArrowUp", true, None, true)).unwrap();
    desktop
        .apply(&key("ArrowDown", true, Some(8), true))
        .unwrap();
    assert_eq!(
        output.take(),
        [
            Output::Key(Key::RShift, Press),
            Output::Key(Key::LControl, Press),
            Output::Key(Key::UpArrow, Press),
            Output::Key(Key::RShift, Release),
            Output::Key(Key::DownArrow, Press),
        ]
    );
}

#[test]
fn release_is_idempotent_and_drop_finishes_an_interrupted_drag() {
    let output = Recorder::default();
    let mut desktop = Desktop::with_driver(output.clone());
    desktop
        .apply(&key("ControlLeft", true, Some(2), true))
        .unwrap();
    desktop
        .apply(&InputEvent::Button {
            button: 0,
            down: true,
        })
        .unwrap();
    desktop.apply(&InputEvent::Reset).unwrap();
    desktop.apply(&InputEvent::Reset).unwrap();
    desktop
        .apply(&key("ControlLeft", false, None, true))
        .unwrap();
    desktop
        .apply(&key("ControlLeft", true, None, false))
        .unwrap();
    desktop
        .apply(&InputEvent::Button {
            button: 2,
            down: true,
        })
        .unwrap();
    drop(desktop);
    assert_eq!(
        output.take(),
        [
            Output::Key(Key::Meta, Press),
            Output::Button(Button::Left, Press),
            Output::Button(Button::Left, Release),
            Output::Key(Key::Meta, Release),
            Output::Key(Key::LControl, Press),
            Output::Button(Button::Right, Press),
            Output::Button(Button::Right, Release),
            Output::Key(Key::LControl, Release),
        ]
    );
}

#[test]
fn pointer_corners_use_valid_pixels_and_relative_motion_is_preserved() {
    let output = Recorder::default();
    let mut desktop = Desktop::with_driver(output.clone());
    desktop.apply(&InputEvent::Point { x: 0, y: 0 }).unwrap();
    desktop
        .apply(&InputEvent::Point { x: 65535, y: 65535 })
        .unwrap();
    desktop.apply(&InputEvent::Move { dx: -4, dy: 18 }).unwrap();
    desktop
        .apply(&InputEvent::Scroll { dx: 3, dy: -2 })
        .unwrap();
    assert_eq!(
        output.take(),
        [
            Output::Move(0, 0, Coordinate::Abs),
            Output::Move(1919, 1079, Coordinate::Abs),
            Output::Move(-4, 18, Coordinate::Rel),
            Output::Scroll(3, Axis::Horizontal),
            Output::Scroll(-2, Axis::Vertical),
        ]
    );
}

#[test]
fn five_mouse_buttons_are_distinct_and_invalid_indices_never_click() {
    let output = Recorder::default();
    let mut desktop = Desktop::with_driver(output.clone());
    for (i, name) in [
        Button::Left,
        Button::Middle,
        Button::Right,
        Button::Back,
        Button::Forward,
    ]
    .iter()
    .enumerate()
    {
        for down in [true, false] {
            desktop
                .apply(&InputEvent::Button {
                    button: i as u8,
                    down,
                })
                .unwrap();
        }
        assert_eq!(
            output.take(),
            [Output::Button(*name, Press), Output::Button(*name, Release)]
        );
    }
    assert!(
        desktop
            .apply(&InputEvent::Button {
                button: 5,
                down: true
            })
            .is_err()
    );
    assert!(output.take().is_empty());
}

#[test]
fn shortcut_keys_are_physical_and_ime_commit_is_one_unicode_operation() {
    let output = Recorder::default();
    let mut desktop = Desktop::with_driver(output.clone());
    for code in ["KeyC", "Digit4", "BracketLeft", "NumpadEnter", "F12"] {
        desktop.apply(&key(code, true, None, false)).unwrap();
        desktop.apply(&key(code, false, None, false)).unwrap();
        let events = output.take();
        match events.as_slice() {
            [Output::Key(a, Press), Output::Key(b, Release)] => assert_eq!(a, b),
            [Output::Raw(a, Press), Output::Raw(b, Release)] => assert_eq!(a, b),
            _ => panic!("unexpected output for {code}"),
        }
    }
    assert!(
        desktop
            .apply(&key("InvalidKey", true, None, false))
            .is_err()
    );
    desktop
        .apply(&InputEvent::Text {
            text: "中文🙂".into(),
        })
        .unwrap();
    assert_eq!(output.take(), [Output::Text("中文🙂".into())]);
}

#[test]
fn edge_swipe_switches_desktops_and_releases_modifiers() {
    let output = Recorder::default();
    let mut desktop = Desktop::with_driver(output.clone());
    let event = InputEvent::Action {
        name: "spaceRight".into(),
    };
    desktop.apply(&event).unwrap();
    let events = output.take();
    assert!(events.contains(&Output::Key(Key::RightArrow, Direction::Click)));
    assert_eq!(events.first(), Some(&Output::Key(Key::Control, Press)));
    assert_eq!(events.last(), Some(&Output::Key(Key::Control, Release)));
    assert!(
        desktop
            .apply(&InputEvent::Action {
                name: "unknown".into()
            })
            .is_err()
    );
    assert!(output.take().is_empty());
}
