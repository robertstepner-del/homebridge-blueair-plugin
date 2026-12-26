import { RATE_LIMIT_MAX_DELAY } from "./Consts";

/** Blueair answered that it gets too many calls. */
export class RateLimitError extends Error {
  /**
   * @param retryAt Time (ms since epoch) before which Blueair wants no new
   * call, or 0 if it did not say.
   */
  constructor(
    message: string,
    public readonly retryAt = 0,
  ) {
    super(message);
    this.name = "RateLimitError";
  }
}

export const isRateLimitStatus = (status: number): boolean =>
  [229, 429].includes(status);

export const isRateLimitBody = (body: string): boolean =>
  /too many calls|rate limit/i.test(body);

/** Reads the "Retry-After" header, which holds a number of seconds or a date. */
export function getRetryAt({ headers }: Response): number {
  const value = headers.get("retry-after")?.trim();
  if (!value) {
    return 0;
  }
  const now = Date.now();
  const retryAt = /^\d+$/.test(value)
    ? now + Number(value) * 1000
    : Date.parse(value);
  return retryAt > now ? Math.min(retryAt, now + RATE_LIMIT_MAX_DELAY) : 0;
}
