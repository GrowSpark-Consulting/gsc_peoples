import { UnauthorizedError } from '../../shared/errors';

/**
 * Failed-login limiter (PRD section 5). Two counters are reserved for every attempt:
 *
 *   per client  - client IP + normalized email, `perClient` attempts per window (PRD: 5 per 15 minutes).
 *   per account - normalized email alone, `perAccount` attempts per window, whatever the client IP.
 *
 * The per-account ceiling exists because the client IP is not a stable identity in production: browser requests reach
 * the API through the Vercel rewrite, so `req.ip` is one of Vercel's rotating egress addresses. Keyed on IP + email
 * alone, every new egress address would grant a fresh allowance and a single account could be guessed without a
 * practical limit. The account counter is higher than the per-client one, so a user locked out on one network is not
 * also locked out everywhere after a handful of typos.
 *
 * Only a credential decision counts. An attempt is reserved synchronously before any database work, so concurrent
 * requests cannot all slip past the limit while their password checks are in flight. The caller keeps the reservation
 * when the credentials were wrong, clears the counters when they were right, and gives the reservation back when the
 * request ended without a credential decision (database unavailable, timeout, any other server error): an outage must
 * not lock out legitimate users who retry.
 *
 * Process-local: one API instance is the supported topology (see docs/deployment/render-backend-setup.md).
 */
export interface LoginAttemptLimiterOptions {
  perClient: number;
  perAccount: number;
  windowMs: number;
  now?: () => number;
}

type Entry = { count: number; resetAt: number };

export const TOO_MANY_LOGIN_ATTEMPTS = 'Too many login attempts. Try again later.';

export function createLoginAttemptLimiter(o: LoginAttemptLimiterOptions) {
  const entries = new Map<string, Entry>();
  const now = o.now ?? Date.now;
  let lastSweep = now();

  function sweep(t: number) {
    if (t - lastSweep <= o.windowMs) return;
    for (const [k, v] of entries) if (v.resetAt <= t) entries.delete(k);
    lastSweep = t;
  }

  /** Reserves one attempt on `key`, or returns undefined when its limit is reached. */
  function take(key: string, max: number, t: number): (() => void) | undefined {
    let entry = entries.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + o.windowMs };
      entries.set(key, entry);
    }
    if (entry.count >= max) return undefined;
    entry.count += 1;
    const reserved = entry;
    return () => {
      // Only the window this attempt was counted in; a success (clear) or a new window makes this a no-op.
      if (entries.get(key) !== reserved || reserved.count === 0) return;
      reserved.count -= 1;
      if (reserved.count === 0) entries.delete(key);
    };
  }

  const keys = (clientIp: string, email: string) => ({
    client: `c:${clientIp}:${email}`,
    account: `a:${email}`,
  });

  return {
    /**
     * Reserves one attempt for this client and account, or throws 401 "Too many login attempts" when either limit
     * is reached (nothing stays reserved in that case). Returns a function that gives the attempt back.
     */
    reserve(clientIp: string, email: string): () => void {
      const t = now();
      sweep(t);
      const k = keys(clientIp, email);
      const releaseClient = take(k.client, o.perClient, t);
      if (!releaseClient) throw new UnauthorizedError(TOO_MANY_LOGIN_ATTEMPTS);
      const releaseAccount = take(k.account, o.perAccount, t);
      if (!releaseAccount) {
        releaseClient();
        throw new UnauthorizedError(TOO_MANY_LOGIN_ATTEMPTS);
      }
      return () => {
        releaseClient();
        releaseAccount();
      };
    },
    /** Correct credentials: both counters start again. */
    clear(clientIp: string, email: string) {
      const k = keys(clientIp, email);
      entries.delete(k.client);
      entries.delete(k.account);
    },
    size: () => entries.size,
  };
}
