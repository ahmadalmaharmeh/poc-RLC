import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, unwrap, type AgentProfileCreateBody, type AgentVersionBody, type CampaignCreateBody, type CampaignPatchBody } from './client';

/** Query keys in one place: mutations invalidate by prefix. */
export const qk = {
  system: ['system'] as const,
  campaigns: ['campaigns'] as const,
  campaign: (id: string) => ['campaigns', id] as const,
  report: (id: string, range: object) => ['campaigns', id, 'report', range] as const,
  campaignCalls: (id: string) => ['calls', { campaignId: id }] as const,
  call: (id: string) => ['call', id] as const,
  queue: (campaignId: string) => ['queue', campaignId] as const,
  profiles: ['agent-profiles'] as const,
  numbers: ['phone-numbers'] as const,
  articles: (campaignId?: string) => ['articles', campaignId ?? 'library'] as const,
  leads: (q: string) => ['leads', q] as const,
};

export const useSystemInfo = () => useQuery({ queryKey: qk.system, queryFn: () => unwrap(api.GET('/v1/system/info')), staleTime: 60_000 });

export const useCampaigns = () =>
  useQuery({ queryKey: qk.campaigns, queryFn: () => unwrap(api.GET('/v1/campaigns')), refetchInterval: 15_000 });

export const useCampaign = (id: string, opts: { live?: boolean } = {}) =>
  useQuery({
    queryKey: qk.campaign(id),
    queryFn: () => unwrap(api.GET('/v1/campaigns/{id}', { params: { path: { id } } })),
    enabled: id !== '',
    refetchInterval: opts.live === false ? false : 15_000,
  });

export interface ReportRange {
  from?: string;
  to?: string;
  timeZone: string;
}
export const useCampaignReport = (id: string, range: ReportRange) =>
  useQuery({
    queryKey: qk.report(id, range),
    queryFn: () => unwrap(api.GET('/v1/campaigns/{id}/report', { params: { path: { id }, query: range } })),
    placeholderData: keepPreviousData, // refetch keeps the frame: no flash between ranges
    refetchInterval: 30_000,
  });

export const useCampaignCalls = (campaignId: string) =>
  useQuery({
    queryKey: qk.campaignCalls(campaignId),
    queryFn: () => unwrap(api.GET('/v1/calls', { params: { query: { campaignId, limit: 200 } } })),
    refetchInterval: 10_000,
  });

export const useCall = (id: string | null) =>
  useQuery({
    queryKey: qk.call(id ?? ''),
    queryFn: () => unwrap(api.GET('/v1/calls/{id}', { params: { path: { id: id! } } })),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && !q.state.data.finalized ? 3000 : false),
  });

/**
 * Recording status + a signed playback link. Polls while archiving; once stored, refreshes shortly before the
 * link expires (the player keeps playing from its current source and only swaps on an error).
 */
export const useCallRecording = (id: string | null, finalized: boolean) =>
  useQuery({
    queryKey: ['call', id ?? '', 'recording'] as const,
    queryFn: () => unwrap(api.GET('/v1/calls/{id}/recording', { params: { path: { id: id! } } })),
    enabled: !!id,
    refetchInterval: (q) => {
      const r = q.state.data;
      if (!r) return false;
      if (r.status === 'pending' || (r.status === 'not_recorded' && !finalized && r.recordingEnabled)) return 5000;
      if (r.status === 'stored' && r.expiresAt) return Math.max(30_000, new Date(r.expiresAt).getTime() - Date.now() - 60_000);
      return false;
    },
  });

export const useCallInsights = (id: string | null) =>
  useQuery({
    queryKey: ['call', id ?? '', 'insights'] as const,
    queryFn: () => unwrap(api.GET('/v1/calls/{id}/insights', { params: { path: { id: id! } } })),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && ['pending', 'processing'].includes(q.state.data.status) ? 4000 : false),
  });

export function useReanalyzeCall() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => unwrap(api.POST('/v1/calls/{id}/insights/reanalyze', { params: { path: { id } } })),
    onSuccess: (_d, id) => {
      void qc.invalidateQueries({ queryKey: ['call', id, 'insights'] });
      void qc.invalidateQueries({ queryKey: ['calls'] });
    },
  });
}

export function useRetryRecording() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => unwrap(api.POST('/v1/calls/{id}/recording/retry', { params: { path: { id } } })),
    onSuccess: (_d, id) => void qc.invalidateQueries({ queryKey: ['call', id, 'recording'] }),
  });
}

