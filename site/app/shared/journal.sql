-- Sift journal schema v1 (organize journal, user-data copy, network log). Separate database so that
-- wiping or rebuilding the index never loses undo history. See docs/SPEC.md §5.2.

CREATE TABLE batches (
    id          TEXT PRIMARY KEY,           -- ULID (26 chars, Crockford base32)
    op          TEXT NOT NULL,              -- rename|move|trash|dedupe|undo
    state       TEXT NOT NULL,              -- planned|applying|done|partial|failed|undone|abandoned
    plan_hash   TEXT NOT NULL,              -- hex sha256 of canonical plan JSON (§11.6)
    title       TEXT NOT NULL,              -- "Rename 14 files"
    undo_of     TEXT REFERENCES batches(id) ON DELETE SET NULL,
    root_id     INTEGER,                    -- browser: single root; Mac: NULL
    created_at  REAL NOT NULL,
    applied_at  REAL,
    finished_at REAL,
    counts      TEXT NOT NULL DEFAULT '{}'  -- {"total":n,"done":n,"skipped":n,"failed":n}
);
CREATE TABLE ops (
    batch_id    TEXT    NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,           -- execution order
    kind        TEXT    NOT NULL,           -- rename|move|trash|mkdir
    file_id     INTEGER,                    -- index id at plan time (may be stale later)
    src         TEXT    NOT NULL,           -- Mac: absolute path; browser: rel path inside root
    dst         TEXT,                       -- planned destination (NULL for trash)
    result_path TEXT,                       -- exact final location, written WITH state 'intent' before executing
                                            -- (Mac trash: filled after trashItemAtURL returns; §11.6)
    temp_path   TEXT,                       -- case-only rename intermediate
    pre_json    TEXT    NOT NULL,           -- {"size":..,"mtime":..,"inode":..,"volumeUuid":..,"quickHash":..} at plan time
    post_json   TEXT,                       -- same keys for the file at result_path, captured right after the op (undo checks this)
    state       TEXT    NOT NULL DEFAULT 'pending', -- pending|intent|done|skipped|failed|undone
    error       TEXT,
    at          REAL,
    PRIMARY KEY (batch_id, seq)
) WITHOUT ROWID;
CREATE INDEX ops_state ON ops(state) WHERE state = 'intent';

CREATE TABLE userdata (                     -- durable copy of the user's own data (§5.6 format), rewritten
    id      INTEGER PRIMARY KEY CHECK (id = 1), -- 5 s after the last tag/favorite/saved-search/dismiss change
    at      REAL NOT NULL,
    doc     TEXT NOT NULL                    -- JSON userdata document
);

CREATE TABLE net_log (                      -- Mac only: every outbound connection attempt
    id      INTEGER PRIMARY KEY,
    at      REAL NOT NULL,
    host    TEXT NOT NULL,
    purpose TEXT NOT NULL,                  -- 'model:whisper-base' | 'blocked'
    allowed INTEGER NOT NULL,
    bytes   INTEGER
);
