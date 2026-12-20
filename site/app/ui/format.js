// Formatting helpers (docs/SPEC.md §3.14). stub->P11: created by P00 with the exact exports, each returning String(x)
// until P11 implements them.
export function bytes(n) { return String(n); }                 // '1.2 GB'
export function duration(sec) { return String(sec); }          // 'm:ss' | 'h:mm:ss'
export function relDate(ts, now) { return String(ts); }        // '2 h ago' | 'yesterday' | '3 Mar 2024'
export function eta(sec) { return String(sec); }               // '≈ 6 min'
export function count(n) { return String(n); }                 // '3,120'
export function reasonLabel(reason) { return String(reason && reason.kind); }   // §3.5 table
export function errorLabel(code) { return String(code); }      // §6.4 labels
