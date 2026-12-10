import { useEffect, useMemo, useRef, useState } from 'react';
import {
  defaultProfileColor,
  deleteGroupMessage,
  getClientUserId,
  getProfile,
  type GroupMessage,
  type Roster,
  type SocketStatus,
  listGroupMessages,
  postGroupMessage,
} from '../workers/syncClient';
import {
  ReportSheet,
  SafetyMenu,
  blockReader,
  useBlockedUsers,
  type ReportTarget,
} from './SafetyActions';

export interface LoungeChapter {
  index: number;
  title: string;
}

interface ChapterLoungeSheetProps {
  groupId: string;
  /** The reader's current chapter; everything after it is spoiler-locked. */
  chapterIndex: number;
  chapters?: LoungeChapter[];
  viewerUserId?: string;
  isHost?: boolean;
  isGuest?: boolean;
  roster?: Roster;
  /** The most recent LOUNGE_MESSAGE frame from the group socket. */
  lastLoungeMessage?: GroupMessage | null;
  connectionStatus?: SocketStatus;
  onRequireAuth?: (reason?: string) => void;
}

const MAX_MESSAGE_LENGTH = 2000;

const MENTION_DISPLAY =
  /(^|[^A-Za-z0-9_.%+-])(@[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)/g;

export interface MentionSegment {
  text: string;
  mention: boolean;
}

/** Split a message body into plain and @mention segments for highlighted rendering. */
export function splitMentionSegments(body: string): MentionSegment[] {
  if (!body) return [];
  const segments: MentionSegment[] = [];
  let cursor = 0;
  MENTION_DISPLAY.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_DISPLAY.exec(body)) !== null) {
    const start = match.index + match[1].length;
    if (start > cursor) segments.push({ text: body.slice(cursor, start), mention: false });
    segments.push({ text: match[2], mention: true });
    cursor = start + match[2].length;
  }
  if (cursor < body.length) segments.push({ text: body.slice(cursor), mention: false });
  return segments;
}

/** Compact relative time: "just now", "5m ago", "3h ago", "2d ago", then a date. */
export function relativeTime(ms: number, now = Date.now()): string {
  const diff = Math.max(0, now - ms);
  if (diff < 45_000) return 'just now';
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(diff / 3_600_000);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(diff / 86_400_000);
  if (days < 7) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}

function sortMessages(messages: GroupMessage[]): GroupMessage[] {
  return [...messages].sort(
    (a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id)
  );
}

function mergeMessage(messages: GroupMessage[], incoming: GroupMessage): GroupMessage[] {
  if (messages.some((message) => message.id === incoming.id)) return messages;
  return sortMessages([...messages, incoming]);
}

interface MemberPill {
  user_id: string;
  name: string;
  color: string;
}

const CARD_STYLE = {
  backgroundColor: 'var(--reader-surface)',
  borderColor: 'var(--reader-border)',
  color: 'var(--reader-text)',
} as const;
const MUTED_STYLE = { color: 'var(--reader-muted)' } as const;

