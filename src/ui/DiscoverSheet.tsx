import { useEffect, useRef, useState } from 'react';
import { DISCOVER_FILTER_CATEGORIES } from '../core/discover';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  discoverCatalog,
  type DiscoverCatalog,
  type DiscoverClub,
  type MeResponse,
} from '../workers/syncClient';
import { BottomSheet } from './BottomSheet';
import { EditionCard } from './EditionCard';
import {
  ReportSheet,
  SafetyMenu,
  blockReader,
  useBlockedUsers,
  type ReportTarget,
} from './SafetyActions';

type DiscoverTab = 'clubs' | 'editions';

interface DiscoverSheetProps {
  open: boolean;
  onClose: () => void;
  documents: StoredDocumentWithProgress[];
  me?: MeResponse | null;
  onNeedSignIn?: (reason?: string) => void;
  /** Starts the normal join flow for a public club. */
  onJoinClub?: (groupId: string) => void;
  onAttached?: (doc: StoredDocumentWithProgress) => void;
  onPurchased?: () => void;
  /** Deep link (?edition=<id>) opens the Commentary Tracks tab and highlights it. */
  initialEditionId?: string | null;
}

const EMPTY_CATALOG: DiscoverCatalog = { clubs: [], editions: [] };

export function DiscoverSheet({
  open,
  onClose,
  documents,
  me,
  onNeedSignIn,
  onJoinClub,
  onAttached,
  onPurchased,
  initialEditionId,
}: DiscoverSheetProps) {
  const [tab, setTab] = useState<DiscoverTab>(initialEditionId ? 'editions' : 'clubs');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('All');
  const [catalog, setCatalog] = useState<DiscoverCatalog>(EMPTY_CATALOG);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reportTarget, setReportTarget] = useState<ReportTarget | null>(null);
  const [safetyNotice, setSafetyNotice] = useState<string | null>(null);
  const { blockedSet } = useBlockedUsers();
  const requestRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    setTab(initialEditionId ? 'editions' : 'clubs');
  }, [open, initialEditionId]);

  // Search is debounced; the category chips refetch immediately.
  useEffect(() => {
    if (!open) return;
    let active = true;
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    const delay = query.trim() ? 250 : 0;
    const handle = window.setTimeout(() => {
      discoverCatalog({ q: query, category })
        .then((next) => {
          if (!active || requestId !== requestRef.current) return;
          setCatalog(next);
        })
        .catch((err) => {
          if (!active || requestId !== requestRef.current) return;
          setCatalog(EMPTY_CATALOG);
          setError(err instanceof Error ? err.message : 'Could not load Discover');
        })
        .finally(() => {
          if (active && requestId === requestRef.current) setLoading(false);
        });
    }, delay);
    return () => {
      active = false;
      window.clearTimeout(handle);
    };
  }, [open, query, category]);

  function joinClub(club: DiscoverClub) {
    if (!onJoinClub) {
      window.location.assign(`/?join=${encodeURIComponent(club.id)}`);
      return;
    }
    onClose();
    onJoinClub(club.id);
  }

  async function blockHost(userId: string, name: string) {
    setSafetyNotice(null);
    try {
      await blockReader(userId);
      setSafetyNotice(`Blocked ${name}. Their clubs are now hidden from you.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not block this host');
    }
  }

  const visibleClubs = catalog.clubs.filter(
    (club) => !club.host_user_id || !blockedSet.has(club.host_user_id)
  );
  const clubCount = visibleClubs.length;
  const editionCount = catalog.editions.length;

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Discover"
      subtitle="Open book clubs and living commentary tracks"
    >
      <div className="space-y-4 pb-3">
        <div className="relative">
          <svg
            viewBox="0 0 20 20"
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 stroke-stone-400"
            fill="none"
            strokeWidth="1.8"
          >
            <circle cx="9" cy="9" r="5.5" />
            <path d="M13.2 13.2L17 17" strokeLinecap="round" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={120}
            placeholder="Search books, hosts, creators…"
            aria-label="Search Discover"
            className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-white pl-9 pr-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
          />
        </div>

        <div
          role="group"
          aria-label="Discover categories"
          className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1"
        >
          {['All', ...DISCOVER_FILTER_CATEGORIES].map((chip) => {
            const pressed = category === chip;
            return (
              <button
                key={chip}
                type="button"
                aria-pressed={pressed}
                onClick={() => setCategory(chip)}
                className={`flex min-h-[34px] shrink-0 items-center rounded-full border px-3 text-xs font-medium cursor-pointer ${
                  pressed
                    ? 'border-amber-700 bg-amber-50 text-amber-900'
                    : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                }`}
              >
                {chip}
              </button>
            );
          })}
        </div>

        <div
          role="tablist"
          aria-label="Discover sections"
          className="grid grid-cols-2 gap-1 rounded-2xl border border-stone-200/80 bg-white/75 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'clubs'}
            onClick={() => setTab('clubs')}
            className={`min-h-[38px] rounded-xl px-3 text-xs font-semibold cursor-pointer ${
              tab === 'clubs'
                ? 'bg-stone-900 text-white'
                : 'text-stone-700 hover:bg-stone-100'
            }`}
          >
            Open Clubs{clubCount > 0 ? ` (${clubCount})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'editions'}
            onClick={() => setTab('editions')}
            className={`min-h-[38px] rounded-xl px-3 text-xs font-semibold cursor-pointer ${
              tab === 'editions'
                ? 'bg-stone-900 text-white'
                : 'text-stone-700 hover:bg-stone-100'
            }`}
          >
            Commentary Tracks{editionCount > 0 ? ` (${editionCount})` : ''}
          </button>
        </div>

        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {error}
          </p>
        )}

        {safetyNotice && (
          <p aria-live="polite" className="rounded-xl bg-stone-100 px-3 py-2 text-xs text-stone-700">
            {safetyNotice}
          </p>
        )}

        {loading ? (
          <p className="py-8 text-center text-xs text-stone-500">Searching Discover…</p>
        ) : tab === 'clubs' ? (
          visibleClubs.length === 0 ? (
            <p className="py-8 text-center text-xs text-stone-500">
              No open book clubs match this search yet.
            </p>
          ) : (
            <div className="space-y-3">
              {visibleClubs.map((club) => {
                const full = club.member_count >= club.max_members;
                const isOwnHost = Boolean(me?.user?.id && club.host_user_id === me.user.id);
                return (
                  <div
                    key={club.id}
                    className="space-y-2 rounded-2xl border border-stone-200 bg-white p-3.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="min-w-0 truncate text-sm font-semibold text-stone-900">
                        {club.title}
                      </p>
                      <div className="flex shrink-0 items-center gap-1">
                        {club.category && (
                          <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-900">
                            {club.category}
                          </span>
                        )}
                        {!isOwnHost && (
                          <SafetyMenu
                            label="Club safety actions"
                            items={[
                              {
                                label: 'Report',
                                onSelect: () =>
                                  setReportTarget({
                                    kind: 'group',
                                    id: club.id,
                                    groupId: club.id,
                                    label: `Open club “${club.title}” hosted by ${club.host_name}`,
                                  }),
                              },
                              ...(club.host_user_id
                                ? [
                                    {
                                      label: 'Block host',
                                      tone: 'danger' as const,
                                      onSelect: () =>
                                        void blockHost(club.host_user_id!, club.host_name),
                                    },
                                  ]
                                : []),
                            ]}
                          />
                        )}
                      </div>
                    </div>
                    {club.description && (
                      <p className="text-xs leading-relaxed text-stone-600">
                        {club.description}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-stone-500">
                      <span className="font-medium text-stone-700">
                        {club.member_count} / {club.max_members} seats
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>Hosted by {club.host_name}</span>
                      <span aria-hidden="true">·</span>
                      <span className="uppercase tracking-wide">
                        {club.mode === 'author_beta' ? 'Author beta' : 'Book Club'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => joinClub(club)}
                      className="min-h-[38px] w-full rounded-xl bg-amber-700 px-3 text-xs font-semibold text-white hover:bg-amber-800 active:scale-[0.99] cursor-pointer"
                    >
                      {full ? 'Join Club · full' : 'Join Club'}
                    </button>
                  </div>
                );
              })}
            </div>
          )
        ) : catalog.editions.length === 0 ? (
          <p className="py-8 text-center text-xs text-stone-500">
            No commentary tracks match this search yet.
          </p>
        ) : (
          <div className="space-y-3">
            {catalog.editions.map((edition) => (
              <div
                key={edition.id}
                className={
                  edition.id === initialEditionId
                    ? 'rounded-2xl ring-2 ring-amber-500'
                    : undefined
                }
              >
                <EditionCard
                  edition={edition}
                  documents={documents}
                  me={me}
                  onNeedSignIn={onNeedSignIn}
                  onAttached={onAttached}
                  onPurchased={onPurchased}
                  showCategory
                  menu={
                    <SafetyMenu
                      label="Track safety actions"
                      items={[
                        {
                          label: 'Report',
                          onSelect: () =>
                            setReportTarget({
                              kind: 'edition',
                              id: edition.id,
                              label: `Commentary track “${edition.edition_title}” by ${edition.creator_name}`,
                            }),
                        },
                      ]}
                    />
                  }
                />
              </div>
            ))}
          </div>
        )}

        <ReportSheet
          open={Boolean(reportTarget)}
          target={reportTarget}
          onClose={() => setReportTarget(null)}
          onNeedSignIn={onNeedSignIn}
        />
      </div>
    </BottomSheet>
  );
}
