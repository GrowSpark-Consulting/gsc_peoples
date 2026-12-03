import type { Env } from '../../config/env';
import type { AiProvider } from './providers/ai-provider';
import { createGroqProvider } from './providers/groq.provider';

/**
 * The providers the API can use, keyed by AI_PROVIDER. Each entry names the external processor as users see it in
 * the privacy notice. Adding a private provider (e.g. Ollama) means: a new key here, a provider implementation behind
 * `AiProvider`, and its settings in config/env.ts. The AI service and the web app do not change.
 */
export const AI_PROVIDERS = {
  groq: { displayName: 'Groq' },
} as const satisfies Record<Env['AI_PROVIDER'], { displayName: string }>;

/** Runtime AI settings, resolved once from the validated environment (config/env.ts). */
export interface AiConfig {
  enabled: boolean;
  /** AI_PROVIDER key (machine name). Known even when AI is off, so the notice can say who would process messages. */
  providerKey: string;
  /** Who processes the messages, as shown to users in the privacy notice. */
  providerDisplayName: string;
  model: string;
  maxOutputTokens: number;
  timeoutMs: number;
  dailyUserLimit: number;
  dailyCompanyLimit: number;
  ratePerMinute: number;
  writeRatePerMinute: number;
  /** Days after the last message when the retention job deletes a conversation; null = kept until the user deletes it. */
  retentionDays: number | null;
  /** AI_HR_TOOLS_ENABLED: offer the permission-checked HR data tools to the model. */
  hrToolsEnabled: boolean;
  /** AI_MIN_GROUP_SIZE: small-group suppression threshold for tool results sent to the provider. */
  minGroupSize: number;
}

export function aiConfigFromEnv(env: Env): AiConfig {
  return {
    enabled: env.AI_ENABLED,
    providerKey: env.AI_PROVIDER,
    providerDisplayName: AI_PROVIDERS[env.AI_PROVIDER].displayName,
    model: env.GROQ_MODEL,
    maxOutputTokens: env.AI_MAX_OUTPUT_TOKENS,
    timeoutMs: env.AI_REQUEST_TIMEOUT_MS,
    dailyUserLimit: env.AI_DAILY_USER_LIMIT,
    dailyCompanyLimit: env.AI_DAILY_COMPANY_LIMIT,
    ratePerMinute: env.AI_RATE_LIMIT_PER_MINUTE,
    writeRatePerMinute: env.AI_WRITE_RATE_LIMIT_PER_MINUTE,
    retentionDays: env.AI_CONVERSATION_RETENTION_DAYS ?? null,
    hrToolsEnabled: env.AI_HR_TOOLS_ENABLED,
    minGroupSize: env.AI_MIN_GROUP_SIZE,
  };
}

/** The configured provider, or null when AI is off (the chat endpoint then answers 503 AI_DISABLED). */
export function createAiProviderFromEnv(env: Env): AiProvider | null {
  if (!env.AI_ENABLED) return null;
  switch (env.AI_PROVIDER) {
    case 'groq':
      if (!env.GROQ_API_KEY) return null; // unreachable in practice: config/env.ts refuses to start without it
      return createGroqProvider({
        apiKey: env.GROQ_API_KEY,
        model: env.GROQ_MODEL,
        baseUrl: env.GROQ_BASE_URL,
        timeoutMs: env.AI_REQUEST_TIMEOUT_MS,
      });
  }
}
