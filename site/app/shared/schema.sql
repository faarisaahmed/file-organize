-- Sift index schema v1. Shared verbatim by the Mac engine (system SQLite 3.39.5) and the
-- browser engine (sqlite-wasm 3.55.0). Requires SQLite >= 3.34. See docs/SPEC.md §5.
-- Applied once inside one transaction by db.migrate; then PRAGMA user_version = 1.

-- 1. Roots: folders the user added -----------------------------------------------------------
CREATE TABLE roots (
    id            INTEGER PRIMARY KEY,
    kind          TEXT    NOT NULL,            -- 'path' (Mac) | 'handle' (browser FS Access) | 'snapshot' (browser)
    path          TEXT,                        -- Mac: absolute path of the folder; NULL in the browser
    name          TEXT    NOT NULL,            -- display name (folder basename); browser makes it unique ('Photos', 'Photos 2')
    volume_uuid   TEXT,                        -- Mac: volume UUID (never st_dev); NULL in browser
    volume_name   TEXT,
    removable     INTEGER NOT NULL DEFAULT 0,
    state         TEXT    NOT NULL DEFAULT 'ok', -- ok|scanning|needs_permission|needs_attention|offline|removed
    added_at      REAL    NOT NULL,
    last_scan_at  REAL,
    snapshot_at   REAL,                        -- snapshot roots: when the files were dropped
    file_count    INTEGER NOT NULL DEFAULT 0,  -- maintained by the writer
    settings      TEXT    NOT NULL DEFAULT '{}' -- JSON: {"exclude":[glob..], "namesOnly":[glob..]}
);
CREATE UNIQUE INDEX roots_path ON roots(path) WHERE path IS NOT NULL;

