import { describe, expect, it } from 'vitest';
import { aiConfigFromEnv, createAiProviderFromEnv } from '../modules/ai/ai.config';
import { parseEnv } from './env';

const dev = { NODE_ENV: 'development', AUTH_MODE: 'session', DATABASE_URL: 'postgresql://u:p@localhost:5432/hr_db?schema=hr' };
const prod = {
  ...dev,
  NODE_ENV: 'production',
  CORS_ORIGINS: 'https://hr.example.com',
  MAIL_DRIVER: 'disabled',
  DOCUMENT_STORAGE_DRIVER: 'supabase',
  SUPABASE_STORAGE_URL: 'https://abc.supabase.co',
  SUPABASE_STORAGE_SERVICE_KEY: 'k',
};
const KEY = 'gsk_unit_test_placeholder';

describe('AI configuration', () => {
  it('is off by default with the PRD defaults, and no provider is created', () => {
    const e = parseEnv(dev);
    expect(aiConfigFromEnv(e)).toEqual({
      enabled: false,
      providerKey: 'groq',
      providerDisplayName: 'Groq',
      model: 'openai/gpt-oss-20b',
      maxOutputTokens: 1500,
      timeoutMs: 20_000,
      dailyUserLimit: 30,
      dailyCompanyLimit: 200,
      ratePerMinute: 10,
      writeRatePerMinute: 60,
      retentionDays: null,
      hrToolsEnabled: false,
      minGroupSize: 5,
    });
    expect(e.GROQ_BASE_URL).toBe('https://api.groq.com/openai/v1');
    expect(createAiProviderFromEnv(e)).toBeNull();
  });

  it('AI_ENABLED=true requires GROQ_API_KEY (named in the error, value never echoed)', () => {
    expect(() => parseEnv({ ...dev, AI_ENABLED: 'true' })).toThrow(/GROQ_API_KEY is required when AI_ENABLED=true/);
    expect(() => parseEnv({ ...dev, AI_ENABLED: 'true', GROQ_API_KEY: '  ' })).toThrow(/GROQ_API_KEY/);
    const e = parseEnv({ ...dev, AI_ENABLED: 'true', GROQ_API_KEY: KEY });
    const provider = createAiProviderFromEnv(e);
    expect(provider).toMatchObject({ name: 'groq', model: 'openai/gpt-oss-20b' });
    expect(JSON.stringify(provider)).not.toContain(KEY); // the key is not a readable property
  });

  it('a key without AI_ENABLED=true keeps AI off', () => {
    expect(createAiProviderFromEnv(parseEnv({ ...dev, GROQ_API_KEY: KEY }))).toBeNull();
    expect(createAiProviderFromEnv(parseEnv({ ...dev, AI_ENABLED: 'false', GROQ_API_KEY: KEY }))).toBeNull();
  });

  it('validates limits, model and endpoint', () => {
    expect(() => parseEnv({ ...dev, AI_MAX_OUTPUT_TOKENS: '10' })).toThrow(/AI_MAX_OUTPUT_TOKENS/);
    expect(() => parseEnv({ ...dev, AI_REQUEST_TIMEOUT_MS: '999999' })).toThrow(/AI_REQUEST_TIMEOUT_MS/);
    expect(() => parseEnv({ ...dev, AI_DAILY_USER_LIMIT: '-1' })).toThrow(/AI_DAILY_USER_LIMIT/);
    expect(() => parseEnv({ ...dev, AI_ENABLED: 'yes' })).toThrow(/AI_ENABLED/);
    expect(() => parseEnv({ ...dev, GROQ_BASE_URL: 'not a url' })).toThrow(/GROQ_BASE_URL/);
    expect(parseEnv({ ...dev, GROQ_MODEL: 'other/model', AI_DAILY_USER_LIMIT: '0' })).toMatchObject({ GROQ_MODEL: 'other/model', AI_DAILY_USER_LIMIT: 0 });
  });

  it('production requires an https provider endpoint', () => {
    expect(() => parseEnv({ ...prod, GROQ_BASE_URL: 'http://api.groq.com/openai/v1' })).toThrow(/GROQ_BASE_URL must be https/);
    expect(parseEnv(prod).AI_ENABLED).toBe(false);
  });
  it('refuses an unknown provider and a provider URL that carries credentials, a query string or a fragment', () => {
    expect(() => parseEnv({ ...dev, AI_PROVIDER: 'openai' })).toThrow(/AI_PROVIDER/);
    for (const url of ['https://user:secret@api.groq.com/openai/v1', 'https://api.groq.com/openai/v1?key=abc', 'https://api.groq.com/openai/v1#x']) {
      let message = '';
      try {
        parseEnv({ ...dev, GROQ_BASE_URL: url });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, url).toMatch(/GROQ_BASE_URL must not contain credentials/);
      expect(message).not.toContain('secret'); // the value is never echoed
    }
  });

  it('retention: empty means no automatic deletion; otherwise 1 to 3650 days', () => {
    expect(aiConfigFromEnv(parseEnv(dev)).retentionDays).toBeNull();
    expect(aiConfigFromEnv(parseEnv({ ...dev, AI_CONVERSATION_RETENTION_DAYS: '90' })).retentionDays).toBe(90);
    expect(() => parseEnv({ ...dev, AI_CONVERSATION_RETENTION_DAYS: '0' })).toThrow(/AI_CONVERSATION_RETENTION_DAYS/);
    expect(() => parseEnv({ ...dev, AI_CONVERSATION_RETENTION_DAYS: '5000' })).toThrow(/AI_CONVERSATION_RETENTION_DAYS/);
  });

  it('minimum group size for HR tool results: default 5, 2 to 100, cannot be switched off', () => {
    expect(aiConfigFromEnv(parseEnv({ ...dev, AI_MIN_GROUP_SIZE: '10' })).minGroupSize).toBe(10);
    for (const bad of ['0', '1', '101', 'abc']) expect(() => parseEnv({ ...dev, AI_MIN_GROUP_SIZE: bad }), bad).toThrow(/AI_MIN_GROUP_SIZE/);
  });

  it('the local fake provider (http on 127.0.0.1) cannot be configured in production', () => {
    expect(() => parseEnv({ ...prod, AI_ENABLED: 'true', GROQ_API_KEY: KEY, GROQ_BASE_URL: 'http://127.0.0.1:4427/v1' })).toThrow(/GROQ_BASE_URL must be https/);
  });
});
