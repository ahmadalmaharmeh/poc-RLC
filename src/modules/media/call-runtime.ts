import type { AppConfig } from '../../config/env.js';
import type { Pool } from '../../db/pool.js';
import type { Logger } from '../../shared/logger.js';
import type { Metrics } from '../../shared/metrics.js';
import type { CallFinalizer } from '../calls/call-finalizer.js';
import type { CallSessionRepository } from '../calls/call-session.repository.js';
import type { LeadRepository } from '../leads/lead.repository.js';
import { ConversationContext } from '../nova/conversation-context.js';
import type { KnowledgeService } from '../knowledge/knowledge.service.js';
import type { RoutingService } from '../routing/routing.service.js';
import { NovaSonicSession, type NovaHandlers } from '../nova/nova-session.js';
import { SILENCE_END_MESSAGE, SILENCE_NUDGE_MESSAGE, WRAP_UP_MESSAGE, buildSystemPrompt, kickoffMessage } from '../nova/prompt-builder.js';
import { NOVA_TOOLS, ToolExecutor, type ToolOutcome } from '../nova/tools.js';
import { parsePolicy } from '../scheduler/campaign-policy.js';
import type { TelephonyProvider } from '../telephony/telephony.js';
import { verifyStreamToken } from '../telephony/stream-token.js';
import type { TranscriptRepository } from '../transcript/transcript.repository.js';
import { TranscriptCollector } from '../transcript/transcript-collector.js';
import { AudioAdapter } from './audio/audio-adapter.js';
import { SpeechDetector } from './audio/speech-detector.js';
import type { TwilioMessage } from './twilio-messages.js';
import type { AgentProfileSnapshot } from '../agents/agent-profile.repository.js';

export interface RuntimeDeps {
  cfg: AppConfig;
  pool: Pool;
  sessions: CallSessionRepository;
  leads: LeadRepository;
  transcripts: TranscriptRepository;
  finalizer: CallFinalizer;
  telephony: TelephonyProvider;
  metrics: Metrics;
  logger: Logger;
  /** Creates the Nova session; injected so the runtime is testable without Bedrock. */
  /** voiceId: the agent profile's voice for this call. */
  createNova(handlers: NovaHandlers, opts: { voiceId: string }): NovaSessionLike;
  loadAgent(agentProfileVersionId: string): Promise<AgentProfileSnapshot>;
  knowledge: KnowledgeService;
  routing: RoutingService;
}

export type NovaSessionLike = Pick<NovaSonicSession, 'start' | 'sendAudio' | 'sendUserText' | 'sendToolResult' | 'close'>;

type State = 'waiting_start' | 'starting' | 'live' | 'closing' | 'closed';

const GOODBYE_MARK = 'goodbye';
const TRANSFER_MARK = 'transfer';
/** Echoed by Twilio when an ordinary assistant turn has finished PLAYING (not just generating). */
const TURN_MARK = 'turn';

interface PendingTransfer {
  decisionId: string;
  displayName: string;
  phoneE164: string;
}

/**
 * Per-call orchestrator, one instance per Twilio media websocket.
 * Owns: audio bridge, Nova session, conversation context, tool execution, transcript, and teardown.
 */
export class CallRuntime {
  private state: State = 'waiting_start';
  private callSessionId = '';
  private callSid = '';
  private streamSid = '';
  private nova: NovaSessionLike | null = null;
  private audio: AudioAdapter;
  private transcript: TranscriptCollector | null = null;
  private tools: ToolExecutor | null = null;
  private context: ConversationContext | null = null;
  private log: Logger;
  private endRequested: { reason: string } | null = null;
  private pendingTransfer: PendingTransfer | null = null;
  private transferring = false;
  /** A route_to_buyer call is running (the routing decision is not back yet). */
  private routeInFlight = false;
  private timers: NodeJS.Timeout[] = [];
  private startedAt = Date.now();
  /** Silence watchdog: armed when a turn finished playing, cleared by any customer speech or assistant audio. */
  private silenceTimer: NodeJS.Timeout | null = null;
  private silenceNudged = false;
  private readonly speech = new SpeechDetector();
  /** Last moment the customer's voice was detected: the honest start point for "how long did they wait". */
  private lastVoiceAt: number | null = null;
  /** Latency probes: customer finished speaking (transcript arrived) -> first assistant audio byte. */
  private awaitingReplySince: number | null = null;
  private awaitingGreeting = true;
  private latencies: number[] = [];
  /** Caller ID this call was placed from; the transfer re-uses it. */
  private callerNumber: string | null = null;