-- 2. Files: one row per indexed file. All structured filters hit this table. -------------------
CREATE TABLE files (
    id            INTEGER PRIMARY KEY,         -- == rowid of every FTS table
    root_id       INTEGER NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
    rel_path      TEXT    NOT NULL,            -- 'Taxes/2023/scan0007.pdf' (NFC, '/' separated)
    path          TEXT    NOT NULL UNIQUE,     -- Mac: absolute path; browser: '/' || roots.name || '/' || rel_path (browser root names are unique)
    folder        TEXT    NOT NULL COLLATE NOCASE, -- parent directory of path (in: filter), no trailing '/'
    name          TEXT    NOT NULL,            -- basename incl. extension
    name_key      TEXT    NOT NULL,            -- casefold(NFC(name)) for conflict checks
    ext           TEXT    NOT NULL DEFAULT '', -- lower-case, no dot; compound exts allowed ('tar.gz')
    kind          TEXT    NOT NULL,            -- 18-kind taxonomy of filetypes.json (document, image, code, ...)
    mime          TEXT,
    lang          TEXT,                        -- programming language id from languages.json, lower-case ('python')
    size          INTEGER NOT NULL DEFAULT 0,
    mtime         REAL    NOT NULL,            -- modification time
    ctime         REAL,                        -- birth time when known (Mac st_birthtime)
    taken_at      REAL,                        -- EXIF DateTimeOriginal / media creation time
    best_date     REAL    NOT NULL,            -- COALESCE(taken_at, ctime<mtime ? ctime : mtime) used by date: filters and sort
    inode         INTEGER,                     -- Mac only
    quick_hash    TEXT,                        -- hex sha256(size||first64K||mid64K||last64K)[:32]  (§7.6)
    content_hash  TEXT,                        -- hex sha256 of whole file (duplicates), computed lazily
    duration      REAL,                        -- seconds, audio/video
    width         INTEGER,
    height        INTEGER,
    pages         INTEGER,                     -- paged documents
    gps           INTEGER NOT NULL DEFAULT 0,  -- 1 if location metadata present (has:gps); coordinates are never stored
    embedded_title TEXT,                       -- title stored inside the file (PDF/Office/ID3/HTML <title>); source of doc_text.title
    camera        TEXT,                        -- EXIF make + model ('Apple iPhone 13'), NULL if none
    audio_tags    INTEGER NOT NULL DEFAULT 0,  -- audio file has artist or album tags
    audio_track   INTEGER,                     -- video: 1 has an audio track, 0 has none, NULL unknown
    subtitles     INTEGER NOT NULL DEFAULT 0,  -- 1 if a text subtitle track (embedded or sidecar .srt/.vtt) was read
    has_text      INTEGER NOT NULL DEFAULT 0,  -- doc_text.content non-empty
    has_ocr       INTEGER NOT NULL DEFAULT 0,  -- doc_text.ocr non-empty
    has_speech    INTEGER NOT NULL DEFAULT 0,  -- doc_text.transcript non-empty
    cats          INTEGER NOT NULL DEFAULT 0,  -- category bitmask (§11.3): 1 screenshot,2 photo,4 scan,8 receipt,16 recording,32 music,64 screen_recording
    smart_title   TEXT,                        -- §11.5
    junk_name     INTEGER NOT NULL DEFAULT 0,  -- name matches the junk-name pattern (IMG_1234, Untitled 3, ...)
    favorite      INTEGER NOT NULL DEFAULT 0,
    last_opened   REAL,                        -- set by markOpened (ranking boost)
    sensitivity   INTEGER NOT NULL DEFAULT 0,  -- 0 normal, 1 names_only (exclusion rule or private-file default)
    status        TEXT    NOT NULL DEFAULT 'ok', -- ok|missing|offline|trashed (never 'error'; see error)
    error         TEXT,                        -- last failed stage's code (E_*), for ⚠ and is:unreadable; NULL when none
    missing_since REAL,
    first_seen    REAL    NOT NULL,
    indexed_at    REAL,                        -- last time the text stage finished
    UNIQUE (root_id, rel_path)
);
CREATE INDEX files_best_date   ON files(best_date);
CREATE INDEX files_kind_date   ON files(kind, best_date);
CREATE INDEX files_mtime       ON files(mtime);
CREATE INDEX files_ext         ON files(ext);
CREATE INDEX files_lang        ON files(lang) WHERE lang IS NOT NULL;
CREATE INDEX files_folder      ON files(folder);
CREATE INDEX files_size        ON files(size);
CREATE INDEX files_content     ON files(content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX files_quick       ON files(size, quick_hash) WHERE quick_hash IS NOT NULL;
CREATE INDEX files_inode       ON files(root_id, inode) WHERE inode IS NOT NULL;
CREATE INDEX files_cats        ON files(cats) WHERE cats <> 0;
CREATE INDEX files_fav         ON files(favorite) WHERE favorite = 1;
CREATE INDEX files_status      ON files(status) WHERE status <> 'ok';
CREATE INDEX files_name_key    ON files(root_id, folder, name_key);

-- 3. Tags (user-made; a tag is a collection) and machine labels --------------------------------
CREATE TABLE tags (
    id     INTEGER PRIMARY KEY,
    name   TEXT NOT NULL UNIQUE COLLATE NOCASE, -- 1..40 chars, trimmed, no leading '#'
    created_at REAL NOT NULL
);
CREATE TABLE file_tags (
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    tag_id  INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
    added_at REAL NOT NULL,
    PRIMARY KEY (file_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX file_tags_tag ON file_tags(tag_id, file_id);

CREATE TABLE file_labels (               -- Vision / MobileCLIP labels and suggested tags
    file_id    INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    label      TEXT    NOT NULL,          -- canonical label id from labels.json ('receipt', 'dog')
    confidence REAL    NOT NULL,          -- 0..1
    source     TEXT    NOT NULL,          -- 'vision' | 'mobileclip' | 'rule'
    dismissed  INTEGER NOT NULL DEFAULT 0,-- user dismissed it as a tag suggestion
    PRIMARY KEY (file_id, label)
) WITHOUT ROWID;
CREATE INDEX file_labels_label ON file_labels(label, confidence);

-- 4. The search document: one row per file, external content of both FTS tables --------------
--    Columns in bm25 weight order (constants.json search.bm25Weights = 10,6,5,2,2,3,1.5,1,0.8,0.6).
CREATE TABLE doc_text (
    file_id     INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
    name        TEXT NOT NULL DEFAULT '', -- basename with separators split: 'IMG_4821.jpg' -> 'IMG_4821.jpg IMG 4821 jpg'
    title       TEXT NOT NULL DEFAULT '', -- DERIVED, written only by repo.set_flags: files.embedded_title || ' ' || files.smart_title
    tags        TEXT NOT NULL DEFAULT '', -- DERIVED, written only by the tag helpers: user tags, space-joined
    labels      TEXT NOT NULL DEFAULT '', -- DERIVED, written only by repo.set_flags: labels.json words of file_labels rows
                                          -- with confidence >= labels.minIndexConfidence, then category words ('screenshot receipt')
    path        TEXT NOT NULL DEFAULT '', -- folder path relative to root, separators -> spaces
    symbols     TEXT NOT NULL DEFAULT '', -- code identifiers, split (getUserName -> getUserName get user name)
    meta        TEXT NOT NULL DEFAULT '', -- camera model, artist/album, author, email from/to/subject, sheet names, archive members
    content     TEXT NOT NULL DEFAULT '', -- document text / source code (capped, §7.8)
    ocr         TEXT NOT NULL DEFAULT '', -- text seen in images / scanned pages / video frames (segments)
    transcript  TEXT NOT NULL DEFAULT ''  -- speech-to-text (segments)
);

CREATE VIRTUAL TABLE fts_docs USING fts5(
    name, title, tags, labels, path, symbols, meta, content, ocr, transcript,
    content='doc_text', content_rowid='file_id',
    tokenize='porter unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE fts_names USING fts5(
    name, title, tags, path,
    content='doc_text', content_rowid='file_id',
    tokenize='trigram'
);

CREATE TRIGGER doc_text_ai AFTER INSERT ON doc_text BEGIN
    INSERT INTO fts_docs(rowid, name, title, tags, labels, path, symbols, meta, content, ocr, transcript)
    VALUES (new.file_id, new.name, new.title, new.tags, new.labels, new.path, new.symbols, new.meta, new.content, new.ocr, new.transcript);
    INSERT INTO fts_names(rowid, name, title, tags, path)
    VALUES (new.file_id, new.name, new.title, new.tags, new.path);
END;
CREATE TRIGGER doc_text_ad AFTER DELETE ON doc_text BEGIN
    INSERT INTO fts_docs(fts_docs, rowid, name, title, tags, labels, path, symbols, meta, content, ocr, transcript)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.labels, old.path, old.symbols, old.meta, old.content, old.ocr, old.transcript);
    INSERT INTO fts_names(fts_names, rowid, name, title, tags, path)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.path);
END;
CREATE TRIGGER doc_text_au AFTER UPDATE ON doc_text BEGIN
    INSERT INTO fts_docs(fts_docs, rowid, name, title, tags, labels, path, symbols, meta, content, ocr, transcript)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.labels, old.path, old.symbols, old.meta, old.content, old.ocr, old.transcript);
    INSERT INTO fts_names(fts_names, rowid, name, title, tags, path)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.path);
    INSERT INTO fts_docs(rowid, name, title, tags, labels, path, symbols, meta, content, ocr, transcript)
    VALUES (new.file_id, new.name, new.title, new.tags, new.labels, new.path, new.symbols, new.meta, new.content, new.ocr, new.transcript);
    INSERT INTO fts_names(rowid, name, title, tags, path)
    VALUES (new.file_id, new.name, new.title, new.tags, new.path);
