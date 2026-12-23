/**
 * What someone who is not signed in may do. The server answers with it, and so does the
 * Cloudflare Worker, which can then leave the server asleep.
 */
export const GUEST_ENTITLEMENTS = {
  tier: 'guest' as const,
  pro_expires_at: null,
  max_hosted_circles: 0,
  max_circle_members: 0,
  max_voice_memos_per_circle: 0,
};

export const SESSION_COOKIE = 'marge_session';
