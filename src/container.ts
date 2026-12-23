import type { AppConfig } from './config/env.js';
import { AgentProfileRepository } from './modules/agents/agent-profile.repository.js';
import { VoiceSampler } from './modules/nova/voice-sampler.js';
import { createPool } from './db/pool.js';
import { createAwsClients } from './infra/aws.js';
import { disabledPublisher, type JobPublisher } from './infra/queue/jobs.js';
import { SqsJobPublisher } from './infra/queue/sqs-publisher.js';
import { S3ObjectStore, type ObjectStore } from './infra/storage/object-store.js';
import { AnalysisRepository } from './modules/analysis/analysis.repository.js';
import { AnalysisService } from './modules/analysis/analysis.service.js';
import type { CallAnalyzer } from './modules/analysis/analyzer.js';
import { BedrockClaudeAnalyzer } from './modules/analysis/bedrock-claude.analyzer.js';
import { MockAnalyzer } from './modules/analysis/mock.analyzer.js';
import { CallFinalizer } from './modules/calls/call-finalizer.js';
import { CallSessionRepository } from './modules/calls/call-session.repository.js';
import { LeadRepository } from './modules/leads/lead.repository.js';
import { NovaSonicSession } from './modules/nova/nova-session.js';
import { OutcomeProcessor } from './modules/outcome/outcome.processor.js';
import { QualificationEngine } from './modules/qualification/qualification-engine.js';
import { KnowledgeService } from './modules/knowledge/knowledge.service.js';
import { RoutingRepository } from './modules/routing/routing.repository.js';
import { RoutingService } from './modules/routing/routing.service.js';
import { RecordingRepository } from './modules/recording/recording.repository.js';
import { RecordingService } from './modules/recording/recording.service.js';
import { RecordingArchiver } from './modules/recording/recording-archiver.js';
import { BedrockInsightsAnalyzer, MockInsightsAnalyzer, type InsightsAnalyzer } from './modules/insights/insights-analyzer.js';
import { InsightsRepository } from './modules/insights/insights.repository.js';
import { InsightsService } from './modules/insights/insights.service.js';
import { InlinePostCallPipeline, TemporalPostCallPipeline, type PostCallPipeline } from './modules/orchestration/post-call.pipeline.js';
import { CallDispatcher } from './modules/scheduler/call-dispatcher.js';
import { LegacyOrchestrator } from './modules/orchestration/legacy.orchestrator.js';
import type { CallOrchestrator } from './modules/orchestration/orchestrator.js';
import { TemporalOrchestrator } from './modules/orchestration/temporal/temporal.orchestrator.js';
import { QueueRepository } from './modules/scheduler/queue.repository.js';
import { CallStatusService } from './modules/telephony/call-status.service.js';
import { SimulatedTelephony, TwilioTelephony, type TelephonyProvider } from './modules/telephony/telephony.js';
import { CallerIdResolver } from './modules/telephony/caller-id/caller-id.resolver.js';
import { PhoneNumberRepository } from './modules/telephony/caller-id/phone-number.repository.js';
import { TranscriptRepository } from './modules/transcript/transcript.repository.js';
import type { NovaHandlers } from './modules/nova/nova-session.js';
import { createLogger, type Logger } from './shared/logger.js';
import { Metrics } from './shared/metrics.js';

