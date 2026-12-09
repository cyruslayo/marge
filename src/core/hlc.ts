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
