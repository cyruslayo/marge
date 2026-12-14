/**
 * Hybrid Logical Clock (HLC) utilities for causal LWW ordering across offline devices.
 * Format: <15-digit zero-padded wallMs>-<4-digit hex counter>-<nodeId>
 * Lexicographical comparison matches causal order.
 */

export interface HlcState {
  wallMs: number;
  counter: number;
  nodeId: string;
}

export interface ParsedHlc {
  wallMs: number;
  counter: number;
  nodeId: string;
}

const WALL_PAD = 15;
const COUNTER_PAD = 4;

export function createHlcState(nodeId: string, nowMs = Date.now()): HlcState {
  return {
    wallMs: Math.max(0, Math.floor(nowMs)),
    counter: 0,
    nodeId: nodeId || 'node',
  };
}

export function formatHlc(state: HlcState): string {
  const wall = Math.max(0, Math.floor(state.wallMs)).toString().padStart(WALL_PAD, '0');
  const cnt = Math.max(0, Math.min(0xffff, Math.floor(state.counter)))
    .toString(16)
    .padStart(COUNTER_PAD, '0');
  return `${wall}-${cnt}-${state.nodeId}`;
}

export function parseHlc(hlc: string): ParsedHlc | null {
  const firstDash = hlc.indexOf('-');
  if (firstDash <= 0) return null;
  const secondDash = hlc.indexOf('-', firstDash + 1);
  if (secondDash <= firstDash + 1) return null;

  const wallMs = Number(hlc.slice(0, firstDash));
  const counter = Number.parseInt(hlc.slice(firstDash + 1, secondDash), 16);
  const nodeId = hlc.slice(secondDash + 1);

  if (!Number.isFinite(wallMs) || !Number.isFinite(counter) || !nodeId) {
    return null;
  }
  return { wallMs, counter, nodeId };
}

export function tickHlc(state: HlcState, nowMs = Date.now()): { next: HlcState; hlc: string } {
  const physical = Math.max(0, Math.floor(nowMs));
  const wallMs = Math.max(state.wallMs, physical);
  const counter = wallMs === state.wallMs ? state.counter + 1 : 0;
  const next: HlcState = { wallMs, counter, nodeId: state.nodeId };
  return { next, hlc: formatHlc(next) };
}

export function receiveHlc(
  state: HlcState,
  remoteHlc: string,
  nowMs = Date.now()
): { next: HlcState; hlc: string } {
  const remote = parseHlc(remoteHlc);
  if (!remote) {
    return tickHlc(state, nowMs);
  }
  const physical = Math.max(0, Math.floor(nowMs));
  const wallMs = Math.max(state.wallMs, remote.wallMs, physical);

  let counter: number;
  if (wallMs === state.wallMs && wallMs === remote.wallMs) {
    counter = Math.max(state.counter, remote.counter) + 1;
  } else if (wallMs === state.wallMs) {
    counter = state.counter + 1;
  } else if (wallMs === remote.wallMs) {
    counter = remote.counter + 1;
  } else {
    counter = 0;
  }

  const next: HlcState = { wallMs, counter, nodeId: state.nodeId };
  return { next, hlc: formatHlc(next) };
}

export function compareHlc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** A stateful monotonic HLC clock for one device/node. Every tick is strictly greater than the previous one. */
export interface HlcSource {
  tick(nowMs?: number): string;
  /** Advance past a remote HLC (receiveHlc semantics) and return the resulting clock value. */
  observe(remoteHlc: string, nowMs?: number): string;
  snapshot(): HlcState;
}

export function createHlcSource(nodeId: string, nowMs = Date.now()): HlcSource {
  let state = createHlcState(nodeId, nowMs);
  return {
    tick(tickNowMs = Date.now()) {
      const result = tickHlc(state, tickNowMs);
      state = result.next;
      return result.hlc;
    },
    observe(remoteHlc, observeNowMs = Date.now()) {
      const result = receiveHlc(state, remoteHlc, observeNowMs);
      state = result.next;
      return result.hlc;
    },
    snapshot() {
      return { ...state };
    },
  };
}

const sharedHlcSources = new Map<string, HlcSource>();

/**
 * Sources keyed by an *explicit* node id — for tests and for modelling other
 * nodes. Local device code must not key its ordering by annotation author or
 * user id (an annotation authored under a legacy alias would tick a different
 * counter than its deletion); use the canonical local source below instead.
 */
export function getSharedHlcSource(nodeId: string): HlcSource {
  const key = nodeId || 'node';
  let source = sharedHlcSources.get(key);
  if (!source) {
    source = createHlcSource(key);
    sharedHlcSources.set(key, source);
  }
  return source;
}

/** A fresh HLC from the shared source for `nodeId`, strictly greater than `above` when one is given. */
export function nextHlcAbove(
  nodeId: string,
  above: string | undefined | null,
  nowMs = Date.now()
): string {
  const source = getSharedHlcSource(nodeId);
  if (above) source.observe(above, nowMs);
  return source.tick(nowMs);
}

/**
 * The ONE canonical node id for all HLCs this device mints: annotation
 * creation and updates, replies, reactions, deletions, undo-restores, vault
 * ops, and inbound observation all draw from this single counter, whatever
 * author/user id the annotation in question carries. It is deliberately not a
 * user id — keying by author splits one device's clock per alias.
 */
export const LOCAL_HLC_NODE_ID = 'local-device';

export function getLocalHlcSource(): HlcSource {
  return getSharedHlcSource(LOCAL_HLC_NODE_ID);
}

/** Mint the next local HLC (creation paths). */
export function tickLocalHlc(nowMs = Date.now()): string {
  return getLocalHlcSource().tick(nowMs);
}

/** Mint a fresh local HLC strictly greater than `above` (updates, deletes, restores). */
export function nextLocalHlcAbove(
  above: string | undefined | null,
  nowMs = Date.now()
): string {
  const source = getLocalHlcSource();
  if (above) source.observe(above, nowMs);
  return source.tick(nowMs);
}

/** Advance the local clock past an inbound HLC so later local ticks win against it. */
export function observeLocalHlc(remoteHlc: string, nowMs = Date.now()): string {
  return getLocalHlcSource().observe(remoteHlc, nowMs);
}

/**
 * Guarantee `candidate` is strictly greater than `above`. Used when a caller supplies
 * its own HLC generator: if its tick did not pass `above` (clock skew, a counter that
 * has not observed `above`), bump past both instead of emitting a stale clock.
 */
export function hlcStrictlyAfter(candidate: string, above: string, nowMs = Date.now()): string {
  if (candidate > above) return candidate;
  const parsed = parseHlc(candidate);
  const base: HlcState = parsed
    ? { wallMs: parsed.wallMs, counter: parsed.counter, nodeId: parsed.nodeId }
    : createHlcState('node', nowMs);
  const received = receiveHlc(base, above, nowMs);
  return tickHlc(received.next, nowMs).hlc;
}
