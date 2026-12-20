// Page-side services the leader worker calls (docs/SPEC.md §10.2): decodeAudio and rasterizeSvg (not available in
// workers), pickFolders and permission prompts (need the page and a user activation).
// stub->P07: created by P00; ownership transfers to P07 in wave 1.
import { notImplemented } from '../contract.js';

/**
 * Handlers the page serves to the leader over the same RPC (host.call(method, params) in the leader).
 * @param {{engine:object}} [opts]
 * @returns {{decodeAudio:Function, rasterizeSvg:Function, pickFolders:Function, requestPermission:Function}}
 */
export function createHost(opts = {}) {
  return {
    async decodeAudio(params) { throw notImplemented('host.decodeAudio'); },
    async rasterizeSvg(params) { throw notImplemented('host.rasterizeSvg'); },
    async pickFolders(params) { throw notImplemented('host.pickFolders'); },
    async requestPermission(params) { throw notImplemented('host.requestPermission'); },
  };
}
