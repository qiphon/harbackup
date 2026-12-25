CREATE TABLE IF NOT EXISTS storage_accounts (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL CHECK(length(provider)>0),
    subject TEXT NOT NULL CHECK(length(subject)>0),
    credential_ref TEXT NOT NULL UNIQUE CHECK(length(credential_ref)>0),
    UNIQUE(provider, subject)
);
CREATE TABLE IF NOT EXISTS backup_targets (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES storage_accounts(id),
    directory TEXT NOT NULL CHECK(substr(directory,1,1)='/'),
    UNIQUE(account_id, directory)
);
CREATE TABLE IF NOT EXISTS upload_tasks (
    id INTEGER PRIMARY KEY,
    target_id INTEGER NOT NULL REFERENCES backup_targets(id),
    asset_id TEXT NOT NULL,
    asset_version TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','completed')),
    UNIQUE(asset_id, asset_version, target_id)
);
