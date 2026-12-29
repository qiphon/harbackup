// A visible, local WebView surface handles pointer entry and keyboard focus.
// On Mac, system swipes also need a gesture tap while this surface has focus.
use tauri::{
    Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tokio::sync::Mutex;

const LABEL: &str = "input-edge";
const UNAVAILABLE: &str = "当前桌面不支持屏幕边缘定位，请使用触控板。";
const CLOSED: &str = "屏幕边缘控制已关闭。";

enum Operation {
    Open,
    Cross,
    Close,
}

fn authorize(label: &str, op: Operation) -> Result<(), String> {
    match (label, op) {
        ("main", Operation::Open | Operation::Close)
        | (LABEL, Operation::Cross | Operation::Close) => Ok(()),
        _ => Err("此窗口不能操作屏幕边缘。".into()),
    }
}

type Point = (i32, i32);
type Size = (u32, u32);

struct Layout {
    origin: Point,
    size: Size,
    horizontal: bool,
    far: bool,
    thickness: i32,
    inset: i32,
}

impl Layout {
    fn new(side: &str, origin: Point, size: Size, scale: f64) -> Result<Self, String> {
        let (horizontal, far) = match side {
            "left" => (true, false),
            "right" => (true, true),
            "top" => (false, false),
            "bottom" => (false, true),
            _ => return Err("请选择有效的屏幕边缘。".into()),
        };
        let thickness = (10. * scale).round().max(10.) as i32;
        let inset = (4. * scale).round().max(4.) as i32;
        if !(0.5..=10.).contains(&scale)
            || size.0.min(size.1) <= (2 * (thickness + inset)) as u32
            || size.0.max(size.1) > i32::MAX as u32
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(Self {
            origin,
            size,
            horizontal,
            far,
            thickness,
            inset,
        })
    }

    fn matches(&self, monitor: &Monitor) -> bool {
        self.origin == (monitor.position().x, monitor.position().y)
            && self.size == (monitor.size().width, monitor.size().height)
    }

    fn strip(&self) -> (Point, Size) {
        let (x, y) = self.origin;
        let (w, h) = self.size;
        let t = self.thickness;
        match (self.horizontal, self.far) {
            (true, false) => ((x, y), (t as u32, h)),
            (true, true) => ((x + (w as i32 - t), y), (t as u32, h)),
            (false, false) => ((x, y), (w, t as u32)),
            (false, true) => ((x, y + (h as i32 - t)), (w, t as u32)),
        }
    }

    // Both warps occur while the window fills the monitor. Move a few CSS
    // pixels inside the opposing edge to avoid an immediate bounce.
    fn cursor(&self, enter: bool, offset: f64) -> Result<Point, String> {
        if !(0.0..=1.0).contains(&offset) {
            return Err("穿屏位置无效。".into());
        }
        let (x, y) = (self.size.0 as i32 - 1, self.size.1 as i32 - 1);
        let (normal, along) = if self.horizontal { (x, y) } else { (y, x) };
        let gap = if enter {
            self.inset
        } else {
            self.inset + self.thickness
        };
        let n = if self.far == enter { gap } else { normal - gap };
        let along = (offset * f64::from(along)).round() as i32;
        Ok(if self.horizontal {
            (n, along)
        } else {
            (along, n)
        })
    }
}

// A single edge window per application. Serialize open/cross/close so a late
// mouse event cannot re-expand an already destroyed strip.
struct Edge {
    layout: Layout,
    active: bool,
}
static EDGE: Mutex<Option<Edge>> = Mutex::const_new(None);

async fn place(window: &WebviewWindow, rect: (Point, Size)) -> Result<(), String> {
    let ((x, y), (width, height)) = rect;
    // GTK and window managers apply these requests asynchronously. Never
    // position the cursor relative to the old window.
    for attempt in 0..30 {
        // Some window managers clamp the requested position to the old
        // window bounds. Retry after the size hints have taken effect.
        if matches!(attempt, 0 | 2 | 10) {
            window
                .set_size(PhysicalSize::new(width, height))
                .map_err(|_| UNAVAILABLE)?;
            window
                .set_position(PhysicalPosition::new(x, y))
                .map_err(|_| UNAVAILABLE)?;
        }
        let pos = window.inner_position().map_err(|_| CLOSED)?;
        let size = window.inner_size().map_err(|_| CLOSED)?;
        if pos.x.abs_diff(x) <= 1
            && pos.y.abs_diff(y) <= 1
            && size.width.abs_diff(width) <= 1
            && size.height.abs_diff(height) <= 1
        {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    Err(UNAVAILABLE.into())
}

#[tauri::command]
pub async fn edge_open(window: WebviewWindow, side: String) -> Result<(), String> {
    authorize(window.label(), Operation::Open)?;
    let mut slot = EDGE.lock().await;
    if window.get_webview_window(LABEL).is_some() {
        return Err("请先关闭已有的穿屏窗口。".into());
    }
    let monitor = window.current_monitor().ok().flatten().ok_or(UNAVAILABLE)?;
    let scale = monitor.scale_factor();
    let layout = Layout::new(
        &side,
        (monitor.position().x, monitor.position().y),
        (monitor.size().width, monitor.size().height),
        scale,
    )?;
    let ((x, y), (w, h)) = layout.strip();
    let app = window.app_handle().clone();
    let edge =
        WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("index.html#input-edge".into()))
            .title("AutoBackup · 键鼠穿屏")
            .position(f64::from(x) / scale, f64::from(y) / scale)
            .inner_size(f64::from(w) / scale, f64::from(h) / scale)
            .min_inner_size(1., 1.)
            .decorations(false)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .focusable(false)
            .resizable(cfg!(target_os = "linux"))
            .build()
            .map_err(|_| UNAVAILABLE)?;
    #[cfg(target_os = "macos")]
    let owner = edge.ns_window().ok().map(|ptr| ptr as usize);
    edge.on_window_event(move |event| {
        #[cfg(target_os = "macos")]
        if matches!(event, WindowEvent::Destroyed | WindowEvent::Focused(false))
            && let Some(owner) = owner
        {
            let _ = app.run_on_main_thread(move || crate::pointer::stop_edge(owner));
        }
        if matches!(event, WindowEvent::Destroyed) {
            let _ = app.emit_to("main", "edge-input", "closed");
        }
    });
    let placement = place(&edge, layout.strip()).await;
    // Some X11 window managers enforce a minimum visible width equal to
    // the title bar height even for undecorated, non-focusable windows.
    #[cfg(target_os = "linux")]
    let (layout, placement) = if placement.is_err() {
        let mut wider = layout;
        wider.thickness = (32. * scale).round() as i32;
        let result = place(&edge, wider.strip()).await;
        (wider, result)
    } else {
        (layout, placement)
    };
    if let Err(error) = placement {
        let _ = edge.destroy();
        return Err(error);
    }
    *slot = Some(Edge {
        layout,
        active: false,
    });
    Ok(())
}

async fn cross(
    edge: &WebviewWindow,
    layout: &Layout,
    enter: bool,
    offset: f64,
) -> Result<(), String> {
    let (x, y) = layout.cursor(enter, offset)?;
    let main = edge.get_webview_window("main").ok_or(CLOSED)?;
    if !edge
        .available_monitors()
        .map_err(|_| UNAVAILABLE)?
        .iter()
        .any(|m| layout.matches(m))
    {
        return Err("显示器已更改，请重新开启穿屏。".into());
    }
    if enter {
        place(edge, (layout.origin, layout.size)).await?;
        // GTK needs a resizable window for a thin strip, but the Wry
        // resize handler eats the outermost pointer events on the canvas.
        #[cfg(target_os = "linux")]
        edge.set_resizable(false).map_err(|_| UNAVAILABLE)?;
        edge.set_focusable(true).map_err(|_| UNAVAILABLE)?;
        edge.set_focus().map_err(|_| UNAVAILABLE)?;
        edge.as_ref().set_focus().map_err(|_| UNAVAILABLE)?;
    }
    edge.set_cursor_position(PhysicalPosition::new(x, y))
        .map_err(|_| UNAVAILABLE)?;
    if !enter {
        edge.set_focusable(false).map_err(|_| UNAVAILABLE)?;
        #[cfg(target_os = "linux")]
        edge.set_resizable(true).map_err(|_| UNAVAILABLE)?;
        place(edge, layout.strip()).await?;
        main.set_focus().map_err(|_| UNAVAILABLE)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn edge_cross(window: WebviewWindow, enter: bool, offset: f64) -> Result<(), String> {
    authorize(window.label(), Operation::Cross)?;
    let mut slot = EDGE.lock().await;
    let edge = slot.as_mut().ok_or(CLOSED)?;
    if edge.active == enter {
        return Ok(());
    }
    if let Err(error) = cross(&window, &edge.layout, enter, offset).await {
        *slot = None;
        let _ = window.destroy();
        return Err(error);
    }
    #[cfg(target_os = "macos")]
    crate::pointer::edge_gestures(&window, enter).await;
    edge.active = enter;
    Ok(())
}

#[tauri::command]
pub async fn edge_close(window: WebviewWindow) -> Result<(), String> {
    authorize(window.label(), Operation::Close)?;
    let mut slot = EDGE.lock().await;
    if let Some(edge) = window.get_webview_window(LABEL) {
        edge.destroy().map_err(|_| "无法关闭穿屏窗口。")?;
    }
    *slot = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // TwinDesk cursor-portals-kvm: crossing preserves the fractional
    // position along an edge, even on a monitor left of the primary.
    #[test]
    fn all_four_edges_keep_offset_and_return_clear_of_the_strip() {
        for (side, left, top, w, h, arrival, home) in [
            ("right", -10, 120, 10, 801, (4, 200), (986, 200)),
            ("left", -1001, 120, 10, 801, (996, 200), (14, 200)),
            ("top", -1001, 120, 1001, 10, (250, 796), (250, 14)),
            ("bottom", -1001, 911, 1001, 10, (250, 4), (250, 786)),
        ] {
            let layout = Layout::new(side, (-1001, 120), (1001, 801), 1.0).unwrap();
            assert_eq!(layout.strip(), ((left, top), (w, h)));
            assert_eq!(layout.cursor(true, 0.25).unwrap(), arrival);
            assert_eq!(layout.cursor(false, 0.25).unwrap(), home);
        }
    }

    #[test]
    fn retina_strip_and_arrival_guard_scale_with_the_monitor() {
        let layout = Layout::new("right", (0, -2160), (3840, 2160), 2.0).unwrap();
        assert_eq!(layout.strip(), ((3820, -2160), (20, 2160)));
        assert_eq!(layout.cursor(true, 0.).unwrap(), (8, 0));
        assert_eq!(layout.cursor(false, 1.).unwrap(), (3811, 2159));
    }

    #[test]
    fn invalid_layout_or_offset_cannot_warp_the_cursor() {
        assert!(Layout::new("unknown", (0, 0), (800, 600), 1.).is_err());
        assert!(Layout::new("top", (0, 0), (800, 0), 1.).is_err());
        let layout = Layout::new("top", (0, 0), (800, 600), 1.).unwrap();
        for offset in [-0.01, 1.01, f64::NAN, f64::INFINITY] {
            assert!(layout.cursor(true, offset).is_err());
        }
    }

    #[test]
    fn only_the_owner_arms_and_only_the_strip_crosses() {
        assert!(authorize("main", Operation::Open).is_ok());
        assert!(authorize("main", Operation::Cross).is_err());
        assert!(authorize("input-edge", Operation::Open).is_err());
        assert!(authorize("input-edge", Operation::Cross).is_ok());
        for label in ["main", "input-edge"] {
            assert!(authorize(label, Operation::Close).is_ok());
        }
        for operation in [Operation::Open, Operation::Cross, Operation::Close] {
            assert!(authorize("browser", operation).is_err());
        }
    }
}