/** Composition root: the only place that wires concrete implementations together. */
export function buildContainer(
  cfg: AppConfig,
  overrides: {
    logger?: Logger; analyzer?: CallAnalyzer; telephony?: TelephonyProvider; orchestrator?: CallOrchestrator;
    insightsAnalyzer?: InsightsAnalyzer; store?: ObjectStore; postCall?: PostCallPipeline;
  } = {},
) {
  const logger = overrides.logger ?? createLogger(cfg.LOG_LEVEL, cfg.NODE_ENV);
  const metrics = new Metrics(logger);
  const pool = createPool(cfg.DATABASE_URL, cfg.DB_POOL_MAX);
  const aws = createAwsClients(cfg);
  const postCall = cfg.POST_CALL_ENABLED;
  const publisher: JobPublisher = postCall
    ? new SqsJobPublisher(aws.sqs, { ANALYSIS_QUEUE_URL: cfg.ANALYSIS_QUEUE_URL!, RECORDING_QUEUE_URL: cfg.RECORDING_QUEUE_URL! })
    : disabledPublisher;

  const leads = new LeadRepository();
  const queue = new QueueRepository();
  const sessions = new CallSessionRepository();
  const transcripts = new TranscriptRepository();
  const analyses = new AnalysisRepository();
  const recordings = new RecordingRepository();
  const outcomes = new OutcomeProcessor(leads, queue);
  const engine = new QualificationEngine();
  const telephony: TelephonyProvider = overrides.telephony ?? (cfg.TELEPHONY_MODE === 'simulated' ? new SimulatedTelephony(logger) : new TwilioTelephony(cfg));
  if (cfg.TELEPHONY_MODE === 'simulated') logger.warn('TELEPHONY_MODE=simulated: no real Twilio calls, hangups or transfers');
  const routingRepo = new RoutingRepository();
  const routing = new RoutingService(pool, routingRepo, logger, metrics);
  const knowledge = new KnowledgeService(pool);

  // The finalizer notifies the orchestrator, which is built later (it needs the dispatcher): late-bound on purpose.
  let orchestrator!: CallOrchestrator;
  let postCallPipeline!: PostCallPipeline;
  const finalizer = new CallFinalizer(
    pool, sessions, transcripts, analyses, outcomes, publisher, logger, cfg.FINALIZE_GRACE_SECONDS, postCall,
    async (e) => {
      await orchestrator.callFinalized(e);
      await postCallPipeline.callFinalized({ callSessionId: e.callSessionId });
    },
  );
  const statusService = new CallStatusService(pool, sessions, finalizer, logger);
  const phoneNumbers = new PhoneNumberRepository();
  const callerIds = new CallerIdResolver(phoneNumbers, cfg.TWILIO_FROM_NUMBER);
  const dispatcher = new CallDispatcher(cfg, pool, queue, leads, sessions, telephony, statusService, logger, metrics, callerIds);
  orchestrator =
    overrides.orchestrator ??
    (cfg.ORCHESTRATOR === 'temporal'
      ? new TemporalOrchestrator(
          { address: cfg.TEMPORAL_ADDRESS, namespace: cfg.TEMPORAL_NAMESPACE, taskQueue: cfg.TEMPORAL_TASK_QUEUE, uiUrl: cfg.TEMPORAL_UI_URL },
          pool, queue, sessions, logger,
        )
      : new LegacyOrchestrator(pool, queue, dispatcher));

  const analyzer: CallAnalyzer =
    overrides.analyzer ?? (cfg.ANALYSIS_PROVIDER === 'mock' ? new MockAnalyzer() : new BedrockClaudeAnalyzer(aws.bedrock, cfg.CLAUDE_MODEL_ID));
  const analysis = new AnalysisService({ pool, sessions, leads, queue, transcripts, analyses, analyzer, engine, outcomes, logger, metrics, maxAttempts: cfg.ANALYSIS_MAX_ATTEMPTS });
  // Recordings: our own bucket (S3, or MinIO locally). Needed by the archiver (worker) and for playback (API).
  const store: ObjectStore | null =
    overrides.store ?? (cfg.RECORDING_ENABLED || postCall ? new S3ObjectStore(aws.s3, cfg.S3_BUCKET!, { serverSideEncryption: cfg.S3_SSE }) : null);
  const archiver = store
    ? new RecordingArchiver({ pool, repo: recordings, store, logger, twilioApiKeySid: cfg.TWILIO_API_KEY_SID, twilioApiKeySecret: cfg.TWILIO_API_KEY_SECRET })
    : null;
  const recording = postCall && archiver ? new RecordingService(archiver) : null;

  // AI call insights: read-only intelligence for operators, independent of the qualification path above.
  const insightsRepo = new InsightsRepository();
  const insightsAnalyzer: InsightsAnalyzer =
    overrides.insightsAnalyzer ?? (cfg.INSIGHTS_PROVIDER === 'mock' ? new MockInsightsAnalyzer() : new BedrockInsightsAnalyzer(aws.bedrock, cfg.CLAUDE_MODEL_ID));
  const insights = cfg.CALL_INSIGHTS_ENABLED ? new InsightsService({ pool, repo: insightsRepo, transcripts, analyzer: insightsAnalyzer, logger, metrics }) : null;

  postCallPipeline =
    overrides.postCall ??
    (cfg.ORCHESTRATOR === 'temporal'
      ? new TemporalPostCallPipeline(
          { address: cfg.TEMPORAL_ADDRESS, namespace: cfg.TEMPORAL_NAMESPACE, taskQueue: cfg.TEMPORAL_TASK_QUEUE },
          { recordingEnabled: cfg.RECORDING_ENABLED && archiver != null, insightsEnabled: insights != null, insights },
          logger,
        )
      : new InlinePostCallPipeline({ archiver: cfg.RECORDING_ENABLED ? archiver : null, insights, logger }));

  const agentProfiles = new AgentProfileRepository();
  const createNova = (handlers: NovaHandlers, opts?: { voiceId?: string }) =>
    new NovaSonicSession(
      aws.bedrockStreaming,
      {
        modelId: cfg.NOVA_MODEL_ID,
        inputSampleRate: cfg.NOVA_INPUT_SAMPLE_RATE,
        outputSampleRate: cfg.NOVA_OUTPUT_SAMPLE_RATE,
        voiceId: opts?.voiceId ?? cfg.NOVA_VOICE_ID,
        temperature: cfg.NOVA_TEMPERATURE,
        maxTokens: cfg.NOVA_MAX_TOKENS,
        endpointingSensitivity: cfg.NOVA_ENDPOINTING_SENSITIVITY,
      },
      handlers,
      logger,
    );

  // Voice previews for the console: separate short Nova sessions, cached per voice + name.
  const voiceSampler = new VoiceSampler((handlers, voiceId) => createNova(handlers, { voiceId }), cfg.NOVA_OUTPUT_SAMPLE_RATE, logger);

  /** The agent profile version a call speaks as: name, gender, voice and persona. */
  const loadAgent = async (agentProfileVersionId: string) => {
    const agent = await agentProfiles.snapshot(pool, agentProfileVersionId);
    if (!agent) throw new Error(`agent profile version ${agentProfileVersionId} not found`);
    return agent;
  };

  return {
    phoneNumbers, callerIds,
    cfg, logger, metrics, pool, aws, publisher, store, archiver, insights, insightsRepo, postCall: postCallPipeline,
    leads, queue, sessions, transcripts, analyses, recordings, outcomes, engine, telephony,
    finalizer, statusService, dispatcher, orchestrator, analysis, recording, createNova, loadAgent, agentProfiles, voiceSampler, routing, routingRepo, knowledge,
  };
}
export type Container = ReturnType<typeof buildContainer>;