export const useQueue = (campaignId: string) =>
  useQuery({
    queryKey: qk.queue(campaignId),
    queryFn: () => unwrap(api.GET('/v1/queue-items', { params: { query: { campaignId, limit: 200 } } })),
    refetchInterval: 10_000,
  });

export const useAgentProfiles = () => useQuery({ queryKey: qk.profiles, queryFn: () => unwrap(api.GET('/v1/agent-profiles')) });
export const useBuyers = () => useQuery({ queryKey: ['buyers'], queryFn: () => unwrap(api.GET('/v1/buyers')) });
export const useVoices = () => useQuery({ queryKey: ['voices'], queryFn: () => unwrap(api.GET('/v1/agent-profiles/voices')), staleTime: Infinity });
export const usePhoneNumbers = () => useQuery({ queryKey: qk.numbers, queryFn: () => unwrap(api.GET('/v1/phone-numbers')), staleTime: 60_000 });
export const useArticles = (campaignId?: string) =>
  useQuery({
    queryKey: qk.articles(campaignId),
    queryFn: () => unwrap(api.GET('/v1/knowledge-articles', { params: { query: { includeHistory: false, ...(campaignId ? { campaignId } : {}) } } })),
    staleTime: 30_000,
  });
export const useLeadSearch = (q: string) =>
  useQuery({
    queryKey: qk.leads(q),
    queryFn: () => unwrap(api.GET('/v1/leads', { params: { query: { limit: 100, ...(q.trim() ? { q: q.trim() } : {}) } } })),
    placeholderData: keepPreviousData,
  });

// ------------------------------------------------------------------------------------------------ mutations
export function useCreateCampaign() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CampaignCreateBody) => unwrap(api.POST('/v1/campaigns', { body })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.campaigns });
      void qc.invalidateQueries({ queryKey: qk.profiles });
    },
  });
}

export function useUpdateCampaign(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CampaignPatchBody) => unwrap(api.PATCH('/v1/campaigns/{id}', { params: { path: { id } }, body })),
    onSuccess: (data) => {
      qc.setQueryData(qk.campaign(id), data);
      void qc.invalidateQueries({ queryKey: qk.campaigns });
      void qc.invalidateQueries({ queryKey: qk.profiles });
      void qc.invalidateQueries({ queryKey: ['articles'] });
    },
  });
}

export function useAddLeads(campaignId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { leadIds: string[]; dueAt?: string }) => unwrap(api.POST('/v1/campaigns/{id}/queue', { params: { path: { id: campaignId } }, body })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.queue(campaignId) });
      void qc.invalidateQueries({ queryKey: qk.campaign(campaignId) });
      void qc.invalidateQueries({ queryKey: ['campaigns', campaignId, 'report'] });
    },
  });
}

/** A new agent (profileId omitted) or the next version of one. */
export function useSaveAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ profileId, body }: { profileId?: string; body: AgentProfileCreateBody }) =>
      profileId
        ? unwrap(api.POST('/v1/agent-profiles/{profileId}/versions', { params: { path: { profileId } }, body: body as AgentVersionBody }))
        : unwrap(api.POST('/v1/agent-profiles', { body })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.profiles });
      void qc.invalidateQueries({ queryKey: ['campaigns'] }); // campaigns show "newer version available"
    },
  });
}

export function useCallerIdPreview(campaignId: string) {
  return useMutation({
    mutationFn: (leadIds: string[]) => unwrap(api.POST('/v1/campaigns/{id}/caller-id/preview', { params: { path: { id: campaignId } }, body: { leadIds } })),
  });
}

export function useHangup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => unwrap(api.POST('/v1/calls/{id}/hangup', { params: { path: { id } } })),
    onSuccess: (_d, id) => void qc.invalidateQueries({ queryKey: qk.call(id) }),
  });
}

/** Which number each lead would be called from (dry run, no call placed). */
export const useCallerPreview = (campaignId: string, leadIds: string[]) =>
  useQuery({
    queryKey: ['caller-preview', campaignId, leadIds],
    queryFn: () => unwrap(api.POST('/v1/campaigns/{id}/caller-id/preview', { params: { path: { id: campaignId } }, body: { leadIds } })),
    enabled: leadIds.length > 0,
    staleTime: 60_000,
  });