  constructor(
    private readonly d: RuntimeDeps,
    private readonly sendToTwilio: (msg: object) => void,
    private readonly closeSocket: () => void,
  ) {
    this.audio = new AudioAdapter(d.cfg.NOVA_INPUT_SAMPLE_RATE, d.cfg.NOVA_OUTPUT_SAMPLE_RATE);
    this.log = d.logger;
  }

  async onTwilioMessage(msg: TwilioMessage): Promise<void> {
    switch (msg.event) {
      case 'start':
        return this.onStart(msg.start);
      case 'media':
        if (msg.media.track && msg.media.track !== 'inbound') return;
        return this.onMedia(msg.media.payload);
      case 'mark':
        if (msg.mark.name === GOODBYE_MARK) await this.hangup('agent_ended');
        if (msg.mark.name === TRANSFER_MARK) await this.transferNow();
        if (msg.mark.name === TURN_MARK) this.armSilenceTimer();
        return;
      case 'stop':
        return this.shutdown('stream_stop');
      default:
        return;
    }
  }

  async onSocketClosed(): Promise<void> {
    await this.shutdown('socket_closed');
  }

  // --------------------------------------------------------------------------------------------------------------

  private async onStart(start: { streamSid: string; callSid: string; customParameters: Record<string, string> }): Promise<void> {
    if (this.state !== 'waiting_start') return;
    this.state = 'starting';
    const { callSessionId = '', token = '' } = start.customParameters;

    if (!verifyStreamToken(this.d.cfg.STREAM_TOKEN_SECRET, callSessionId, token)) {
      this.log.warn({ callSid: start.callSid }, 'media stream rejected: bad token');
      this.state = 'closed';
      this.closeSocket();
      return;
    }
    this.callSessionId = callSessionId;
    this.callSid = start.callSid;
    this.streamSid = start.streamSid;
    this.log = this.d.logger.child({ callSessionId, callSid: start.callSid });

    try {
      const session = await this.d.sessions.getById(this.d.pool, callSessionId);
      if (!session) throw new Error('call session not found');
      this.callerNumber = session.callerNumber;
      // Independent lookups run in parallel: every millisecond here delays the greeting.
      const [lead, batchRes] = await Promise.all([
        this.d.leads.getById(this.d.pool, session.leadId),
        this.d.pool.query<{ campaign_id: string; agent_profile_version_id: string; policy_json: unknown; instructions: string | null }>(
          `SELECT b.id AS campaign_id, b.agent_profile_version_id, b.policy_json, b.instructions FROM call_queue_items q JOIN call_batches b ON b.id = q.batch_id WHERE q.id = $1`,
          [session.queueItemId],
        ),
      ]);
      if (!lead) throw new Error('lead not found');
      const batch = batchRes.rows[0]!;
      const policy = parsePolicy(batch.policy_json);
      const [agent] = await Promise.all([
        this.d.loadAgent(batch.agent_profile_version_id),
        this.d.sessions.markStreamStarted(this.d.pool, callSessionId, start.streamSid),
      ]);
      this.transcript = new TranscriptCollector(callSessionId, this.d.transcripts, this.d.pool, this.log);
      const context = new ConversationContext(lead);
      this.context = context;
      // Knowledge answers are scoped to this campaign's selection.
      this.tools = new ToolExecutor(context, { callSessionId, lead, campaignId: batch.campaign_id ?? null, knowledge: this.d.knowledge, routing: this.d.routing });

      this.nova = this.d.createNova(this.novaHandlers(), { voiceId: agent.voiceId });
      const systemPrompt = buildSystemPrompt({ agent: { name: agent.name, gender: agent.gender, persona: agent.systemPrompt }, instructions: batch.instructions, lead });
      await this.nova.start({ systemPrompt, tools: NOVA_TOOLS });
      this.nova.sendUserText(kickoffMessage(lead.firstName));

      this.state = 'live';

      const limitMs = Math.min(policy.maxCallSeconds, this.d.cfg.NOVA_MAX_SESSION_SECONDS) * 1000;
      this.timers.push(setTimeout(() => this.nova?.sendUserText(WRAP_UP_MESSAGE), Math.max(5000, limitMs - 45_000)));
      this.timers.push(setTimeout(() => void this.hangup('max_duration'), limitMs));
      this.d.metrics.count('CallStreamStarted');
    } catch (err) {
      this.log.error({ err }, 'failed to start call runtime');
      await this.hangup('startup_error');
    }
  }

