/**
 * @mention parsing for Circle notes and Chapter Lounge messages.
 *
 * Mentions are plain `@handle` tokens. A token is only a mention when it is
 * not part of an email address (`ada@example.com` never mentions `example`).
 */

export interface MentionCandidate {
  user_id: string;
  display_name?: string | null;
}

/** Token body: starts and ends with a word character, dots/hyphens allowed inside. */
const MENTION_TOKEN =
  /(^|[^A-Za-z0-9_.%+-])@([A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)/g;

/**
 * Unique mention handles in first-seen casing. Deduplication is
 * case-insensitive, so `@Ada @ada` yields one entry.
 */
export function extractMentions(text: string): string[] {
  if (typeof text !== 'string' || !text) return [];
  const seen = new Set<string>();
  const mentions: string[] = [];
  MENTION_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_TOKEN.exec(text)) !== null) {
    const handle = match[2];
    const key = handle.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    mentions.push(handle);
  }
  return mentions;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Circle members mentioned in `text`, matched case-insensitively on either the
 * member's first name (`@ada` matches "Ada Lovelace") or their full name
 * (`@Ada Lovelace`). Each member is returned at most once, in member order.
 */
export function matchMentionedMembers<T extends MentionCandidate>(
  text: string,
  members: readonly T[]
): T[] {
  if (typeof text !== 'string' || !text || !Array.isArray(members) || members.length === 0) {
    return [];
  }
  const handles = new Set(extractMentions(text).map((handle) => handle.toLowerCase()));
  const lowerText = text.toLowerCase();
  const seen = new Set<string>();
  const matched: T[] = [];

  for (const member of members) {
    if (!member || typeof member.user_id !== 'string' || !member.user_id) continue;
    if (seen.has(member.user_id)) continue;
    const name =
      typeof member.display_name === 'string' ? member.display_name.trim() : '';
    if (!name) continue;

    const lowerName = name.toLowerCase();
    const firstWord = lowerName.split(/\s+/)[0];
    let isMatch = handles.has(firstWord) || handles.has(lowerName);

    if (!isMatch && lowerName.includes(' ')) {
      // `@Ada Lovelace` is a single mention even though the token regex only
      // captures its first word.
      const fullName = new RegExp(
        `(^|[^A-Za-z0-9_.%+-])@${escapeRegExp(lowerName)}(?![A-Za-z0-9_])`,
        'i'
      );
      isMatch = fullName.test(lowerText);
    }

    if (isMatch) {
      seen.add(member.user_id);
      matched.push(member);
    }
  }
  return matched;
}
