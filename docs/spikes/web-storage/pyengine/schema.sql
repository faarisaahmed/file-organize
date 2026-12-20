-- Sift search index schema (spike).  Verified on:
--   * Python 3.10.13 stdlib sqlite3  -> system SQLite 3.39.5 (FTS5 + trigram OK)
--   * apsw 3.54.0.0                   -> bundled SQLite 3.54.0
-- Nothing here needs a feature newer than SQLite 3.34 (trigram tokenizer).
--
-- Per-connection pragmas (NOT stored in the file, except journal_mode) are set
-- in search.py:connect():  journal_mode=WAL, synchronous=NORMAL, foreign_keys=ON,
-- busy_timeout=5000, cache_size=-65536, temp_store=MEMORY.

------------------------------------------------------------------------------
-- 1. Files: one row per indexed file. All structured filters hit this table.
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS files (
    id            INTEGER PRIMARY KEY,          -- == rowid of every FTS table
    path          TEXT    NOT NULL UNIQUE,      -- absolute path, as on disk
    folder        TEXT    NOT NULL COLLATE NOCASE, -- parent directory (in:); NOCASE like the default macOS filesystem
    name          TEXT    NOT NULL,             -- basename incl. extension
    ext           TEXT    NOT NULL DEFAULT '',  -- lower-case, no dot (ext:)
    kind          TEXT    NOT NULL,             -- image|video|audio|document|code|archive|other (type:/kind:)
    lang          TEXT,                         -- programming language, lower-case (lang:)
    size          INTEGER NOT NULL DEFAULT 0,   -- bytes (size:)
    mtime         REAL    NOT NULL,             -- unix seconds (before:/after:/date:)
    content_hash  TEXT,                         -- hash of file bytes (is:duplicate)
    duration      REAL,                         -- seconds, audio/video
    has_text      INTEGER NOT NULL DEFAULT 0,   -- extracted document/code text (has:text)
    has_ocr       INTEGER NOT NULL DEFAULT 0,   -- text seen in pixels (has:ocr)
    has_speech    INTEGER NOT NULL DEFAULT 0,   -- transcript present (has:speech)
    favorite      INTEGER NOT NULL DEFAULT 0,   -- is:favorite
    indexed_at    REAL
);
CREATE INDEX IF NOT EXISTS files_kind_mtime ON files(kind, mtime);
CREATE INDEX IF NOT EXISTS files_mtime      ON files(mtime);
CREATE INDEX IF NOT EXISTS files_ext        ON files(ext);
CREATE INDEX IF NOT EXISTS files_lang       ON files(lang) WHERE lang IS NOT NULL;
CREATE INDEX IF NOT EXISTS files_folder     ON files(folder);
CREATE INDEX IF NOT EXISTS files_hash       ON files(content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS files_size       ON files(size);

CREATE TABLE IF NOT EXISTS tags (
    id    INTEGER PRIMARY KEY,
    name  TEXT NOT NULL UNIQUE COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS file_tags (
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    tag_id  INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
    PRIMARY KEY (file_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS file_tags_tag ON file_tags(tag_id, file_id);

------------------------------------------------------------------------------
-- 2. doc_text: the denormalised "search document", one row per file.
--    It is the EXTERNAL CONTENT of both FTS tables, so the text is stored once
--    (here) and snippet()/highlight() still work. Written only by the indexer.
--    Columns are ordered by ranking weight (see search.py BM25_WEIGHTS).
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS doc_text (
    file_id     INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
    name        TEXT NOT NULL DEFAULT '',   -- basename (copy of files.name)
    title       TEXT NOT NULL DEFAULT '',   -- embedded title (PDF/Office/ID3/first heading)
    tags        TEXT NOT NULL DEFAULT '',   -- space-joined user tags + auto labels (image content labels)
    path        TEXT NOT NULL DEFAULT '',   -- parent folder path, so "taxes 2023" finds Taxes/2023/scan0007.pdf
    symbols     TEXT NOT NULL DEFAULT '',   -- code identifiers split into words (getUserName -> get user name)
    content     TEXT NOT NULL DEFAULT '',   -- document text / source code
    ocr         TEXT NOT NULL DEFAULT '',   -- text seen in image, or all sampled video frames joined by '\n'
    transcript  TEXT NOT NULL DEFAULT ''    -- speech-to-text, all segments joined by ' '
);

------------------------------------------------------------------------------
-- 3. Main word index. External content => no second copy of the text.
--    porter  : invoice == invoices == invoicing
--    unicode61 remove_diacritics 2 : resume == résumé, case-insensitive
--    detail=full (default) is required for "phrases" and NEAR().
--    NO prefix='2 3' index: measured +114% index size for <1.5x faster short
--    prefix queries, whose cost is dominated by ranking anyway (FINDINGS.md).
------------------------------------------------------------------------------
CREATE VIRTUAL TABLE IF NOT EXISTS fts_docs USING fts5(
    name, title, tags, path, symbols, content, ocr, transcript,
    content='doc_text', content_rowid='file_id',
    tokenize='porter unicode61 remove_diacritics 2'
);

------------------------------------------------------------------------------
-- 4. Trigram index over the SHORT fields only (substring + typo-tolerant match
--    on names/titles/tags/paths).  A trigram index over full content costs
--    several times the text size (measured in FINDINGS.md) -> not shipped;
--    content typos are handled through vocab_tri below instead.
------------------------------------------------------------------------------
CREATE VIRTUAL TABLE IF NOT EXISTS fts_names USING fts5(
    name, title, tags, path,
    content='doc_text', content_rowid='file_id',
    tokenize='trigram'           -- case-insensitive by default
);

-- Keep both FTS tables in sync with doc_text.
-- NOTE: never use INSERT OR REPLACE on doc_text (REPLACE does not fire the
-- delete trigger unless recursive_triggers is on, which silently corrupts an
-- external-content index). Use INSERT ... ON CONFLICT DO UPDATE, or DELETE+INSERT.
CREATE TRIGGER IF NOT EXISTS doc_text_ai AFTER INSERT ON doc_text BEGIN
    INSERT INTO fts_docs(rowid, name, title, tags, path, symbols, content, ocr, transcript)
    VALUES (new.file_id, new.name, new.title, new.tags, new.path, new.symbols, new.content, new.ocr, new.transcript);
    INSERT INTO fts_names(rowid, name, title, tags, path)
    VALUES (new.file_id, new.name, new.title, new.tags, new.path);
END;
CREATE TRIGGER IF NOT EXISTS doc_text_ad AFTER DELETE ON doc_text BEGIN
    INSERT INTO fts_docs(fts_docs, rowid, name, title, tags, path, symbols, content, ocr, transcript)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.path, old.symbols, old.content, old.ocr, old.transcript);
    INSERT INTO fts_names(fts_names, rowid, name, title, tags, path)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.path);
END;
CREATE TRIGGER IF NOT EXISTS doc_text_au AFTER UPDATE ON doc_text BEGIN
    INSERT INTO fts_docs(fts_docs, rowid, name, title, tags, path, symbols, content, ocr, transcript)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.path, old.symbols, old.content, old.ocr, old.transcript);
    INSERT INTO fts_names(fts_names, rowid, name, title, tags, path)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.path);
    INSERT INTO fts_docs(rowid, name, title, tags, path, symbols, content, ocr, transcript)
    VALUES (new.file_id, new.name, new.title, new.tags, new.path, new.symbols, new.content, new.ocr, new.transcript);
    INSERT INTO fts_names(rowid, name, title, tags, path)
    VALUES (new.file_id, new.name, new.title, new.tags, new.path);
