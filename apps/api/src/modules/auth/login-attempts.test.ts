import { describe, expect, it } from 'vitest';
import { createLoginAttemptLimiter, TOO_MANY_LOGIN_ATTEMPTS } from './login-attempts';

const WINDOW = 15 * 60 * 1000;

function setup() {
  let t = 1_000_000;
  const limiter = createLoginAttemptLimiter({
    perClient: 5,
    perAccount: 20,
    windowMs: WINDOW,
    now: () => t,
  });
  return { limiter, advance: (ms: number) => (t += ms) };
}

const tooMany = (fn: () => unknown) => expect(fn).toThrow(TOO_MANY_LOGIN_ATTEMPTS);

describe('login attempt limiter', () => {
  it('allows 5 failed attempts per client IP + email, then refuses', () => {
    const { limiter } = setup();
    for (let i = 0; i < 5; i++) limiter.reserve('198.51.100.1', 'a@example.com');
    tooMany(() => limiter.reserve('198.51.100.1', 'a@example.com'));
    // Another account from the same client is unaffected.
    expect(() => limiter.reserve('198.51.100.1', 'b@example.com')).not.toThrow();
  });

  it('caps an account at 20 attempts per window even when every attempt comes from a different IP (Vercel egress rotation)', () => {
    const { limiter } = setup();
    for (let i = 0; i < 20; i++) limiter.reserve(`203.0.113.${i}`, 'target@example.com');
    tooMany(() => limiter.reserve('203.0.113.250', 'target@example.com'));
    // Other accounts are unaffected.
    expect(() => limiter.reserve('203.0.113.251', 'other@example.com')).not.toThrow();
  });

  it('a refused attempt reserves nothing: the per-client counter is given back when the account limit refuses', () => {
    const { limiter } = setup();
    for (let i = 0; i < 20; i++) limiter.reserve(`203.0.113.${i}`, 'x@example.com');
    tooMany(() => limiter.reserve('198.51.100.7', 'x@example.com'));
    // That refused attempt did not consume the client's own allowance for another account.
    for (let i = 0; i < 5; i++) limiter.reserve('198.51.100.7', 'y@example.com');
    tooMany(() => limiter.reserve('198.51.100.7', 'y@example.com'));
  });

  it('released attempts (no credential decision, e.g. database outage) are given back on both counters', () => {
    const { limiter } = setup();
    for (let i = 0; i < 30; i++) limiter.reserve(`192.0.2.${i}`, 'outage@example.com')();
    expect(limiter.size()).toBe(0);
    expect(() => limiter.reserve('192.0.2.1', 'outage@example.com')).not.toThrow();
  });

  it('a successful login clears the client and account counters', () => {
    const { limiter } = setup();
    for (let i = 0; i < 4; i++) limiter.reserve('198.51.100.2', 'ok@example.com');
    limiter.clear('198.51.100.2', 'ok@example.com');
    for (let i = 0; i < 5; i++) limiter.reserve('198.51.100.2', 'ok@example.com');
    tooMany(() => limiter.reserve('198.51.100.2', 'ok@example.com'));
  });

  it('a release after clear() or after the window ended is a no-op', () => {
    const { limiter, advance } = setup();
    const release = limiter.reserve('198.51.100.3', 'late@example.com');
    limiter.clear('198.51.100.3', 'late@example.com');
    release();
    expect(limiter.size()).toBe(0);
    for (let i = 0; i < 5; i++) limiter.reserve('198.51.100.3', 'late@example.com');
    advance(WINDOW + 1);
    expect(() => limiter.reserve('198.51.100.3', 'late@example.com')).not.toThrow();
  });

  it('expired entries are swept, keeping memory bounded', () => {
    const { limiter, advance } = setup();
    for (let i = 0; i < 50; i++) limiter.reserve(`10.0.0.${i}`, `u${i}@example.com`);
    expect(limiter.size()).toBe(100);
    advance(WINDOW + 1);
    limiter.reserve('10.0.1.1', 'fresh@example.com');
    expect(limiter.size()).toBe(2);
  });
});
