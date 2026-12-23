import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { AppConfig } from '../config/env.js';
import type { Pool } from '../db/pool.js';
import type { KnowledgeService } from '../modules/knowledge/knowledge.service.js';
import type { LeadRepository } from '../modules/leads/lead.repository.js';
import { AgentProfileService } from '../modules/agents/agent-profile.service.js';
import type { AgentProfileRepository } from '../modules/agents/agent-profile.repository.js';
import type { VoiceSampler } from '../modules/nova/voice-sampler.js';
import { CampaignService } from '../modules/campaigns/campaign.service.js';
import type { CallerIdResolver } from '../modules/telephony/caller-id/caller-id.resolver.js';
import type { PhoneNumberRepository } from '../modules/telephony/caller-id/phone-number.repository.js';
import { CampaignReportRepository } from '../modules/reports/campaign-report.repository.js';
import { OpsRepository } from '../modules/ops/ops.repository.js';
import type { RoutingRepository } from '../modules/routing/routing.repository.js';
import type { CallOrchestrator } from '../modules/orchestration/orchestrator.js';
import type { QueueRepository } from '../modules/scheduler/queue.repository.js';
import type { TelephonyProvider } from '../modules/telephony/telephony.js';
import type { Logger } from '../shared/logger.js';
import { apiKeyGuard } from './auth.js';
import { callRoutes } from './routes/calls.routes.js';
import { leadRoutes } from './routes/leads.routes.js';
import { routingRoutes } from './routes/routing.routes.js';
import { setupRoutes } from './routes/setup.routes.js';
import { postCallRoutes } from './routes/post-call.routes.js';
import type { ObjectStore } from '../infra/storage/object-store.js';
import type { InsightsRepository } from '../modules/insights/insights.repository.js';
import type { PostCallPipeline } from '../modules/orchestration/post-call.pipeline.js';
import type { PlaybackLinkSigner } from '../modules/recording/playback-link.js';
import type { RecordingRepository } from '../modules/recording/recording.repository.js';

export interface OpsDeps {
  cfg: AppConfig;
  pool: Pool;
  logger: Logger;
  ops: OpsRepository;
  agentProfiles: AgentProfileRepository;
  agents: AgentProfileService;
  voiceSampler: VoiceSampler;
  queue: QueueRepository;
  leads: LeadRepository;
  orchestrator: CallOrchestrator;
  telephony: TelephonyProvider;
  knowledge: KnowledgeService;
  routingRepo: RoutingRepository;
  campaigns: CampaignService;
  reports: CampaignReportRepository;
  phoneNumbers: PhoneNumberRepository;
  callerIds: CallerIdResolver;
  recordings: RecordingRepository;
  insightsRepo: InsightsRepository;
  postCall: PostCallPipeline;
  store: ObjectStore | null;
  signer: PlaybackLinkSigner;
}

/** Mounts the operator API under /v1. Every route requires the x-api-key header. */
export async function registerOpsApi(app: FastifyInstance, deps: Omit<OpsDeps, 'ops' | 'campaigns' | 'reports' | 'agents'>): Promise<void> {
  const ops = new OpsRepository();
  const d: OpsDeps = {
    ...deps, ops,
    agents: new AgentProfileService(deps.pool, deps.agentProfiles),
    campaigns: new CampaignService(deps.pool, ops, deps.agentProfiles, deps.phoneNumbers, deps.orchestrator, deps.logger),
    reports: new CampaignReportRepository(),
  };
  await app.register(
    async (v1) => {
      const api = v1.withTypeProvider<ZodTypeProvider>();
      api.addHook('onRequest', apiKeyGuard(d.cfg.ADMIN_API_KEY));
      api.addHook('onRoute', (route) => {
        route.schema = { ...route.schema, security: [{ apiKey: [] }] };
      });
      await api.register(setupRoutes(d));
      await api.register(leadRoutes(d));
      await api.register(callRoutes(d));
      await api.register(postCallRoutes(d));
      await api.register(routingRoutes(d));
    },
    { prefix: '/v1' },
  );
}
