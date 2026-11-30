import type { Usage } from "../api/types";

/** The tokens of a chat reply: the sum of its requests to the model. */
export interface TurnUsage {
  prompt: number;
  completion: number;
  /** The part of `prompt` the gateway served from its cache. */
  cached: number;
  requests: number;
}

/** Adds a request's tokens to a turn's. */
export function addUsage(sum: TurnUsage | undefined, u: Usage): TurnUsage {
  const cached = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    prompt: (sum?.prompt ?? 0) + (u.prompt_tokens ?? 0),
    completion: (sum?.completion ?? 0) + (u.completion_tokens ?? 0),
    cached: (sum?.cached ?? 0) + cached,
    requests: (sum?.requests ?? 0) + 1,
  };
}