  private onMedia(payload: string): void {
    // The gateway serialises messages per socket, so `start` has completed before the first `media` is handled.
    if (this.state !== 'live' || !this.nova) return;
    const pcm = this.audio.twilioToNova(payload);
    // The customer is talking: never interrupt them with a silence check-in (transcripts only arrive after they stop).
    if (this.speech.push(pcm)) {
      this.lastVoiceAt = Date.now();
      this.clearSilenceTimer();
    }
    this.nova.sendAudio(pcm);
  }

  private novaHandlers(): NovaHandlers {
    return {
      onSessionId: (id) => void this.d.sessions.setNovaSessionId(this.d.pool, this.callSessionId, id).catch(() => undefined),
      onAudio: (pcm) => {
        this.clearSilenceTimer();
        this.recordFirstAudio();
        for (const payload of this.audio.novaToTwilio(pcm)) {
          this.sendToTwilio({ event: 'media', streamSid: this.streamSid, media: { payload } });
        }
      },
      onText: ({ role, text, stage }) => {
        if (role === 'USER') {
          this.context?.noteUserTurn();
          this.clearSilenceTimer();
          this.silenceNudged = false;
          // Perceived latency starts when they stopped talking, not when the transcript arrived.
          this.awaitingReplySince = this.lastVoiceAt ?? Date.now();
        }
        this.transcript?.add(role, text, stage);
      },
      onInterrupted: () => {
        this.audio.resetOutput();
        this.sendToTwilio({ event: 'clear', streamSid: this.streamSid }); // stop playback of audio already queued at Twilio
        this.d.metrics.count('BargeIn');
      },
      onAssistantTurnEnd: () => {
        for (const payload of this.audio.flushOutput()) this.sendToTwilio({ event: 'media', streamSid: this.streamSid, media: { payload } });
        if (this.pendingTransfer) {
          // Let the assistant finish "connecting you now…", then bridge once Twilio confirms the audio has played.
          this.sendToTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name: TRANSFER_MARK } });
          this.timers.push(setTimeout(() => void this.transferNow(), 6000));
        } else if (this.endRequested) {
          // Twilio echoes the mark once all audio before it has played -> safe moment to hang up.
          this.sendToTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name: GOODBYE_MARK } });
          this.timers.push(setTimeout(() => void this.hangup('agent_ended'), 8000));
        } else {
          this.sendToTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name: TURN_MARK } });
        }
      },
      onToolUse: ({ toolUseId, name, input }) => this.handleToolUse(toolUseId, name, input),
      onError: (err) => {
        this.log.error({ err }, 'nova session error');
        this.d.metrics.count('NovaError');
        void this.hangup('nova_error');
      },
      onClose: () => {
        if (this.state === 'live') void this.hangup('nova_closed');
      },
    };
  }

  /**
   * Nova 2 Sonic calls tools asynchronously: it keeps listening and talking while a tool runs, may issue
   * several tool calls at once, and never cancels one. So every call must get exactly one answer
   * (even if the tool fails or hangs), and calls that would conflict are refused up front.
   */
  private handleToolUse(toolUseId: string, name: string, input: unknown): void {
    const refused = this.refuseConflictingTool(name);
    if (refused) {
      this.d.metrics.count('ToolRefused', 1, { tool: name });
      this.log.info({ tool: name, error: refused.error }, 'tool refused: conflicts with a call already in progress');
      this.nova?.sendToolResult(toolUseId, refused);
      return;
    }
    const isRoute = name === 'route_to_buyer';
    if (isRoute) this.routeInFlight = true;
    let answered = false;
    const answer = (result: unknown) => {
      if (answered) return;
      answered = true;
      this.nova?.sendToolResult(toolUseId, result);
    };
    const t0 = Date.now();
    const timer = setTimeout(() => {
      if (isRoute) this.routeInFlight = false;
      this.d.metrics.count('ToolTimeout', 1, { tool: name });
      this.log.warn({ tool: name, ms: Date.now() - t0 }, 'tool timed out; answered the model with a fallback');
      answer({ ok: false, error: 'tool_timeout', next_step: 'That took too long. Apologise briefly and offer a callback from a specialist.' });
    }, this.d.cfg.TOOL_TIMEOUT_MS ?? 8000);

    void (async () => {
      let outcome: ToolOutcome;
      try {
        outcome = await this.tools!.execute(name, input);
      } catch (err) {
        this.log.error({ err, tool: name }, 'tool failed');
        outcome = { result: { ok: false, error: 'tool_failed', next_step: 'Apologise briefly and offer a callback from a specialist.' } };
      }
      clearTimeout(timer);
      const toolMs = Date.now() - t0;
      this.d.metrics.timing('ToolLatency', toolMs);
      this.log.info({ tool: name, ok: outcome.result.ok, action: outcome.result.action, ms: toolMs, late: answered }, 'tool executed');
      // What the customer said stays true even if the answer came late.
      if (outcome.collectedPatch) {
        void this.d.sessions.mergeCollected(this.d.pool, this.callSessionId, outcome.collectedPatch).catch((err) => this.log.error({ err }, 'persist collected info failed'));
      }
      if (answered || this.state === 'closed' || this.state === 'closing') {
        // The model already moved on (timeout) or the call is over: never act on a stale decision.
        if (outcome.transfer) this.supersede(outcome.transfer.decisionId);
        return;
      }
      if (isRoute) this.routeInFlight = false;
      if (outcome.endCall) this.endRequested = outcome.endCall;
      if (outcome.transfer) this.pendingTransfer = { decisionId: outcome.transfer.decisionId, displayName: outcome.transfer.displayName, phoneE164: outcome.transfer.phoneE164 };
      answer(outcome.result);
    })();
  }

  /** One transfer at a time, and a call that is ending is never transferred (nor a transferring call ended). */
  private refuseConflictingTool(name: string): { ok: false; error: string; next_step: string } | null {
    const transferActive = this.routeInFlight || this.pendingTransfer !== null || this.transferring;
    if (name === 'route_to_buyer') {
      if (this.endRequested) {
        return { ok: false, error: 'call_ending', next_step: 'The call is already ending, so no transfer. Finish your goodbye in one short sentence.' };
      }
      if (transferActive) {
        const to = this.pendingTransfer ? ` to ${this.pendingTransfer.displayName}` : '';
        return {
          ok: false, error: 'transfer_already_in_progress',
          next_step: `A transfer${to} is already being arranged. Do NOT call route_to_buyer again. If the customer now wants something else, tell them the specialist can help with that too.`,
        };
      }
    }
    if (name === 'end_call' && transferActive) {
      return { ok: false, error: 'transfer_in_progress', next_step: 'You are connecting the customer to a specialist. Do NOT end the call; ask them to stay on the line.' };
    }
    return null;
  }

  private supersede(decisionId: string): void {
    this.d.metrics.count('RoutingSuperseded');
    this.log.warn({ decisionId }, 'routing decision superseded (arrived after its time limit or after the call ended)');
    void this.d.routing.markStatus(decisionId, 'superseded').catch((err) => this.log.error({ err, decisionId }, 'mark routing decision superseded failed'));
  }

  /** Measures how long the customer waited for the assistant to start speaking. */
  private recordFirstAudio(): void {
    const now = Date.now();
    if (this.awaitingGreeting) {
      this.awaitingGreeting = false;
      const ms = now - this.startedAt;
      this.d.metrics.timing('GreetingLatency', ms);
      this.log.info({ ms }, 'greeting started');
    } else if (this.awaitingReplySince !== null) {
      const ms = now - this.awaitingReplySince;
      this.latencies.push(ms);
      this.d.metrics.timing('ResponseLatency', ms);
      this.log.info({ ms }, 'response latency');
    }
    this.awaitingReplySince = null;
  }

  /** Customer heard the whole turn and says nothing: check in once, then end politely. */
  private armSilenceTimer(): void {
    if (this.state !== 'live' || this.transferring || this.endRequested || this.pendingTransfer) return;
    this.clearSilenceTimer();
    const nudge = !this.silenceNudged;
    const seconds = nudge ? this.d.cfg.SILENCE_NUDGE_SECONDS : this.d.cfg.SILENCE_HANGUP_SECONDS;
    this.silenceTimer = setTimeout(() => {
      this.silenceTimer = null;
      if (this.state !== 'live') return;
      this.log.info({ nudge }, 'customer silent');
      this.d.metrics.count(nudge ? 'SilenceNudge' : 'SilenceHangup');
      this.silenceNudged = true;
      this.nova?.sendUserText(nudge ? SILENCE_NUDGE_MESSAGE : SILENCE_END_MESSAGE);
    }, seconds * 1000);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  /** Bridge the live call to the buyer chosen by the routing engine. Idempotent (mark echo + fallback timer may both fire). */
  private async transferNow(): Promise<void> {
    const t = this.pendingTransfer;
    if (!t || this.transferring || this.state === 'closed') return;
    this.transferring = true;
    this.pendingTransfer = null;
    const base = this.d.cfg.PUBLIC_BASE_URL.replace(/\/$/, '');
    try {
      await this.d.routing.markTransferring(t.decisionId);
      await this.d.telephony.transfer({
        callSid: this.callSid,
        to: t.phoneE164,
        callerId: this.callerNumber ?? undefined,
        actionUrl: `${base}/twilio/dial-status?callSessionId=${this.callSessionId}&decisionId=${t.decisionId}`,
      });
      this.d.metrics.count('TransferStarted');
      this.log.info({ decisionId: t.decisionId, to: t.displayName }, 'transfer started');
      // Twilio now replaces the stream with <Dial>; the resulting `stop` event runs the normal shutdown.
    } catch (err) {
      this.log.error({ err, decisionId: t.decisionId }, 'transfer failed; ending call');
      this.d.metrics.count('TransferFailed');
      await this.d.routing.markStatus(t.decisionId, 'failed').catch(() => undefined);
      this.transferring = false;
      await this.hangup('transfer_failed');
    }
  }

  private async hangup(reason: string): Promise<void> {
    if (this.state === 'closed' || this.state === 'closing' || this.transferring) return;
    this.log.info({ reason }, 'hanging up');
    if (this.callSid) await this.d.telephony.hangup(this.callSid).catch((err) => this.log.warn({ err }, 'hangup failed'));
    await this.shutdown(reason);
    this.closeSocket();
  }

  /** Idempotent teardown: close Nova, flush transcript, record stream end, try to finalize. */
  private async shutdown(reason: string): Promise<void> {
    if (this.state === 'closed' || this.state === 'closing') return;
    this.state = 'closing';
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.clearSilenceTimer();
    if (this.latencies.length) {
      const sorted = [...this.latencies].sort((a, b) => a - b);
      const p = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
      this.log.info({ turns: sorted.length, p50: p(0.5), p90: p(0.9), max: sorted.at(-1) }, 'call latency summary');
    }
    try {
      await this.nova?.close();
      const completeness = (await this.transcript?.flush()) ?? 'incomplete';
      if (this.callSessionId) {
        await this.d.sessions.markStreamClosed(this.d.pool, this.callSessionId, completeness);
        await this.d.finalizer.tryFinalize(this.callSessionId);
      }
      this.d.metrics.timing('CallStreamDuration', Date.now() - this.startedAt);
    } catch (err) {
      this.log.error({ err, reason }, 'shutdown error');
    } finally {
      this.state = 'closed';
    }
  }
}
