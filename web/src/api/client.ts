import createClient, { type Middleware } from 'openapi-fetch';
import type { components, paths } from './schema';

/** Every DTO the UI uses comes from the API's own OpenAPI document (npm run api:types): no hand-written drift. */
export type Schemas = components['schemas'];
export type Campaign = Schemas['Campaign'];
export type CampaignCreateResult = Schemas['CampaignCreateResult'];
export type CampaignReport = Schemas['CampaignReport'];
export type AgentProfile = Schemas['AgentProfile'];
export type Voice = Schemas['Voice'];
export type Gender = AgentProfile['gender'];
export type AgentProfileCreateBody = NonNullable<paths['/v1/agent-profiles']['post']['requestBody']>['content']['application/json'];
export type AgentVersionBody = NonNullable<paths['/v1/agent-profiles/{profileId}/versions']['post']['requestBody']>['content']['application/json'];
export type PhoneNumber = Schemas['PhoneNumber'];
export type Buyer = paths['/v1/buyers']['get']['responses'][200]['content']['application/json'][number];
export type KnowledgeArticle = Schemas['KnowledgeArticle'];
export type Lead = Schemas['Lead'];
export type QueueItem = Schemas['QueueItem'];
export type CallSummary = Schemas['CallSummary'];
export type CallDetail = Schemas['CallDetail'];
export type CampaignCreateBody = NonNullable<paths['/v1/campaigns']['post']['requestBody']>['content']['application/json'];
export type CampaignPatchBody = NonNullable<paths['/v1/campaigns/{id}']['patch']['requestBody']>['content']['application/json'];
export type ArticleCreate = CampaignCreateBody['knowledge'] extends infer K ? (K extends { newArticles?: (infer A)[] } ? A : never) : never;
export type CallerIdPreview = paths['/v1/campaigns/{id}/caller-id/preview']['post']['responses'][200]['content']['application/json'][number];
export type SystemInfo = paths['/v1/system/info']['get']['responses'][200]['content']['application/json'];

/** Uniform API error ({ error, message, details }) as a real Error, so React Query and toasts can show it. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const KEY_STORAGE = 'rlc-api-key';
export const apiKey = {
  get: () => sessionStorage.getItem(KEY_STORAGE),
  set: (k: string) => sessionStorage.setItem(KEY_STORAGE, k),
  clear: () => sessionStorage.removeItem(KEY_STORAGE),
};

/** Fired when the API rejects the key, so the app can return to the sign-in screen. */
export const AUTH_LOST = 'rlc:auth-lost';

const auth: Middleware = {
  onRequest({ request }) {
    const k = apiKey.get();
    if (k) request.headers.set('x-api-key', k);
    return request;
  },
  async onResponse({ response }) {
    if (response.ok) return response;
    let body: { error?: string; message?: string; details?: unknown } = {};
    try {
      body = await response.clone().json();
    } catch {
      /* non-JSON error */
    }
    if (response.status === 401) window.dispatchEvent(new Event(AUTH_LOST));
    throw new ApiError(response.status, body.error ?? 'http_error', body.message ?? `Request failed (${response.status})`, body.details);
  },
};

export const api = createClient<paths>({ baseUrl: '' });
api.use(auth);

/** openapi-fetch returns {data, error}; errors already threw in the middleware, so data is always set here. */
export async function unwrap<T>(p: Promise<{ data?: T; error?: unknown }>): Promise<T> {
  const { data } = await p;
  return data as T;
}

/** Validates a key against the API without storing it. */
export async function checkKey(key: string): Promise<boolean> {
  const res = await fetch('/v1/system/info', { headers: { 'x-api-key': key } });
  return res.ok;
}

/** Local convenience: the server hands its key only to a browser on the same machine (never through a tunnel). */
export async function localPrefillKey(): Promise<string | null> {
  try {
    const res = await fetch('/docs/prefill');
    if (!res.ok) return null;
    const body = (await res.json()) as { apiKey?: string };
    return body.apiKey ?? null;
  } catch {
    return null;
  }
}
