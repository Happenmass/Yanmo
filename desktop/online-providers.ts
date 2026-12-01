/** Provider-specific chat completion body extensions keyed by official endpoint hostname. */
export interface OnlineProviderAdapter {
  applyBodyOptions(model: string, body: Record<string, unknown>): void;
}

const ADAPTERS: Record<string, OnlineProviderAdapter> = {
  'api.deepseek.com': {
    applyBodyOptions(_model, body) {
      body.thinking = { type: 'enabled' };
      body.reasoning_effort = 'low';
    },
  },
};

export function applyOnlineProviderBodyOptions(
  baseURL: string,
  model: string,
  body: Record<string, unknown>,
): void {
  try {
    const hostname = new URL(baseURL).hostname.toLowerCase();
    ADAPTERS[hostname]?.applyBodyOptions(model, body);
  } catch {
    /* Invalid URL fails in fetch. */
  }
}