END;

------------------------------------------------------------------------------
-- 5. Time-coded / page-coded segments.  The segment TEXT is not stored again:
--    a segment is the slice [char_start, char_end) of doc_text.<col>.
--    A hit is located by running highlight() on that column, reading the
--    character offset of the first marker and bisecting into char_start
--    (search.py:locate_hits).  ~20 bytes/segment instead of a second index.
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS segments (
    file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    col         TEXT    NOT NULL,     -- 'transcript' | 'ocr' | 'content'
    char_start  INTEGER NOT NULL,     -- offset in Unicode code points (Python str index)
    char_end    INTEGER NOT NULL,
    t_start     REAL,                 -- seconds (speech segment / video frame time)
    t_end       REAL,
    page        INTEGER,              -- 1-based page number for paged documents
    PRIMARY KEY (file_id, col, char_start)
) WITHOUT ROWID;

------------------------------------------------------------------------------
-- 6. Fuzzy / "did you mean" support for CONTENT words: a trigram index over the
--    distinct TERMS of fts_docs (a few 100k short strings, tens of MB) instead
--    of over the text.  Rebuilt by search.py:rebuild_vocab() after indexing
--    batches (measured: ~5 s CPU for 560k terms).
--    vocab.id is assigned in DESCENDING document-frequency order, so an FTS
--    query on vocab_tri without ORDER BY returns the most common terms first
--    and `LIMIT n` bounds the work for very common trigrams.
------------------------------------------------------------------------------
CREATE VIRTUAL TABLE IF NOT EXISTS fts_docs_vocab USING fts5vocab(fts_docs, 'row');   -- live view: term, doc, cnt
CREATE TABLE IF NOT EXISTS vocab (
    id    INTEGER PRIMARY KEY,        -- rank by document frequency (1 = most common)
    term  TEXT NOT NULL,              -- as stored in the index (stemmed, folded)
    docs  INTEGER NOT NULL            -- document frequency
);
CREATE INDEX IF NOT EXISTS vocab_term ON vocab(term);
CREATE VIRTUAL TABLE IF NOT EXISTS vocab_tri USING fts5(
    term, content='vocab', content_rowid='id', tokenize='trigram'   -- detail=full: substring pieces > 3 chars
);

------------------------------------------------------------------------------
-- 7. Optional semantic vectors (see semantic_spike.py). One row per chunk,
--    float16 little-endian blob; loaded into one numpy matrix at startup.
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS embeddings (
    id          INTEGER PRIMARY KEY,
    file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    col         TEXT    NOT NULL,     -- which doc_text column the chunk came from
    char_start  INTEGER NOT NULL,
    char_end    INTEGER NOT NULL,
    model       TEXT    NOT NULL,     -- e.g. 'potion-base-8M@256'
    vec         BLOB    NOT NULL
);
CREATE INDEX IF NOT EXISTS embeddings_file ON embeddings(file_id);

CREATE TABLE IF NOT EXISTS saved_searches (
    id     INTEGER PRIMARY KEY,
    name   TEXT NOT NULL UNIQUE,
    query  TEXT NOT NULL              -- the raw user query string; re-parsed on every run
);