END;

-- 5. Time/page-coded segments: offsets only, the text lives in doc_text ------------------------
CREATE TABLE segments (
    file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    col         TEXT    NOT NULL,          -- 'content' | 'ocr' | 'transcript' | 'symbol' (code definitions; offsets into doc_text.content)
    char_start  INTEGER NOT NULL,          -- code points into doc_text.<col> ('symbol': into doc_text.content)
    char_end    INTEGER NOT NULL,
    t_start     REAL,                      -- seconds (speech segment / video frame)
    t_end       REAL,
    page        INTEGER,                   -- 1-based page (PDF pages, scanned pages)
    line        INTEGER,                   -- 1-based source line ('symbol' rows only)
    box         TEXT,                      -- OCR line box JSON [x,y,w,h] normalised 0..1, top-left origin, orientation applied
    symbol      TEXT,                      -- 'symbol' rows: the defined name ('parse_invoice')
    PRIMARY KEY (file_id, col, char_start)
) WITHOUT ROWID;

-- 6. Did-you-mean vocabulary (rebuilt by maintenance; §8.3) ----------------------------------
--    Terms are PORTER STEMS ('invoic'); never shown to users. The display word is read back with snippet().
CREATE VIRTUAL TABLE fts_docs_vocab USING fts5vocab(fts_docs, 'row');
CREATE TABLE vocab (
    id    INTEGER PRIMARY KEY,              -- 1 = most frequent (assigned in descending doc frequency)
    term  TEXT    NOT NULL,                 -- porter stem
    docs  INTEGER NOT NULL
);
CREATE INDEX vocab_term ON vocab(term);
CREATE VIRTUAL TABLE vocab_tri USING fts5(term, content='vocab', content_rowid='id', tokenize='trigram');

