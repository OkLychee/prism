import { eq, like, desc } from 'drizzle-orm';
import type { ModelPrice, UpstreamConfig } from '@oklychee/prism-shared';
import { Database } from '../db';
import { upstreamConfigs } from '../db/schema';
import { CUSTOM_AIG_PROVIDER_PATTERN, isCustomAigProvider } from '../providers/custom';
import { catalogFromInput, parseModelCatalog, serializeModelCatalog } from '../pricing';

function resolveCfAigProvider(providerType: string, raw?: string): string {
  const cfAigProvider = (raw || 'openai').trim();
  if (providerType === 'cf_ai_gateway' && isCustomAigProvider(cfAigProvider)) {
    const normalized = cfAigProvider.toLowerCase();
    if (!CUSTOM_AIG_PROVIDER_PATTERN.test(normalized)) {
      throw new Error(
        `Invalid custom AI Gateway provider '${cfAigProvider}': must match 'custom-' followed by lowercase letters, digits, '-' or '_'`
      );
    }
    return normalized;
  }
  return cfAigProvider;
}

type UpstreamInput = {
  name?: string;
  provider_type?: string;
  cf_aig_provider?: string;
  api_protocol?: string;
  base_url?: string;
  api_key?: string;
  available_models?: unknown;
  model_prices?: Record<string, ModelPrice | null> | null;
};

function readModelCatalog(raw: string | null | undefined) {
  return parseModelCatalog(raw || '[]');
}

function normalizeUpstreamInput(data: UpstreamInput) {
  const providerType = data.provider_type || 'cf_ai_gateway';
  const cfAigProvider = resolveCfAigProvider(providerType, data.cf_aig_provider);
  const isCustomAig = providerType === 'cf_ai_gateway' && isCustomAigProvider(cfAigProvider);

  let apiProtocol = data.api_protocol === 'anthropic' ? 'anthropic' : 'openai';
  // Built-in AI Gateway providers & Workers AI always speak OpenAI format; custom AIG providers may choose
  if (providerType === 'cf_workers_ai' || (providerType === 'cf_ai_gateway' && !isCustomAig)) {
    apiProtocol = 'openai';
  }

  let baseUrl = data.base_url || '';
  if (providerType === 'cf_ai_gateway') {
    baseUrl = `https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/${cfAigProvider}`;
  } else if (providerType === 'cf_workers_ai') {
    baseUrl = '';
  }

  // Workers AI never stores a provider key
  let apiKey = data.api_key === undefined ? undefined : data.api_key.trim();
  if (providerType === 'cf_workers_ai') {
    apiKey = '';
  }

  return {
    provider_type: providerType,
    cf_aig_provider: cfAigProvider,
    api_protocol: apiProtocol,
    base_url: baseUrl,
    api_key: apiKey,
    available_models: serializeModelCatalog(catalogFromInput(data)),
  };
}

export class UpstreamService {
  constructor(private db: Database) {}

  async listUpstreams(): Promise<UpstreamConfig[]> {
    const results = await this.db
      .select({
        id: upstreamConfigs.id,
        name: upstreamConfigs.name,
        provider_type: upstreamConfigs.provider_type,
        cf_aig_provider: upstreamConfigs.cf_aig_provider,
        api_protocol: upstreamConfigs.api_protocol,
        base_url: upstreamConfigs.base_url,
        api_key: upstreamConfigs.api_key,
        available_models: upstreamConfigs.available_models,
        created_at: upstreamConfigs.created_at,
      })
      .from(upstreamConfigs)
      .orderBy(desc(upstreamConfigs.created_at));

    return results.map((r) => {
      const catalog = readModelCatalog(r.available_models);
      return {
        id: r.id,
        name: r.name,
        provider_type: r.provider_type as UpstreamConfig['provider_type'],
        cf_aig_provider: r.cf_aig_provider || undefined,
        api_protocol: (r.api_protocol || 'openai') as UpstreamConfig['api_protocol'],
        base_url: r.base_url,
        api_key: '', // Never leak raw API key
        api_key_configured: Boolean(r.api_key && r.api_key.trim().length > 0),
        available_models: catalog.ids,
        model_prices: catalog.prices,
        created_at: r.created_at,
      };
    });
  }

  async createUpstream(data: UpstreamInput) {
    const id = `upstream_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const name = data.name || 'Custom Provider';
    const fields = normalizeUpstreamInput(data);
    const createdAt = Date.now();

    await this.db.insert(upstreamConfigs).values({
      id,
      name,
      ...fields,
      api_key: fields.api_key ?? '',
      created_at: createdAt,
    });

    const catalog = parseModelCatalog(fields.available_models);
    return {
      id,
      name,
      provider_type: fields.provider_type,
      cf_aig_provider: fields.cf_aig_provider,
      api_protocol: fields.api_protocol,
      base_url: fields.base_url,
      api_key: fields.api_key ? '******' : '',
      available_models: catalog.ids,
      model_prices: catalog.prices,
      created_at: createdAt,
    };
  }

  async updateUpstream(id: string, data: UpstreamInput) {
    const fields = normalizeUpstreamInput(data);
    // api_key undefined means "keep the stored key"
    const { api_key, ...rest } = fields;

    await this.db
      .update(upstreamConfigs)
      .set({
        name: data.name,
        ...rest,
        ...(api_key !== undefined ? { api_key } : {}),
      })
      .where(eq(upstreamConfigs.id, id));
  }

  async deleteUpstream(id: string) {
    await this.db
      .delete(upstreamConfigs)
      .where(eq(upstreamConfigs.id, id));
  }

  async findById(id: string) {
    const [config] = await this.db
      .select()
      .from(upstreamConfigs)
      .where(eq(upstreamConfigs.id, id))
      .limit(1);

    if (!config) return null;
    const catalog = readModelCatalog(config.available_models);
    return {
      ...config,
      api_protocol: config.api_protocol || 'openai',
      available_models: catalog.ids,
      model_prices: catalog.prices,
    };
  }

  async findConfigForModel(modelName: string, preferredUpstreamId?: string) {
    if (preferredUpstreamId) {
      const config = await this.findById(preferredUpstreamId);
      if (config) return config;
    }

    const [config] = await this.db
      .select()
      .from(upstreamConfigs)
      .where(like(upstreamConfigs.available_models, `%"${modelName}"%`))
      .limit(1);

    if (!config) return null;

    const catalog = readModelCatalog(config.available_models);
    return {
      ...config,
      api_protocol: config.api_protocol || 'openai',
      available_models: catalog.ids,
      model_prices: catalog.prices,
    };
  }
}
