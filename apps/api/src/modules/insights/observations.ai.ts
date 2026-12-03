import type { InsightsObservations, Observation } from '@gsc/contracts';
import type { AiChatTurn } from '../ai/providers/ai-provider';

/**
 * Optional AI wording for deterministic observations.
 *
 * Security & accuracy:
 *  - Only the observation IDs, kinds, areas, periods, and unsuppressed `facts` are sent to the provider.
 *  - Every sentence returned by the model is strictly validated: unknown/duplicate IDs, empty or >280-char text,
 *    invented numbers not present in `facts`, and causal/prescriptive language are rejected, falling back to the
 *    server-worded sentence.
 */

const FORBIDDEN_REASONING_RE = /\b(because|due to|caused by|owing to|recommend|should|must|need to|consider|suggest|advise)\b/i;
const IDENTIFIER_RE = /(@|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

function extractNumbers(text: string): number[] {
  const matches = text.match(/\d+(?:\.\d+)?/g) ?? [];
  return matches.map(Number);
}

function allowedNumbersFor(obs: Observation): Set<number> {
  const allowed = new Set<number>();
  for (const val of Object.values(obs.facts)) {
    if (typeof val === 'number') {
      allowed.add(val);
      allowed.add(Math.abs(val));
    } else if (typeof val === 'string') {
      for (const n of extractNumbers(val)) allowed.add(n);
    }
  }
  return allowed;
}

export function isValidObservationWording(obs: Observation, text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 280) return false;
  if (FORBIDDEN_REASONING_RE.test(trimmed)) return false;
  if (IDENTIFIER_RE.test(trimmed)) return false;
  const allowed = allowedNumbersFor(obs);
  for (const n of extractNumbers(trimmed)) {
    if (!allowed.has(n)) return false;
  }
  return true;
}

export function buildObservationWordingMessages(data: InsightsObservations): AiChatTurn[] {
  const payload = {
    period: data.meta.period,
    previousPeriod: data.meta.previousPeriod,
    observations: data.observations.map((o) => ({ id: o.id, kind: o.kind, area: o.area, facts: o.facts })),
  };
  return [
    {
      role: 'system',
      content: [
        'You rewrite HR observation summaries into clear, concise, neutral English.',
        'Rules:',
        '- Return ONLY valid JSON of the form {"sentences":[{"id":"c1","text":"..."}]}.',
        '- Keep every observation id unchanged and write at most 280 characters per sentence.',
        '- Use ONLY the numbers and labels provided in each observation\'s facts. Do NOT invent, round, or infer any new numbers.',
        '- Do NOT speculate about causes (never use "because", "due to", "caused by") and do NOT give advice or recommendations (never use "should", "must", "recommend", "suggest", "consider").',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ];
}

export function applyAiObservationWording(
  data: InsightsObservations,
  rawContent: string,
): { observations: Observation[]; ai: InsightsObservations['ai'] } {
  let parsed: unknown;
  try {
    const cleaned = rawContent.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    parsed = JSON.parse(cleaned);
  } catch {
    return { observations: data.observations, ai: { status: 'unavailable', rejected: data.observations.length } };
  }

  const sentences = (parsed as { sentences?: unknown })?.sentences;
  if (!Array.isArray(sentences)) {
    return { observations: data.observations, ai: { status: 'unavailable', rejected: data.observations.length } };
  }

  const byId = new Map(data.observations.map((o) => [o.id, o]));
  const accepted = new Map<string, string>();
  let rejected = 0;

  for (const item of sentences) {
    if (!item || typeof item !== 'object') {
      rejected += 1;
      continue;
    }
    const id = (item as { id?: unknown }).id;
    const text = (item as { text?: unknown }).text;
    if (typeof id !== 'string' || typeof text !== 'string') {
      rejected += 1;
      continue;
    }
    const obs = byId.get(id);
    if (!obs || accepted.has(id) || !isValidObservationWording(obs, text)) {
      rejected += 1;
      continue;
    }
    accepted.set(id, text.trim());
  }

  if (accepted.size === 0) {
    return { observations: data.observations, ai: { status: 'unavailable', rejected: Math.max(rejected, 1) } };
  }

  const observations: Observation[] = data.observations.map((o) => {
    const aiText = accepted.get(o.id);
    return aiText ? { ...o, text: aiText, wording: 'ai' as const } : o;
  });

  const status = accepted.size === data.observations.length && rejected === 0 ? ('ok' as const) : ('partial' as const);
  return { observations, ai: { status, rejected } };
}
