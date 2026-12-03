import { existsSync } from 'node:fs';
import path from 'node:path';
import { config as loadEnv } from 'dotenv';
import { z } from 'zod';

// Repo-level .env is the single source of configuration. Real env vars win (dotenv never overrides them).
// The root is located from this module, never from process.cwd(): `src/config` (tsx, tests) sits four levels
// below it, the tsup bundle `dist/` three. Only a directory holding pnpm-workspace.yaml counts as the root, so a
// stray .env above the repository can never be picked up.
const repoRoot = ['../../../..', '../../..']
  .map((up) => path.resolve(import.meta.dirname, up))
  .find((dir) => existsSync(path.join(dir, 'pnpm-workspace.yaml')));
if (repoRoot) loadEnv({ path: path.join(repoRoot, '.env'), quiet: true });

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());
const optionalUrl = z.preprocess(emptyToUndefined, z.url().optional());

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    /** Render (and most PaaS) inject PORT; API_PORT stays the local override. Resolved in parseEnv. */
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    /** Bind address. 0.0.0.0 is required inside containers/PaaS. */
    HOST: z.preprocess(emptyToUndefined, z.string().default('0.0.0.0')),
    /** Number of reverse-proxy hops to trust for req.ip / secure detection (Render = 1). 0 disables. */
    TRUST_PROXY_HOPS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(5).optional()),
    /** Optional cookie Domain (e.g. .example.com) so app.* and api.* share the session cookies. Host-only when unset. */
    COOKIE_DOMAIN: optionalString,
    /** Directory for uploaded documents (default ./storage/documents under the API working directory). */
    DOCUMENTS_STORAGE_DIR: optionalString,
    /**
     * Where document bytes live. `local` = disk under DOCUMENTS_STORAGE_DIR (development and tests only,
     * rejected in production). `supabase` = a PRIVATE Supabase Storage bucket reached server-side only.
     */
    DOCUMENT_STORAGE_DRIVER: z.preprocess(emptyToUndefined, z.enum(['local', 'supabase']).default('local')),
    /** Storage API base, e.g. https://<project-ref>.supabase.co (required when DOCUMENT_STORAGE_DRIVER=supabase). */
    SUPABASE_STORAGE_URL: optionalUrl,
    /** Server-side service key. Never sent to the browser, never logged. Required for the supabase driver. */
    SUPABASE_STORAGE_SERVICE_KEY: optionalString,
    /** Private bucket name. The bucket must be created as non-public (see docs/development/next-sprint-report.md). */
    SUPABASE_STORAGE_BUCKET: z.preprocess(emptyToUndefined, z.string().min(3).max(63).default('hr-documents')),
    /**
     * Government ID images: a DEDICATED private bucket, separate from SUPABASE_STORAGE_BUCKET. Create it as
     * non-public in Supabase before enabling the feature; the API never creates or reconfigures buckets.
     */
    SUPABASE_IDENTITY_BUCKET: z.preprocess(emptyToUndefined, z.string().min(3).max(63).default('hr-identity-documents')),
    /** Local-driver directory for government ID images (default ./storage/identity-documents). */
    IDENTITY_DOCUMENTS_STORAGE_DIR: optionalString,
    /**
     * 32-byte key, base64, that encrypts government ID numbers at rest (AES-256-GCM). Secret: keep it in the
     * hosting provider's environment secrets, never in the repository, never in the web app. When unset, the
     * identity-document endpoints answer 503 and the rest of the API works normally.
     * Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
     */
    IDENTITY_DOC_ENCRYPTION_KEY: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .refine((v) => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, 'base64').length === 32, 'IDENTITY_DOC_ENCRYPTION_KEY must be 32 bytes, base64 encoded')
        .optional(),
    ),
    /** Version tag written with each ciphertext, so a future key rotation can tell old and new apart. */
    IDENTITY_DOC_ENCRYPTION_KEY_VERSION: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(999).default(1)),
    /** HMAC secret for the local driver's 60-second download links (development only; random per process when unset). */
    DOCUMENTS_LOCAL_SIGNING_SECRET: optionalString,
    /** Requests per minute and client IP for the whole API (the health check is exempt). Disabled when NODE_ENV=test. */
    RATE_LIMIT_PER_MINUTE: z.preprocess(emptyToUndefined, z.coerce.number().int().min(10).max(100_000).default(600)),
    /** Requests per 15 minutes and client IP for login, forgot/reset password and invitation acceptance. */
    AUTH_RATE_LIMIT_PER_15_MIN: z.preprocess(emptyToUndefined, z.coerce.number().int().min(5).max(100_000).default(30)),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:3000')
      .transform((v) =>
        v
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      ),
    /** Internal: true when CORS_ORIGINS was provided (the localhost default must not leak into production). */
    CORS_ORIGINS_EXPLICIT: z.boolean().default(false),
    DATABASE_URL: optionalString,
    /** Connections per API instance. Keep below the pooler's limit for the plan in use. */
    DATABASE_POOL_MAX: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(50).default(10)),
    /** Explicit database target. `local` (default) never reads any SUPABASE_* variable. */
    DB_TARGET: z.preprocess(emptyToUndefined, z.enum(['local', 'supabase']).default('local')),
    /** Runtime URL for the hr_app role through the Supabase Session Pooler (used only when DB_TARGET=supabase). */
    SUPABASE_DATABASE_URL: optionalString,
    /** Migration URL for hr_migrator (Prisma CLI only, never read by the running API). */
    SUPABASE_DIRECT_URL: optionalString,
    /** Path to the Supabase CA certificate; verified TLS is mandatory for the supabase target. */
    SUPABASE_CA_CERT_PATH: optionalString,
    REDIS_URL: optionalUrl,
    /**
     * Outbound email (invitations and password resets only). `smtp` sends through any SMTP provider.
     * `disabled` runs without email: invitations answer 503 and reset requests send nothing.
     * Production must choose explicitly, so a deployment can never silently drop invitation links.
     */
    MAIL_DRIVER: z.preprocess(emptyToUndefined, z.enum(['disabled', 'smtp', 'resend', 'brevo']).optional()),
    /** API key when MAIL_DRIVER is `resend` or `brevo` (HTTPS port 443, works on Render Free tier). */
    MAIL_API_KEY: optionalString,
    SMTP_HOST: optionalString,
    SMTP_PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(65535).default(587)),
    /** true = TLS from the first byte (port 465); false = STARTTLS (required in production). */
    SMTP_SECURE: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false')).transform((v) => v === 'true'),
    SMTP_USER: optionalString,
    SMTP_PASSWORD: optionalString,
    /** Sender, e.g. "GSC Peoples <no-reply@example.com>" on a verified domain. */
    MAIL_FROM: optionalString,
    /** Origin of the web app, used to build the links inside emails, e.g. https://app.example.com */
    WEB_APP_URL: optionalUrl,
    /**
     * development: local dev bearer adapter (never production).
     * session:     first-party email/password with httpOnly cookie sessions (bearer tokens are rejected).
     * sso:         Central Authentication bearer tokens (JWKS) in addition to cookie sessions.
     */
    AUTH_MODE: z.enum(['development', 'session', 'sso']).default('development'),
    CENTRAL_AUTH_BASE_URL: optionalUrl,
    CENTRAL_AUTH_JWKS_URL: optionalUrl,
    CENTRAL_AUTH_ISSUER: optionalString,
    CENTRAL_AUTH_AUDIENCE: optionalString,
    DEV_AUTH_COMPANY_ID: z.string().min(1).default('dev-company'),
    /**
     * AI assistant (AI PRD section 3.3). Off by default: with AI_ENABLED=false the chat endpoint answers 503
     * AI_DISABLED while history, deletion and the rest of the API keep working. Turning it on requires GROQ_API_KEY.
     */
    AI_ENABLED: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false')).transform((v) => v === 'true'),
    /**
     * Which model provider serves the assistant. Only `groq` exists today; a private provider (e.g. Ollama) is added
     * as a new value plus a provider implementation, without changing the AI service. Part of the privacy-notice
     * version: changing it makes every user acknowledge the notice again.
     */
    AI_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['groq']).default('groq')),
    /**
     * HR data tools (AI Sprint 3). Off by default. When on, the assistant may call server-side, permission-checked
     * tools and AGGREGATE HR figures within the caller's own access (counts, department and leave-type names, the
     * caller's own balances) are sent to the provider. Employee names and contact details never are. Part of the
     * privacy-notice version: switching it re-asks every user. Requires company approval of external processing.
     */
    AI_HR_TOOLS_ENABLED: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false')).transform((v) => v === 'true'),
    /**
     * Smallest group the HR tools describe to the provider (k). Sensitive counts below it (for example 1 absent in a
     * department) are suppressed before they leave the server; the user still sees exact figures under the answer.
     * Server configuration only: the model cannot change it. 2-100, default 5.
     */
    AI_MIN_GROUP_SIZE: z.preprocess(emptyToUndefined, z.coerce.number().int().min(2).max(100).default(5)),
    /**
     * Days after a conversation's last message when the retention job (dist/purge-ai-conversations.js) deletes it.
     * Empty = no automatic deletion (conversations are kept until the user deletes them). Shown in the privacy
     * notice and part of its version. Set it ONLY once that job is actually scheduled: the notice promises it.
     */
    AI_CONVERSATION_RETENTION_DAYS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(3650).optional()),
    /** Groq API key. SECRET: server-side only (hosting env secrets), never in the web app, never logged. */
    GROQ_API_KEY: optionalString,
    /** Groq model id (AI PRD: openai/gpt-oss-20b). */
    GROQ_MODEL: z.preprocess(emptyToUndefined, z.string().min(1).max(100).default('openai/gpt-oss-20b')),
    /** OpenAI-compatible Groq endpoint. Must be https outside development and tests. */
    GROQ_BASE_URL: z.preprocess(emptyToUndefined, z.url().default('https://api.groq.com/openai/v1')),
    /** Upper bound on generated tokens per answer (reasoning included). */
    AI_MAX_OUTPUT_TOKENS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(64).max(8192).default(1500)),
    /** Whole-request deadline for one provider call, retries included. */
    AI_REQUEST_TIMEOUT_MS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1000).max(120_000).default(20_000)),
    /** Chat requests per user per UTC day (product budget, not a Groq limit). 0 blocks everyone. */
    AI_DAILY_USER_LIMIT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(100_000).default(30)),
    /** Chat requests per company per UTC day. */
    AI_DAILY_COMPANY_LIMIT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(1_000_000).default(200)),
    /** Chat requests per user per minute (burst limit on top of the daily allowance). */
    AI_RATE_LIMIT_PER_MINUTE: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(1000).default(10)),
    /** Other AI writes (feedback, notice, conversation delete) per user per minute. */
    AI_WRITE_RATE_LIMIT_PER_MINUTE: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(10_000).default(60)),
    /** Explicit opt-in for the local development token adapter. Never allowed in production. */
    DEV_AUTH_ENABLED: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false')).transform((v) => v === 'true'),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.DEV_AUTH_ENABLED) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEV_AUTH_ENABLED'],
        message: 'DEV_AUTH_ENABLED is not allowed when NODE_ENV=production',
      });
    }
    if (env.AUTH_MODE === 'sso' && (!env.CENTRAL_AUTH_JWKS_URL || !env.CENTRAL_AUTH_ISSUER || !env.CENTRAL_AUTH_AUDIENCE)) {
      ctx.addIssue({
        code: 'custom',
        path: ['CENTRAL_AUTH_JWKS_URL'],
        message: 'SSO mode requires CENTRAL_AUTH_JWKS_URL, CENTRAL_AUTH_ISSUER and CENTRAL_AUTH_AUDIENCE',
      });
    }
    if (env.NODE_ENV === 'production' && env.AUTH_MODE === 'development') {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_MODE'],
        message: 'AUTH_MODE=development is not allowed when NODE_ENV=production; use session or sso',
      });
    }
    if (env.NODE_ENV === 'production' && !env.CORS_ORIGINS_EXPLICIT) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGINS'],
        message: 'CORS_ORIGINS must be set explicitly when NODE_ENV=production',
      });
    }
    if (env.NODE_ENV === 'production' && env.CORS_ORIGINS_EXPLICIT) {
      // Credentialed CORS compares origins exactly: a wildcard, a path or a trailing slash can never work, and a
      // plain-http origin would receive session cookies over an unprotected channel.
      for (const origin of env.CORS_ORIGINS) {
        if (!/^https:\/\/[^\s/*?#]+$/.test(origin)) {
          ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'each CORS origin must be an exact https origin such as https://app.example.com (no wildcard, path or trailing slash)' });
          break;
        }
      }
    }
    if (env.NODE_ENV === 'production' && !env.MAIL_DRIVER) {
      ctx.addIssue({ code: 'custom', path: ['MAIL_DRIVER'], message: 'MAIL_DRIVER must be set when NODE_ENV=production: smtp, or disabled to run without invitation and reset emails' });
    }
    if (env.MAIL_DRIVER === 'smtp') {
      for (const k of ['SMTP_HOST', 'MAIL_FROM', 'WEB_APP_URL'] as const) {
        if (!env[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when MAIL_DRIVER=smtp` });
      }
      if (env.NODE_ENV === 'production' && env.WEB_APP_URL && !env.WEB_APP_URL.startsWith('https://')) {
        ctx.addIssue({ code: 'custom', path: ['WEB_APP_URL'], message: 'WEB_APP_URL must be https when NODE_ENV=production' });
      }
    }
    if (env.MAIL_DRIVER === 'resend' || env.MAIL_DRIVER === 'brevo') {
      for (const k of ['MAIL_API_KEY', 'MAIL_FROM', 'WEB_APP_URL'] as const) {
        if (!env[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when MAIL_DRIVER=${env.MAIL_DRIVER}` });
      }
      if (env.NODE_ENV === 'production' && env.WEB_APP_URL && !env.WEB_APP_URL.startsWith('https://')) {
        ctx.addIssue({ code: 'custom', path: ['WEB_APP_URL'], message: 'WEB_APP_URL must be https when NODE_ENV=production' });
      }
    }
    if (env.DOCUMENT_STORAGE_DRIVER === 'supabase') {
      for (const k of ['SUPABASE_STORAGE_URL', 'SUPABASE_STORAGE_SERVICE_KEY'] as const) {
        if (!env[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when DOCUMENT_STORAGE_DRIVER=supabase` });
      }
    }
    if (env.NODE_ENV === 'production' && env.DOCUMENT_STORAGE_DRIVER !== 'supabase') {
      ctx.addIssue({
        code: 'custom',
        path: ['DOCUMENT_STORAGE_DRIVER'],
        message: 'DOCUMENT_STORAGE_DRIVER=supabase is required when NODE_ENV=production (local disk does not survive a redeploy)',
      });
    }
    if (env.SUPABASE_IDENTITY_BUCKET === env.SUPABASE_STORAGE_BUCKET) {
      ctx.addIssue({ code: 'custom', path: ['SUPABASE_IDENTITY_BUCKET'], message: 'SUPABASE_IDENTITY_BUCKET must be a different bucket from SUPABASE_STORAGE_BUCKET' });
    }
    // With HR data tools one chat makes up to 3 provider calls (2 tool rounds + the answer), each with its own deadline.
    // The worst case must stay inside the web proxy's origin wait (Vercel: 120 s), with margin for the queries.
    if (env.AI_HR_TOOLS_ENABLED && env.AI_REQUEST_TIMEOUT_MS * 3 > 110_000) {
      ctx.addIssue({ code: 'custom', path: ['AI_REQUEST_TIMEOUT_MS'], message: 'AI_REQUEST_TIMEOUT_MS must be at most 36666 when AI_HR_TOOLS_ENABLED=true' });
    }
    if (env.AI_ENABLED && !env.GROQ_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['GROQ_API_KEY'], message: 'GROQ_API_KEY is required when AI_ENABLED=true' });
    }
    if (env.NODE_ENV === 'production' && !env.GROQ_BASE_URL.startsWith('https://')) {
      ctx.addIssue({ code: 'custom', path: ['GROQ_BASE_URL'], message: 'GROQ_BASE_URL must be https when NODE_ENV=production' });
    }
    {
      // The key travels only in the Authorization header: a URL with credentials or a query string would put a
      // secret where proxies and logs record it. The message never echoes the value.
      const u = URL.canParse(env.GROQ_BASE_URL) ? new URL(env.GROQ_BASE_URL) : null;
      if (u && (u.username || u.password || u.search || u.hash)) {
        ctx.addIssue({ code: 'custom', path: ['GROQ_BASE_URL'], message: 'GROQ_BASE_URL must not contain credentials, a query string or a fragment' });
      }
    }
    if (env.DB_TARGET === 'supabase') {
      for (const k of ['SUPABASE_DATABASE_URL', 'SUPABASE_CA_CERT_PATH'] as const) {
        if (!env[k]) {
          ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when DB_TARGET=supabase` });
        }
      }
    } else if (env.NODE_ENV !== 'test' && !env.DATABASE_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'DATABASE_URL is required (dedicated HR database)',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse({
    ...source,
    // Platform-assigned PORT is used only when API_PORT is not set explicitly.
    API_PORT: source.API_PORT?.trim() ? source.API_PORT : source.PORT,
    CORS_ORIGINS_EXPLICIT: typeof source.CORS_ORIGINS === 'string' && source.CORS_ORIGINS.trim() !== '',
  });
  if (!result.success) {
    const lines = result.error.issues.map(
      (i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  const data = result.data;
  // Single resolution point: everything downstream keeps reading `env.DATABASE_URL`.
  // The hosted URL must always target the hr schema, even if the configured URL omits `?schema=hr`
  // (Prisma would otherwise default to `public`).
  if (data.DB_TARGET === 'supabase' && data.SUPABASE_DATABASE_URL) {
    const u = new URL(data.SUPABASE_DATABASE_URL);
    u.searchParams.set('schema', 'hr');
    data.DATABASE_URL = u.toString();
  }
  return data;
}

export const env: Env = parseEnv();
