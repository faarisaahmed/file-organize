// Cross-view actions (docs/SPEC.md §3.14). stub->P12: created by P00 with the exact exports; every function returns a
// Promise and (once implemented) handles its own errors with a toast. Wave 0: they reject with E_NOT_IMPLEMENTED.
import { notImplemented } from '../engine/contract.js';

export async function tag(ids, anchorEl) { throw notImplemented('actions.tag'); }
export async function rename(ids) { throw notImplemented('actions.rename'); }
export async function move(ids) { throw notImplemented('actions.move'); }
export async function trash(ids, anchorEl) { throw notImplemented('actions.trash'); }
export async function dedupe(req) { throw notImplemented('actions.dedupe'); }
export async function undoLast() { throw notImplemented('actions.undoLast'); }
export async function saveSearch() { throw notImplemented('actions.saveSearch'); }
export async function toast(message, action) { throw notImplemented('actions.toast'); }
export async function openSheet(name, args) { throw notImplemented('actions.openSheet'); }
