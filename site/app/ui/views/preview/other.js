// Preview: other / unreadable files (docs/SPEC.md §3.6, §3.9 "Couldn't read"). Owner: W2-PREVIEW.
// Large kind icon + "Sift can find this by name, folder, date and tags. It couldn't read inside: <reason>."

/** Why Sift has no text for this file, in plain words. */
export function unreadableReason(file, fmt) {
  if (file.error) return fmt.errorLabel(file.error);
  const st = file.stages || {};
  if (st.text === 'skipped') return 'it is kept private (names only)';
  if (st.text === 'queued' || st.text === 'running') return 'not yet, still reading';
  return 'not supported';
}

export async function render(api) {
  const { h, file, fmt } = api;
  const reason = unreadableReason(file, fmt);
  const el = h('div', { class: 'pv-kind-other' },
    h('div', { class: 'pv-bigtile' }, api.kindTile ? api.kindTile(file, 72) : api.kindIcon(file.kind)),
    h('p', { class: 'pv-other-text' }, 'Sift can find this by name, folder, date and tags. It couldn\'t read inside: ', h('em', null, reason), '.'));
  return { el };
}
