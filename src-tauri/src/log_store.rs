use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
    sync::Mutex,
};

static LOCK: Mutex<()> = Mutex::new(());
pub const LIMIT: u64 = 5 * 1024 * 1024;
const PAGE: u64 = 64 * 1024;

// Serialize with page reads and rotation. Never walk the directory or remove
// anything other than these two generations.
pub fn clear(dir: &Path) -> io::Result<()> {
    let _guard = LOCK.lock().map_err(|_| io::Error::other("log lock"))?;
    for name in ["system.old.log", "system.log"] {
        match fs::remove_file(dir.join(name)) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

pub fn append(dir: &Path, line: &str) -> io::Result<()> {
    let _guard = LOCK.lock().map_err(|_| io::Error::other("log lock"))?;
    let size = line.len() as u64 + 1;
    if size > LIMIT / 2 {
        return Err(io::Error::other("oversize record"));
    }
    fs::create_dir_all(dir)?;
    let current = dir.join("system.log");
    let previous = dir.join("system.old.log");
    if current.try_exists()? && current.metadata()?.len() + size > LIMIT / 2 {
        if previous.try_exists()? {
            fs::remove_file(&previous)?;
        }
        fs::rename(&current, &previous)?;
    }
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(current)?
        .write_all(format!("{line}\n").as_bytes())
}

// Read backwards across both generations. Return a byte cursor on a line boundary.
pub fn page(dir: &Path, offset: u64) -> io::Result<(String, Option<u64>)> {
    let _guard = LOCK.lock().map_err(|_| io::Error::other("log lock"))?;
    let mut skip = offset;
    let mut data = Vec::new();
    let mut more = false;
    for name in ["system.log", "system.old.log"] {
        let path = dir.join(name);
        if !path.try_exists()? {
            continue;
        }
        let mut file = File::open(path)?;
        let len = file.metadata()?.len();
        if skip >= len {
            skip -= len;
            continue;
        }
        let end = len - skip;
        skip = 0;
        let start = end.saturating_sub(PAGE - data.len() as u64);
        file.seek(SeekFrom::Start(start))?;
        let mut chunk = Vec::new();
        file.take(end - start).read_to_end(&mut chunk)?;
        chunk.append(&mut data);
        data = chunk;
        if start > 0 {
            more = true;
            break;
        }
    }
    if more && let Some(i) = data.iter().position(|b| *b == b'\n') {
        data.drain(..=i);
    }
    let next = (more && !data.is_empty()).then(|| offset + data.len() as u64);
    Ok((String::from_utf8_lossy(&data).into_owned(), next))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clear_removes_both_generations_and_allows_new_writes() {
        let dir = std::env::temp_dir().join(format!("ab-clear-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        clear(&dir).unwrap();
        append(&dir, "current").unwrap();
        fs::write(dir.join("system.old.log"), "previous\n").unwrap();
        fs::write(dir.join("keep"), "untouched").unwrap();
        clear(&dir).unwrap();
        clear(&dir).unwrap();
        assert_eq!(page(&dir, 0).unwrap(), (String::new(), None));
        assert_eq!(fs::read_to_string(dir.join("keep")).unwrap(), "untouched");
        append(&dir, "new").unwrap();
        assert_eq!(page(&dir, 0).unwrap(), ("new\n".into(), None));
        fs::create_dir(dir.join("system.old.log")).unwrap();
        assert!(clear(&dir).is_err());
        assert_eq!(fs::read_to_string(dir.join("system.log")).unwrap(), "new\n");
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn rotation_and_pages() {
        let dir = std::env::temp_dir().join(format!("autobackup-log-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(page(&dir, 0).unwrap(), (String::new(), None));
        let mut expected = String::new();
        for i in 0..3 {
            let line = format!("{i} {}", "日志".repeat(500));
            for _ in 0..880 {
                append(&dir, &line).unwrap();
            }
        }
        for name in ["system.old.log", "system.log"] {
            expected.push_str(&fs::read_to_string(dir.join(name)).unwrap());
        }
        assert!(expected.len() as u64 <= LIMIT);
        assert!(!expected.contains("0 "));
        assert!(expected.contains("1 ") && expected.contains("2 "));
        let mut pages = Vec::new();
        let mut offset = Some(0);
        while let Some(cursor) = offset {
            let (text, next) = page(&dir, cursor).unwrap();
            pages.push(text);
            offset = next;
        }
        pages.reverse();
        assert_eq!(pages.concat(), expected);
        assert!(append(&dir, &"x".repeat(LIMIT as usize)).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
