import type { ModelPrice } from '@oklychee/prism-shared';

/** USD prices are quoted per this many tokens. */
export const TOKENS_PER_MILLION = 1_000_000;

export interface ModelCatalog {
  ids: string[];
  prices: Record<string, ModelPrice>;
}

/**
 * Read `available_models`, which is either a legacy JSON array of model name
 * strings or objects `{ id, input_usd_per_million, cache_read_usd_per_million, output_usd_per_million }`.
 * A model is priced when the cache-miss input price and the output price are both present.
 * A missing cache-hit price is not stored here; billing falls back to the input price.
 * Incomplete prices are kept so the editor can round-trip a half-filled row.
 */
export function parseModelCatalog(raw: unknown): ModelCatalog {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw || '[]');
    } catch {
      parsed = [];
    }
  }

  if (!Array.isArray(parsed)) return { ids: [], prices: {} };

  const ids: string[] = [];
  const prices: Record<string, ModelPrice> = {};

  for (const item of parsed) {
    if (typeof item === 'string') {
      pushId(ids, item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;

    const record = item as Record<string, unknown>;
    const id = pushId(ids, record.id ?? record.model ?? record.name);
    if (!id) continue;

    const price: ModelPrice = {};
    const input = readStoredPrice(record.input_usd_per_million);
    const cacheRead = readStoredPrice(record.cache_read_usd_per_million);
    const output = readStoredPrice(record.output_usd_per_million);
    if (input !== undefined) price.input_usd_per_million = input;
    if (cacheRead !== undefined) price.cache_read_usd_per_million = cacheRead;
    if (output !== undefined) price.output_usd_per_million = output;
    if (input !== undefined || cacheRead !== undefined || output !== undefined) prices[id] = price;
  }

  return { ids, prices };
}

/**
 * Build the catalog an upstream write should store.
 * When `model_prices` is sent, it replaces prices parsed from `available_models`.
 * When it is omitted, prices embedded in object entries are kept (legacy string arrays have none).
 */
export function catalogFromInput(data: {
  available_models?: unknown;
  model_prices?: Record<string, ModelPrice | null> | null;
}): ModelCatalog {
  const parsed = parseModelCatalog(data.available_models ?? []);
  if (data.model_prices === undefined || data.model_prices === null) {
    return parsed;
  }
  if (typeof data.model_prices !== 'object' || Array.isArray(data.model_prices)) {
    throw new Error('model_prices must be an object keyed by model id');
  }

  const prices: Record<string, ModelPrice> = {};
  for (const id of parsed.ids) {
    const incoming = data.model_prices[id];
    if (!incoming || typeof incoming !== 'object') continue;
    const normalized = normalizePriceInput(incoming);
    if (
      normalized.input_usd_per_million !== undefined ||
      normalized.cache_read_usd_per_million !== undefined ||
      normalized.output_usd_per_million !== undefined
    ) {
      prices[id] = normalized;
    }
  }
  return { ids: parsed.ids, prices };
}

/** Persist prices beside model ids. Catalogs with no prices stay a string array. */
export function serializeModelCatalog(catalog: ModelCatalog): string {
  const priced = catalog.ids.some((id) => catalog.prices[id]);
  if (!priced) return JSON.stringify(catalog.ids);

  return JSON.stringify(
    catalog.ids.map((id) => {
      const price = catalog.prices[id];
      if (!price) return { id };
      return { id, ...price };
    })
  );
}

export interface BillableModelPrice {
  input_usd_per_million: number;
  output_usd_per_million: number;
  /** Absent means cache reads are billed at `input_usd_per_million`. */
  cache_read_usd_per_million?: number;
}

/** Input and output prices are required. A missing cache-hit price does not make the model unpriced. */
export function getConfiguredModelPrice(
  prices: Record<string, ModelPrice> | undefined,
  modelName: string
): BillableModelPrice | null {
  if (!modelName || !prices) return null;
  const price = prices[modelName];
  if (!price) return null;
  if (
    price.input_usd_per_million === undefined ||
    price.output_usd_per_million === undefined
  ) {
    return null;
  }
  const billable: BillableModelPrice = {
    input_usd_per_million: price.input_usd_per_million,
    output_usd_per_million: price.output_usd_per_million,
  };
  if (price.cache_read_usd_per_million !== undefined) {
    billable.cache_read_usd_per_million = price.cache_read_usd_per_million;
  }
  return billable;
}

/**
 * Cost in USD for one request.
 * `uncachedPromptTokens` is prompt tokens minus cache reads, after Anthropic/OpenAI
 * normalization, so Anthropic cache writes stay on the cache-miss input price.
 * Cache reads use `cache_read_usd_per_million`, or the cache-miss input price when that field was not saved.
 * Rounded to 1e-8 USD so repeated adds stay stable.
 */
export function computeCostUsd(
  uncachedPromptTokens: number,
  cacheReadTokens: number,
  completionTokens: number,
  price: BillableModelPrice
): number {
  const uncached = Number.isFinite(uncachedPromptTokens) ? Math.max(0, uncachedPromptTokens) : 0;
  const cacheRead = Number.isFinite(cacheReadTokens) ? Math.max(0, cacheReadTokens) : 0;
  const completion = Number.isFinite(completionTokens) ? Math.max(0, completionTokens) : 0;
  const cacheReadPrice = price.cache_read_usd_per_million ?? price.input_usd_per_million;
  const cost =
    (uncached * price.input_usd_per_million +
      cacheRead * cacheReadPrice +
      completion * price.output_usd_per_million) /
    TOKENS_PER_MILLION;
  if (!Number.isFinite(cost) || cost <= 0) return 0;
  return Math.round(cost * 1e8) / 1e8;
}

function pushId(ids: string[], value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const id = String(value).trim();
  if (!id || ids.includes(id)) return '';
  ids.push(id);
  return id;
}

function readStoredPrice(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

function normalizePriceInput(price: ModelPrice): ModelPrice {
  const normalized: ModelPrice = {};
  if (price.input_usd_per_million !== undefined && price.input_usd_per_million !== null) {
    normalized.input_usd_per_million = requireNonNegativePrice(
      price.input_usd_per_million,
      'input_usd_per_million'
    );
  }
  if (price.cache_read_usd_per_million !== undefined && price.cache_read_usd_per_million !== null) {
    normalized.cache_read_usd_per_million = requireNonNegativePrice(
      price.cache_read_usd_per_million,
      'cache_read_usd_per_million'
    );
  }
  if (price.output_usd_per_million !== undefined && price.output_usd_per_million !== null) {
    normalized.output_usd_per_million = requireNonNegativePrice(
      price.output_usd_per_million,
      'output_usd_per_million'
    );
  }
  return normalized;
}

function requireNonNegativePrice(value: unknown, label: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${label} must be a non-negative number of USD per 1 million tokens`);
  }
  return n;
}