-- 7. Indexing tasks (§7) ---------------------------------------------------------------------
CREATE TABLE tasks (
    file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    stage       TEXT    NOT NULL,           -- hash|meta|text|ocr|labels|video|speech
    state       INTEGER NOT NULL DEFAULT 0, -- 0 queued, 1 running, 2 done, 3 failed, 4 skipped, 5 blocked (reason in error)
    priority    INTEGER NOT NULL,           -- 0 (most urgent) .. 7
    args        TEXT,                       -- JSON stage arguments, e.g. {"pages":[3,4,9]} for ocr of scanned PDF pages
    version     INTEGER NOT NULL DEFAULT 1, -- stage implementation version that produced the result
    producer    TEXT,                       -- e.g. 'vision-13.5', 'tesseract-7-fast-eng', 'whisper-base'
    attempts    INTEGER NOT NULL DEFAULT 0,
    not_before  REAL    NOT NULL DEFAULT 0, -- retry backoff
    cost        REAL    NOT NULL DEFAULT 1, -- estimated seconds (size/duration based), for ETAs
    sort_key    REAL    NOT NULL DEFAULT 0, -- within a priority: -best_date (newest first)
    error       TEXT,                       -- failed/skipped: E_* code; blocked: 'needs_model:<id>' | 'needs_redrop' | 'needs_ffmpeg'
    updated_at  REAL    NOT NULL,
    PRIMARY KEY (file_id, stage)
) WITHOUT ROWID;
CREATE INDEX tasks_pick  ON tasks(state, stage, priority, sort_key) WHERE state IN (0, 5);
CREATE INDEX tasks_state ON tasks(stage, state);

-- 8. Saved searches -----------------------------------------------------------------------------
CREATE TABLE saved_searches (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
    query       TEXT NOT NULL,              -- raw query string, re-parsed on every run
    pinned      INTEGER NOT NULL DEFAULT 1, -- shown on Home
    created_at  REAL NOT NULL
);

-- 9. Semantic vectors (reserved for v1.1; nothing writes this table in v1) ---------------------
CREATE TABLE embeddings (
    id          INTEGER PRIMARY KEY,
    file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    col         TEXT    NOT NULL,
    char_start  INTEGER NOT NULL,
    char_end    INTEGER NOT NULL,
    model       TEXT    NOT NULL,           -- 'potion-base-8M@bf8b0566'
    vec         BLOB    NOT NULL            -- float16 little-endian, 256 dims, L2-normalised
);
CREATE INDEX embeddings_file ON embeddings(file_id);

-- 10. Key/value settings and activity ----------------------------------------------------------
CREATE TABLE settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL                     -- JSON
) WITHOUT ROWID;

CREATE TABLE activity (                     -- user-visible events (couldn't read, downloads, scans); pruned at 2,000 rows
    id      INTEGER PRIMARY KEY,
    at      REAL NOT NULL,
    kind    TEXT NOT NULL,                  -- 'scan_done'|'stage_failed'|'model_ready'|'root_offline'|...
    file_id INTEGER,
    data    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX activity_at ON activity(at);