/** Spoiler-gated Chapter Lounge: one room per chapter, live over the Circle socket. */
export function ChapterLoungeSheet({
  groupId,
  chapterIndex,
  chapters = [],
  viewerUserId,
  isHost = false,
  isGuest = false,
  roster = {},
  lastLoungeMessage = null,
  connectionStatus = 'offline',
  onRequireAuth,
}: ChapterLoungeSheetProps) {
  const authorId = viewerUserId || getClientUserId();
  const [selectedChapter, setSelectedChapter] = useState(chapterIndex);
  const [messages, setMessages] = useState<GroupMessage[]>([]);
  const [lockedCounts, setLockedCounts] = useState<Record<number, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [reportTarget, setReportTarget] = useState<ReportTarget | null>(null);
  const [safetyNotice, setSafetyNotice] = useState<string | null>(null);
  const { blockedSet } = useBlockedUsers();
  const loadedKeyRef = useRef<string>('');

  // Follow the chapter the reader opened the sheet from, and reset on Circle switch.
  useEffect(() => {
    setSelectedChapter(chapterIndex);
    setMessages([]);
    setLockedCounts({});
    setError(null);
  }, [chapterIndex, groupId]);

  useEffect(() => {
    let active = true;
    const key = `${groupId}:${selectedChapter}`;
    loadedKeyRef.current = key;
    setLoading(true);
    setError(null);
    setMessages([]);
    listGroupMessages(groupId, { chapter: selectedChapter })
      .then((result) => {
        if (!active || loadedKeyRef.current !== key) return;
        setMessages(sortMessages(result.messages));
        setLockedCounts(result.locked_chapter_counts ?? {});
      })
      .catch((err: unknown) => {
        if (!active) return;
        setMessages([]);
        setError(
          err instanceof Error ? err.message : 'The Chapter Lounge is unavailable'
        );
      })
      .finally(() => {
        if (active && loadedKeyRef.current === key) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [groupId, selectedChapter]);

  // Live message from another reader in the chapter currently open.
  useEffect(() => {
    if (!lastLoungeMessage) return;
    if (lastLoungeMessage.group_id !== groupId) return;
    if (lastLoungeMessage.chapter_index !== selectedChapter) return;
    setMessages((prev) => mergeMessage(prev, lastLoungeMessage));
  }, [lastLoungeMessage, groupId, selectedChapter]);

  const unlockedChapters = useMemo<LoungeChapter[]>(() => {
    const fromDoc = new Map<number, string>();
    for (const chapter of chapters) {
      if (chapter.index <= chapterIndex) fromDoc.set(chapter.index, chapter.title);
    }
    for (let index = 0; index <= chapterIndex; index += 1) {
      if (!fromDoc.has(index)) fromDoc.set(index, `Chapter ${index + 1}`);
    }
    return [...fromDoc.entries()]
      .map(([index, title]) => ({ index, title }))
      .sort((a, b) => a.index - b.index);
  }, [chapters, chapterIndex]);

  const lockedChapters = useMemo(
    () =>
      Object.entries(lockedCounts)
        .map(([chapter, count]) => ({ chapter: Number(chapter), count: Number(count) }))
        .filter((item) => item.chapter > chapterIndex && item.count > 0)
        .sort((a, b) => a.chapter - b.chapter),
    [lockedCounts, chapterIndex]
  );

  const visibleMessages = useMemo(
    () => messages.filter((message) => !blockedSet.has(message.author_id)),
    [messages, blockedSet]
  );

  const members = useMemo<MemberPill[]>(() => {
    const byId = new Map<string, MemberPill>();
    for (const [userId, entry] of Object.entries(roster)) {
      const name = entry?.display_name?.trim();
      if (!name || userId === authorId || blockedSet.has(userId)) continue;
      byId.set(userId, {
        user_id: userId,
        name,
        color: entry.color || defaultProfileColor(userId),
      });
    }
    for (const message of visibleMessages) {
      if (!message.author_id || message.author_id === authorId) continue;
      if (byId.has(message.author_id)) continue;
      const name = message.author_name?.trim();
      if (!name) continue;
      byId.set(message.author_id, {
        user_id: message.author_id,
        name,
        color: message.author_color || defaultProfileColor(message.author_id),
      });
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [roster, visibleMessages, authorId, blockedSet]);

  const mentionQuery = useMemo(() => {
    const match = draft.match(/(?:^|\s)@([A-Za-z0-9_.-]*)$/);
    return match ? match[1].toLowerCase() : null;
  }, [draft]);

  const mentionPills = useMemo(() => {
    const query = mentionQuery;
    const filtered = query
      ? members.filter((member) => {
          const first = member.name.split(/\s+/)[0].toLowerCase();
          return first.startsWith(query) || member.name.toLowerCase().startsWith(query);
        })
      : members;
    return filtered.slice(0, 6);
  }, [members, mentionQuery]);

  function insertMention(name: string) {
    const first = name.trim().split(/\s+/)[0];
    if (!first) return;
    setDraft((prev) => {
      const match = prev.match(/(^|\s)@([A-Za-z0-9_.-]*)$/);
      if (match) {
        const prefix = match[1] ?? '';
        return `${prev.slice(0, match.index)}${prefix}@${first} `;
      }
      const spacer = prev && !/\s$/.test(prev) ? ' ' : '';
      return `${prev}${spacer}@${first} `;
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isGuest) {
      onRequireAuth?.('Sign in free to post in the Chapter Lounge.');
      return;
    }
    const body = draft.trim();
    if (!body || sending) return;
    setSending(true);
    setError(null);
    try {
      const profile = getProfile();
      const created = await postGroupMessage(groupId, {
        chapter_index: selectedChapter,
        body,
        author_id: authorId,
        author_name: profile?.display_name ?? roster[authorId]?.display_name ?? null,
        author_color: profile?.color ?? roster[authorId]?.color ?? null,
      });
      setMessages((prev) => mergeMessage(prev, created));
      setDraft('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not post your message');
    } finally {
      setSending(false);
    }
  }

  async function handleDelete(messageId: string) {
    if (deletingId) return;
    setDeletingId(messageId);
    setError(null);
    try {
      await deleteGroupMessage(groupId, messageId);
      setMessages((prev) => prev.filter((message) => message.id !== messageId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete this message');
    } finally {
      setDeletingId(null);
    }
  }

  async function handleBlock(userId: string, name: string) {
    setSafetyNotice(null);
    try {
      await blockReader(userId);
      setMessages((prev) => prev.filter((message) => message.author_id !== userId));
      setSafetyNotice(`Blocked ${name}. Their Lounge messages are now hidden.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not block this reader');
    }
  }

  return (
    <div className="space-y-3">
      <section className="space-y-2.5 rounded-2xl border p-3.5" style={CARD_STYLE}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
            Chapter {selectedChapter + 1} Lounge
          </h3>
          <span className="text-[11px]" style={MUTED_STYLE}>
            {connectionStatus}
          </span>
        </div>
        <select
          aria-label="Lounge chapter"
          value={selectedChapter}
          onChange={(e) => setSelectedChapter(Number(e.target.value))}
          className="min-h-[40px] w-full rounded-xl border px-2 text-sm"
          style={{ borderColor: 'var(--reader-border)', color: 'var(--reader-text)' }}
        >
          {unlockedChapters.map((chapter) => (
            <option key={chapter.index} value={chapter.index}>
              Ch. {chapter.index + 1}: {chapter.title}
            </option>
          ))}
        </select>
        {lockedChapters.length > 0 && (
          <ul className="space-y-1.5" aria-label="Spoiler-locked chapters">
            {lockedChapters.map((item) => (
              <li key={item.chapter}>
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  className="min-h-[38px] w-full rounded-xl border border-dashed px-3 text-left text-xs opacity-80"
                  style={{ borderColor: 'var(--reader-border)', color: 'var(--reader-muted)' }}
                >
                  🔒 Ch. {item.chapter + 1} ({item.count}{' '}
                  {item.count === 1 ? 'message' : 'messages'} — keep reading to unlock)
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {error}
        </div>
      )}

      {safetyNotice && (
        <p aria-live="polite" className="text-[11px]" style={MUTED_STYLE}>
          {safetyNotice}
        </p>
      )}

      <section className="space-y-3 rounded-2xl border p-3.5" style={CARD_STYLE}>
        {loading ? (
          <p className="text-xs" style={MUTED_STYLE}>
            Opening the Chapter Lounge…
          </p>
        ) : visibleMessages.length === 0 ? (
          <p className="text-xs" style={MUTED_STYLE}>
            No one has posted about Chapter {selectedChapter + 1} yet. Start the conversation.
          </p>
        ) : (
          <ul className="space-y-3" aria-label={`Chapter ${selectedChapter + 1} messages`}>
            {visibleMessages.map((message) => {
              const member = roster[message.author_id];
              const name =
                member?.display_name?.trim() ||
                message.author_name?.trim() ||
                'A reader';
              const color =
                member?.color ||
                message.author_color ||
                defaultProfileColor(message.author_id);
              const canDelete = message.author_id === authorId || isHost;
              return (
                <li key={message.id} className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: color }}
                      />
                      <span className="truncate text-sm font-medium">{name}</span>
                      <span className="text-[11px]" style={MUTED_STYLE}>
                        {relativeTime(message.created_at)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {message.author_id !== authorId && (
                        <SafetyMenu
                          label="Message safety actions"
                          items={[
                            {
                              label: 'Report',
                              onSelect: () =>
                                setReportTarget({
                                  kind: 'message',
                                  id: message.id,
                                  groupId,
                                  label: `“${message.body.slice(0, 90)}”`,
                                }),
                            },
                            {
                              label: 'Block user',
                              tone: 'danger',
                              onSelect: () => void handleBlock(message.author_id, name),
                            },
                          ]}
                        />
                      )}
                      {canDelete && (
                        <button
                          type="button"
                          onClick={() => void handleDelete(message.id)}
                          disabled={deletingId === message.id}
                          aria-label={`Delete message from ${name}`}
                          className="min-h-[28px] rounded-lg px-2 text-[11px] font-medium text-rose-700 disabled:opacity-40 cursor-pointer"
                        >
                          {deletingId === message.id ? 'Deleting…' : 'Delete'}
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed select-text">
                    {splitMentionSegments(message.body).map((segment, index) =>
                      segment.mention ? (
                        <span
                          key={index}
                          className="rounded bg-amber-100 px-0.5 font-medium text-amber-900"
                        >
                          {segment.text}
                        </span>
                      ) : (
                        <span key={index}>{segment.text}</span>
                      )
                    )}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-2 rounded-2xl border p-3.5"
        style={CARD_STYLE}
      >
        <label
          className="text-[11px] font-semibold uppercase tracking-wider"
          style={MUTED_STYLE}
          htmlFor="lounge-compose"
        >
          Post in Ch. {selectedChapter + 1}
        </label>
        <textarea
          id="lounge-compose"
          value={draft}
          onChange={(e) => setDraft(e.target.value.slice(0, MAX_MESSAGE_LENGTH))}
          rows={2}
          maxLength={MAX_MESSAGE_LENGTH}
          placeholder={`Talk about Chapter ${selectedChapter + 1}… use @ to mention a reader`}
          className="w-full resize-none rounded-xl border px-3 py-2 text-sm"
          style={{
            borderColor: 'var(--reader-border)',
            backgroundColor: 'var(--reader-bg)',
            color: 'var(--reader-text)',
          }}
        />
        {mentionPills.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" aria-label="Mention a reader">
            <span className="text-[11px]" style={MUTED_STYLE}>
              Mention:
            </span>
            {mentionPills.map((member) => (
              <button
                key={member.user_id}
                type="button"
                onClick={() => insertMention(member.name)}
                className="inline-flex min-h-[30px] items-center gap-1 rounded-full border px-2 text-[11px] font-medium cursor-pointer"
                style={{ borderColor: 'var(--reader-border)' }}
              >
                <span
                  aria-hidden="true"
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: member.color }}
                />
                {member.name.split(/\s+/)[0]}
              </button>
            ))}
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] tabular-nums" style={MUTED_STYLE}>
            {draft.length}/{MAX_MESSAGE_LENGTH}
          </span>
          <button
            type="submit"
            disabled={!draft.trim() || sending}
            className="min-h-[40px] rounded-xl bg-amber-700 px-4 text-xs font-semibold text-white disabled:opacity-40 cursor-pointer"
          >
            {sending ? 'Posting…' : 'Post'}
          </button>
        </div>
      </form>

      <ReportSheet
        open={Boolean(reportTarget)}
        target={reportTarget}
        onClose={() => setReportTarget(null)}
        onNeedSignIn={onRequireAuth}
      />
    </div>
  );
}
