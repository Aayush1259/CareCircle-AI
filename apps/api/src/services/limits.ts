/** Small in-memory limiters. Counts reset when the server restarts and are kept per instance. */
export class AiUnavailableError extends Error {
  constructor(message = "The AI assistant is not available right now. Nothing was checked. Please try again later.") {
    super(message);
    this.name = "AiUnavailableError";
  }
}

const positive = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export const limits = {
  aiPerDay: positive(process.env.AI_DAILY_CAP, 200),
  aiPerUserPerHour: positive(process.env.AI_USER_HOURLY_CAP, 20),
  authPerQuarterHour: positive(process.env.AUTH_ATTEMPT_CAP, 20),
  aiMaxInputChars: 24_000,
  aiMaxOutputTokens: 900,
};

const hits = new Map<string, { count: number; resetAt: number }>();

/** Counts one use of `key` and returns false once `max` is passed inside the window. */
export const takeSlot = (key: string, max: number, windowMs: number, now = Date.now()) => {
  if (hits.size > 5_000) {
    for (const [name, hit] of hits) if (hit.resetAt <= now) hits.delete(name);
  }
  const hit = hits.get(key);
  if (!hit || hit.resetAt <= now) {
    hits.set(key, { count: 1, resetAt: now + windowMs });
    return max > 0;
  }
  hit.count += 1;
  return hit.count <= max;
};

export const resetLimits = () => hits.clear();

/** Every paid AI call passes through here, so one visitor cannot run up the bill. */
export const reserveAiCall = () => {
  if (!takeSlot("ai:day", limits.aiPerDay, 24 * 60 * 60 * 1000)) {
    throw new AiUnavailableError("CareCircle has reached its AI limit for today. Nothing was checked. Please try again tomorrow.");
  }
};
