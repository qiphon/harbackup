use std::path::Path;
use url::Url;

// Coordinates in ten-thousandths of the usable area. Never interpolate raw file data into JS.
pub fn position(file: &Path) -> String {
    let [x, y] = std::fs::read(file)
        .ok()
        .and_then(|data| serde_json::from_slice::<[u16; 2]>(&data).ok())
        .filter(|p| p.iter().all(|&v| v <= 10000))
        .unwrap_or([10000, 7200]);
    format!("[{x},{y}]")
}

// The external page gets no Tauri filesystem capability. Only accept two bounded
// numbers for this window, and always write to the app's own fixed config file.
pub fn save(file: &Path, token: &str, url: &Url) -> std::io::Result<()> {
    let Some(rest) = url
        .as_str()
        .strip_prefix("https://position.autobackup.invalid/")
        .and_then(|path| path.strip_prefix(token))
        .and_then(|path| path.strip_prefix('/'))
    else {
        return Ok(());
    };
    let Some((x, y)) = rest.split_once('/') else {
        return Ok(());
    };
    let (Ok(x @ 0..=10000), Ok(y @ 0..=10000)) = (x.parse::<u16>(), y.parse::<u16>()) else {
        return Ok(());
    };
    let Some(dir) = file.parent() else {
        return Ok(());
    };
    std::fs::create_dir_all(dir)?;
    let temp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(temp.as_file(), &[x, y])?;
    temp.persist(file)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_only_valid_drag_positions_outside_the_web_profile() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("config/browser-dot.json");
        assert_eq!(position(&file), "[10000,7200]");
        let drag = |path: &str| {
            let url = Url::parse(&format!("https://position.autobackup.invalid/{path}")).unwrap();
            save(&file, "this", &url).unwrap();
        };
        drag("this/0/10000");
        for bad in [
            "other/1/2",
            "this/10001/0",
            "this/1/-2",
            "this/1/2/3",
            "this/1/2?x",
        ] {
            drag(bad);
            assert_eq!(position(&file), "[0,10000]");
        }
        drag("this/2000/3601");
        assert_eq!(position(&file), "[2000,3601]");
        std::fs::write(&file, "[0,0];bad()").unwrap();
        assert_eq!(position(&file), "[10000,7200]");
    }

    #[test]
    fn accepts_only_supported_button_colors_and_diameters() {
        for size in [44, 58, 88] {
            assert!(crate::browser::valid_dot("#aAbB10", size));
        }
        for (color, size) in [
            ("red", 58),
            ("#aaaaa'", 60),
            ("#123456", 43),
            ("#123456", 89),
        ] {
            assert!(!crate::browser::valid_dot(color, size));
        }
    }
}
