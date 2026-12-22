// The fixed list of browser search providers (docs/V2-PLAN.md §7.5). Owner: W1-ENGINE.
// A provider answers free-text searches with extra candidate lists that core/search_flow fuses by RRF. The leader
// inits them (ctx: {db, repo, writer, spawnWorker, ml, models, settings, emit, constants}), warms them 2 s after boot
// when idle, forwards library changes (onLibrary) and merges their `capabilities` into engineInfo(). search.js calls
// those whose capability is on, on submitted searches only, within constants.search.providerTimeoutMs
// (providerColdMs once, while the provider's optional cold() says its model still has to load).
// Registration never edits this list beyond these two entries: each module exports `provider`.
import { provider as semantic } from './semantic.js';
import { provider as visual } from './visual.js';

export const PROVIDER_NAMES = Object.freeze(['semantic', 'visual']);
export const PROVIDERS = Object.freeze([semantic, visual]);
/** The SearchResult reason kind of each provider's candidates (core/search_flow `extra.lists[].kind`). */
export const PROVIDER_KINDS = Object.freeze({ semantic: 'meaning', visual: 'looks' });
