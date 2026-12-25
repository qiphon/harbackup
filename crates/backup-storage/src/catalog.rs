use rusqlite::{Connection, Result, params};
use std::path::Path;

pub struct Catalog(Connection);

impl Catalog {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let mut db = Connection::open(path)?;
        db.pragma_update(None, "foreign_keys", true)?;
        let tx = db.transaction()?;
        tx.execute_batch(include_str!("schema.sql"))?;
        tx.commit()?;
        Ok(Self(db))
    }

    /// Store a secure-store reference, never the credential itself.
    pub fn account(&self, provider: &str, subject: &str, credential_ref: &str) -> Result<i64> {
        self.0.query_row(
            "INSERT INTO storage_accounts(provider,subject,credential_ref)
            VALUES (?1,?2,?3) ON CONFLICT(provider,subject)
            DO UPDATE SET credential_ref=excluded.credential_ref RETURNING id",
            [provider, subject, credential_ref],
            |row| row.get(0),
        )
    }

    pub fn target(&self, account: i64, directory: &str) -> Result<i64> {
        self.0.query_row("INSERT INTO backup_targets(account_id,directory) VALUES (?1,?2)
            ON CONFLICT(account_id,directory) DO UPDATE SET directory=excluded.directory RETURNING id",
            params![account,directory], |row| row.get(0))
    }

    /// A failed target insertion rolls back the whole scan item.
    pub fn enqueue(&mut self, asset: &str, version: &str, targets: &[i64]) -> Result<usize> {
        let tx = self.0.transaction()?;
        let mut added = 0;
        for target in targets {
            added += tx.execute(
                "INSERT INTO upload_tasks(asset_id,asset_version,target_id)
                VALUES (?1,?2,?3) ON CONFLICT(asset_id,asset_version,target_id) DO NOTHING",
                params![asset, version, target],
            )?;
        }
        tx.commit()?;
        Ok(added)
    }

    pub fn complete(&self, task: i64) -> Result<bool> {
        Ok(self.0.execute(
            "UPDATE upload_tasks SET state='completed' WHERE id=? AND state='pending'",
            [task],
        )? == 1)
    }

    pub fn next_pending(&self, target: i64) -> Result<Option<Pending>> {
        use rusqlite::OptionalExtension;
        self.0
            .query_row(
                "SELECT u.id,u.asset_id,u.asset_version,a.provider,a.credential_ref,t.directory
            FROM upload_tasks u JOIN backup_targets t ON t.id=u.target_id
            JOIN storage_accounts a ON a.id=t.account_id
            WHERE u.target_id=? AND u.state='pending' ORDER BY u.id LIMIT 1",
                [target],
                |r| {
                    Ok(Pending {
                        id: r.get(0)?,
                        asset: r.get(1)?,
                        version: r.get(2)?,
                        provider: r.get(3)?,
                        credential_ref: r.get(4)?,
                        directory: r.get(5)?,
                    })
                },
            )
            .optional()
    }
}

pub struct Pending {
    pub id: i64,
    pub asset: String,
    pub version: String,
    pub provider: String,
    pub credential_ref: String,
    pub directory: String,
}

#[test]
fn isolates_accounts_and_preserves_completion() -> Result<()> {
    let mut db = Catalog::open(":memory:")?;
    let first = db.account("baidu", "1", "key1")?;
    let second = db.account("baidu", "2", "key2")?;
    let a = db.target(first, "/photos")?;
    let b = db.target(second, "/photos")?;
    assert!(db.enqueue("photo", "1", &[a, -1]).is_err());
    assert!(db.next_pending(a)?.is_none());
    assert_eq!(db.enqueue("photo", "1", &[a, b, a])?, 2);
    assert!(db.complete(db.next_pending(a)?.unwrap().id)?);
    assert_eq!(db.enqueue("photo", "1", &[a, b])?, 0);
    assert!(db.next_pending(a)?.is_none());
    assert_eq!(db.account("baidu", "2", "renewed")?, second);
    assert_eq!(db.next_pending(b)?.unwrap().credential_ref, "renewed");
    assert_eq!(db.enqueue("photo", "2", &[a, b])?, 2);
    Ok(())
}

#[test]
fn reopening_keeps_queue_and_isolates_directories() -> Result<()> {
    let path = std::env::temp_dir().join(format!(
        "autobackup-{}-{}.sqlite",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let (a, b) = {
        let mut db = Catalog::open(&path)?;
        let account = db.account("baidu", "user", "secure-key")?;
        let a = db.target(account, "/one")?;
        let b = db.target(account, "/two")?;
        db.enqueue("photo", "v1", &[a, b])?;
        db.complete(db.next_pending(a)?.unwrap().id)?;
        (a, b)
    };
    let db = Catalog::open(&path)?;
    assert!(db.next_pending(a)?.is_none());
    let pending = db.next_pending(b)?.unwrap();
    assert_eq!(pending.directory, "/two");
    assert_eq!(pending.asset, "photo");
    drop(db);
    std::fs::remove_file(path).unwrap();
    Ok(())
}

impl Catalog {
    /// Called by the single Android WorkManager consumer before staging a file.
    pub fn plan(
        &mut self,
        target: &crate::cloud::Target,
        asset: &str,
        version: &str,
    ) -> Result<Option<i64>> {
        use rusqlite::OptionalExtension;
        let prior = self.0.query_row(
            "SELECT u.id, u.state FROM upload_tasks u JOIN backup_targets t ON t.id=u.target_id
             JOIN storage_accounts a ON a.id=t.account_id
             WHERE a.provider=? AND a.subject=? AND t.directory=? AND u.asset_id=? AND u.asset_version=?",
            params![target.provider,target.id,target.directory,asset,version],
            |row| Ok((row.get::<_,i64>(0)?,row.get::<_,String>(1)?))).optional()?;
        if let Some((id, state)) = prior {
            return Ok((state == "pending").then_some(id));
        }
        let account = self.account(&target.provider, &target.id, &target.id)?;
        let dest = self.target(account, &target.directory)?;
        self.enqueue(asset, version, &[dest])?;
        self.0.query_row("SELECT id FROM upload_tasks WHERE target_id=? AND asset_id=? AND asset_version=? AND state='pending'",
            params![dest,asset,version],|row|row.get(0)).optional()
    }
}
