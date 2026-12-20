// Fixture manifest rows as one engine runs them (tools/make_fixtures.py `perEngine`). Owner: P13.
//
// A manifest row may carry perEngine: {"mac"|"web": {query, expect?, why}}: how THAT engine runs the row when its
// models differ for a documented reason (the browser's whisper-tiny.en mishears one word that the Mac's whisper-base
// hears, say). The override replaces the query (and the expectation, when it gives one); `why` is kept on the row as
// `perEngineWhy` so the report says why this engine asserts something else. Rows without an override are unchanged.

/** @param {object} row manifest row @param {'mac'|'web'} engine @returns {object} the row as `engine` runs it */
export function forEngine(row, engine) {
  const o = row && row.perEngine && row.perEngine[engine];
  if (!o) return row;
  if (!o.query || !o.why) throw new Error(`perEngine.${engine} of ${row.file} needs a query and a why`);
  return { ...row, query: o.query, expect: o.expect !== undefined ? o.expect : row.expect, perEngineWhy: o.why, manifestQuery: row.query };
}
