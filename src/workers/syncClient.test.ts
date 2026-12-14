// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  capabilityHeadersFor,
  fetchGroupMembers,
  fetchGroupSummaries,
  getLastViewedNotesAt,
  type GroupMember,
  type GroupSummary,
  isAuthRequiredError,
  putMember,
  rosterFromMembers,
  setLastViewedNotesAt,
  storeCapability,
} from './syncClient';

const EMPTY_SUMMARY: GroupSummary = {
  member_count: 1,
  members: [],
  online_user_ids: [],
  new_annotation_count: 0,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestedIds(url: string): string[] {
  const params = new URL(url, 'http://localhost').searchParams;
  return (params.get('ids') ?? '').split(',').filter(Boolean);
}

describe('isAuthRequiredError', () => {
  it('is true for a 401 ApiError', () => {
    expect(isAuthRequiredError(new ApiError('x', 401))).toBe(true);
  });

  it('is false for a 403 ApiError', () => {
    expect(isAuthRequiredError(new ApiError('x', 403))).toBe(false);
  });

  it('is false for a 404 ApiError', () => {
    expect(isAuthRequiredError(new ApiError('x', 404))).toBe(false);
  });

  it('is false for a plain Error', () => {
    expect(isAuthRequiredError(new Error('x'))).toBe(false);
  });
});

describe('capabilityHeadersFor', () => {
  beforeEach(() => {
    window.localStorage.clear();
    storeCapability('circle-1', 'cap-token-1');
  });

  it('attaches the capability on the bare group path (guest join regression)', () => {
    expect(capabilityHeadersFor('/api/groups/circle-1')).toEqual({
      'x-marge-capability': 'cap-token-1',
    });
    expect(capabilityHeadersFor('/api/groups/circle-1/progress')).toEqual({
      'x-marge-capability': 'cap-token-1',
    });
  });

  it('does not override a caller-supplied capability header (any casing)', () => {
    expect(
      capabilityHeadersFor('/api/groups/circle-1', { 'X-Marge-Capability': 'caller-token' })
    ).toEqual({ 'X-Marge-Capability': 'caller-token' });
  });

  it('leaves non-group URLs untouched', () => {
    expect(capabilityHeadersFor('/api/blobs/some-key')).toEqual({});
  });
});

describe('circle summary and member fetchers', () => {
  const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends no request when there are no ids', async () => {
    await expect(fetchGroupSummaries([], {})).resolves.toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('splits ids into chunks of at most 50 and merges the results', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `g${i}`);
    fetchMock.mockImplementation(async (url) => {
      const chunk = requestedIds(url);
      return jsonResponse(Object.fromEntries(chunk.map((id) => [id, EMPTY_SUMMARY])));
    });

    const result = await fetchGroupSummaries(ids, {});

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const sizes = fetchMock.mock.calls.map(([url]) => requestedIds(url).length);
    expect(sizes).toEqual([50, 50, 20]);
    expect(Object.keys(result)).toHaveLength(120);
  });

  it('sends since only for groups with a stored timestamp', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    await fetchGroupSummaries(['a', 'b'], { a: 1700 });

    const url = fetchMock.mock.calls[0][0];
    expect(decodeURIComponent(url)).toContain('since=a:1700');
    expect(decodeURIComponent(url)).not.toContain('b:');
  });

  it('sends the device own ids as exclude', async () => {
    window.localStorage.setItem('marge:own-user-ids', JSON.stringify(['me-1', 'me-2']));
    fetchMock.mockResolvedValue(jsonResponse({}));

    await fetchGroupSummaries(['a'], {});

    expect(new URL(fetchMock.mock.calls[0][0], 'http://localhost').searchParams.get('exclude')).toBe(
      'me-1,me-2'
    );
  });

  it('returns an empty map on a network error instead of throwing', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(fetchGroupSummaries(['a'], {})).resolves.toEqual({});
  });

  it('keeps the chunks that succeed when another chunk fails', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `g${i}`);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ g0: EMPTY_SUMMARY }))
      .mockResolvedValueOnce(jsonResponse({ error: 'boom' }, 500));

    const result = await fetchGroupSummaries(ids, {});

    expect(Object.keys(result)).toEqual(['g0']);
  });

  it('fetches members as a typed list', async () => {
    const members: GroupMember[] = [
      {
        user_id: 'u1',
        display_name: 'Ada',
        color: '#047857',
        joined_at: 1,
        last_seen_at: 2,
        progress_pct: 40,
        high_water_block: 4,
        total_blocks: 10,
        online: true,
      },
    ];
    fetchMock.mockResolvedValue(jsonResponse(members));

    await expect(fetchGroupMembers('circle-1')).resolves.toEqual(members);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/groups/circle-1/members');
  });

  it('puts the member profile with the user id', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ user_id: 'u1' }));

    await putMember('circle-1', 'u1', { display_name: 'Ada', color: '#047857' });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/circle-1/members/me');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({
      user_id: 'u1',
      display_name: 'Ada',
      color: '#047857',
      device_id: expect.any(String),
    });
  });

  it('stores the notes-seen timestamp per circle', () => {
    expect(getLastViewedNotesAt('circle-1')).toBeNull();
    setLastViewedNotesAt('circle-1', 12345);
    expect(window.localStorage.getItem('marge:notes-seen:circle-1')).toBe('12345');
    expect(getLastViewedNotesAt('circle-1')).toBe(12345);
  });

  it('builds a roster from named members only', () => {
    const roster = rosterFromMembers([
      {
        user_id: 'u1',
        display_name: 'Ada',
        color: '#047857',
        joined_at: 1,
        last_seen_at: null,
        progress_pct: null,
        high_water_block: null,
        total_blocks: null,
        online: false,
      },
      {
        user_id: 'u2',
        display_name: null,
        color: null,
        joined_at: 1,
        last_seen_at: null,
        progress_pct: null,
        high_water_block: null,
        total_blocks: null,
        online: false,
      },
    ]);
    expect(Object.keys(roster)).toEqual(['u1']);
    expect(roster.u1).toEqual({ display_name: 'Ada', color: '#047857' });
  });
});
