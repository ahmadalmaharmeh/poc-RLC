import { z } from 'zod';
import { KNOWLEDGE_TOPICS } from '../modules/knowledge/knowledge.service.js';
import { INTENTS, conditionsSchema } from '../modules/routing/routing-engine.js';
import { PROMPT_PLACEHOLDERS, unknownPlaceholders } from '../modules/nova/prompt-builder.js';
import { GENDERS, VOICE_IDS, VOICES } from '../modules/nova/voices.js';
import { campaignPolicySchema } from '../modules/scheduler/campaign-policy.js';

/**
 * Request/response contracts of the ops API. These zod schemas validate requests at runtime AND generate the
 * OpenAPI document, so the docs cannot drift from the behaviour.
 */

const Json = z.record(z.string(), z.unknown());
const Iso = z.string().meta({ format: 'date-time', example: '2026-12-15T12:00:00.000Z' });
export const E164 = z.string().regex(/^\+[1-9]\d{6,14}$/, 'Phone must be E.164, e.g. +962791234567').meta({ example: '+962791234567' });
const Timezone = z
  .string()
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'Unknown IANA timezone')
  .meta({ example: 'Asia/Amman' });
const Region = z.string().trim().min(1).max(60).meta({ example: 'Amman' });
const Country = z.string().regex(/^[A-Z]{2}$/, 'ISO 3166-1 alpha-2, e.g. JO, US').meta({ example: 'JO' });
const Hour = z.number().int().min(0).max(24);

export const IdParams = z.object({ id: z.uuid() });
export const Limit = z.coerce.number().int().min(1).max(200).default(50);
export const ErrorBody = z
  .object({ error: z.string(), message: z.string(), details: z.unknown().optional() })
  .meta({ id: 'Error', example: { error: 'not_found', message: 'call not found' } });

/** Standard error responses, merged into each route's `response`. */
export const errors = (...codes: (400 | 401 | 404 | 409 | 422 | 503)[]) => Object.fromEntries(codes.map((c) => [c, ErrorBody]));

// ------------------------------------------------------------------------------------------------ system
export const SystemInfo = z.object({
  service: z.string(),
  telephonyMode: z.enum(['twilio', 'simulated']).describe('twilio = real calls. simulated = no Twilio API calls (used with the call simulator).'),
  postCallEnabled: z.boolean(),
  publicBaseUrl: z.string().describe('Twilio webhooks and the media WebSocket are built from this URL. It must reach this server.'),
  twilioFromNumber: z.string(),
  nova: z.object({ modelId: z.string(), voiceId: z.string(), endpointingSensitivity: z.string(), temperature: z.number(), maxSessionSeconds: z.number() }),
  silence: z.object({ nudgeSeconds: z.number(), hangupSeconds: z.number() }),
  orchestrator: z.object({
    engine: z.enum(['temporal', 'legacy']).describe('temporal = a durable workflow per lead drives dialling, retries and timeouts.'),
    temporalAddress: z.string().nullable(), temporalNamespace: z.string().nullable(), taskQueue: z.string().nullable(), uiUrl: z.string().nullable(),
  }),
  intents: z.array(z.string()),
  knowledgeTopics: z.array(z.string()),
  serverTime: Iso,
});

// ------------------------------------------------------------------------------------------------ agent profiles
const placeholderList = PROMPT_PLACEHOLDERS.map((p) => `{{${p}}}`).join(', ');
/** A prompt template: unknown placeholders are rejected because they would silently render as empty text. */
const PromptTemplate = (min: number) =>
  z.string().trim().min(min).max(8000).superRefine((text, ctx) => {
    const bad = unknownPlaceholders(text);
    if (bad.length) ctx.addIssue({ code: 'custom', message: `unknown placeholder(s): ${bad.map((b) => `{{${b}}}`).join(', ')}. Allowed: ${placeholderList}` });
  });

const Gender = z.enum(GENDERS).describe('Sets how the agent refers to itself (matters in gendered languages such as Arabic) and which voices fit.');
const VoiceId = z.enum(VOICE_IDS).describe(`Nova Sonic voice. Must match the gender: ${VOICES.map((v) => `${v.id} (${v.gender})`).join(', ')}. Omitted = the gender's default.`);

export const Voice = z.object({ id: z.string(), gender: Gender, label: z.string(), accent: z.string() }).meta({ id: 'Voice' });

export const AgentProfile = z
  .object({
    id: z.uuid().describe('The VERSION id. Campaigns pin this.'),
    profileId: z.uuid().describe('Stable id of the profile across its versions.'),
    version: z.number().int(),
    latest: z.boolean().describe('True for the newest version of its profile.'),
    name: z.string().describe('The name the agent introduces itself with.'),
    gender: Gender,
    voiceId: z.string(),
    description: z.string().nullable(),
    systemPrompt: z.string().describe('Persona prompt (who the agent is and how it behaves).'),
    isActive: z.boolean(),
    createdAt: Iso,
  })
  .meta({ id: 'AgentProfile' });

const agentFields = {
  name: z.string().trim().min(1).max(60).describe('What the agent calls itself on the phone, e.g. "Adam".'),
  gender: Gender,
  voiceId: VoiceId.optional(),
  description: z.string().trim().max(200).nullable().optional().describe('Internal note: what this agent is for.'),
  systemPrompt: PromptTemplate(20).describe(
    `Persona: tone, manner, the team the agent speaks for. Keep campaign goals out of it; they belong in the campaign's instructions. Placeholders: ${placeholderList}. The agent's name and gender, the voice style and the non-negotiable guardrails are added by the server.`,
  ),
};
export const AgentProfileCreate = z.object(agentFields).meta({
  example: {
    name: 'Adam',
    gender: 'male',
    voiceId: 'matthew',
    description: 'Calm follow-up agent for declined applications',
    systemPrompt: 'You are a calm, professional assistant calling on behalf of the lending team. You are warm but brief, you never pressure the customer, and you keep the conversation focused on helping them.',
  },
});
export const AgentProfileVersionCreate = z
  .object({
    name: agentFields.name.optional(), gender: Gender.optional(), voiceId: VoiceId.optional(),
    description: agentFields.description, systemPrompt: agentFields.systemPrompt.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'change at least one field' })
  .meta({ example: { systemPrompt: 'You are a calm, professional assistant calling on behalf of the lending team. Speak a little more slowly and always thank the customer for their time.' } });
export const ProfileIdParams = z.object({ profileId: z.uuid() });

// ------------------------------------------------------------------------------------------------ campaigns
const Policy = campaignPolicySchema;
const CampaignStatus = z.enum(['active', 'paused', 'completed', 'cancelled']);
const Instructions = PromptTemplate(1)
  .nullable()
  .describe(`What THIS campaign's calls are about: the goal, what to ask, what to offer. Added to the agent's persona; it cannot relax the guardrails. Placeholders: ${placeholderList}.`);

export const CampaignKnowledgeInput = z
  .object({
    scope: z.enum(['all', 'selected']).optional().describe('`all` = the live library (latest approved version per topic). `selected` = ONLY the articles listed here. Default: `selected` when any article is given, else `all`.'),
    articleIds: z.array(z.uuid()).max(100).default([]).describe('Existing article versions to use (from `GET /v1/knowledge-articles`). Each is pinned: publishing a newer version later does not change this campaign.'),
    newArticles: z.array(z.lazy(() => ArticleCreate)).max(30).default([]).describe('New answers to publish to the library and use in this campaign.'),
  })
  .refine((k) => k.scope !== 'selected' || k.articleIds.length + k.newArticles.length > 0, { message: 'scope "selected" needs at least one article' });

export const CallerIdInput = z
  .object({
    mode: z.enum(['fixed', 'local_presence']).default('fixed').describe('`fixed`: every call from `phoneNumberId`. `local_presence`: per lead, a number in the lead\'s region, else the closest by area code, else `phoneNumberId`.'),
    phoneNumberId: z.uuid().nullable().optional().describe('From `GET /v1/phone-numbers`. Omitted/null = the platform default (`TWILIO_FROM_NUMBER`).'),
  });

const BuyerNamesInput = z
  .array(z.object({
    buyerId: z.uuid().describe('From `GET /v1/buyers`.'),
    displayName: z.string().trim().min(1).max(120).describe('What the AI calls this buyer on the call, e.g. "our mortgage specialist".'),
  }))
  .max(100)
  .describe('What the AI calls each buyer in THIS campaign ("I\'m connecting you to <displayName> now"). Buyers and routing are unchanged. A buyer not listed, or listed with its default name, uses the default.');

export const Campaign = z
  .object({
    id: z.uuid(), name: z.string(), createdBy: z.string(), status: CampaignStatus, policy: Json, createdAt: Iso,
    agentProfileVersionId: z.uuid(),
    agentProfile: z.object({
      id: z.uuid(), profileId: z.uuid(), name: z.string(), gender: Gender, voiceId: z.string(),
      version: z.number().int(), latestVersion: z.number().int().describe('When higher than `version`, a newer version of this agent exists.'),
    }),
    instructions: z.string().nullable().describe('Campaign instructions, layered on the agent\'s persona.'),
    buyers: z.array(z.object({
      id: z.uuid(), name: z.string(), defaultDisplayName: z.string(),
      displayName: z.string().describe('What the AI says in this campaign.'), custom: z.boolean().describe('true = this campaign renamed it.'), active: z.boolean(),
    })).describe('Every active buyer (plus any renamed one) with the name the AI uses for it in this campaign.'),
    knowledge: z.object({
      scope: z.enum(['all', 'selected']),
      articles: z.array(z.object({ id: z.uuid(), topic: z.string(), title: z.string(), version: z.number().int(), approved: z.boolean() })).describe('Pinned articles (scope `selected`).'),
    }),
    callerId: z.object({
      mode: z.enum(['fixed', 'local_presence']),
      phoneNumber: z.object({ id: z.uuid(), e164: z.string(), label: z.string(), active: z.boolean() }).nullable().describe('null = platform default number.'),
    }),
    queue: z.record(z.string(), z.number()).optional().describe('Queue items per status, e.g. {"pending": 3, "completed": 10}'),
  })
  .meta({ id: 'Campaign' });

export const CampaignCreate = z
  .object({
    name: z.string().min(1).max(120),
    createdBy: z.string().min(1).max(100).default('ops-api'),
    agentProfileVersionId: z.uuid().describe('Who calls: an agent profile version from `GET /v1/agent-profiles` (usually the one with `latest: true`). Pinned: later versions do not change this campaign until you switch.'),
    instructions: Instructions.optional(),
    policy: Policy.prefault({}).describe('Calling policy. Omitted fields take defaults. The calling window is in the LEAD\'s timezone.'),
    knowledge: CampaignKnowledgeInput.prefault({}),
    callerId: CallerIdInput.prefault({}),
    buyerNames: BuyerNamesInput.default([]),
    leadIds: z.array(z.uuid()).max(500).default([]).describe('Leads to queue in this campaign. Each gets a durable call workflow, dialled at `startAt`.'),
    startAt: z.iso.datetime({ offset: true }).optional().describe('When the queued leads may be dialled. Default: now.'),
  })
  .meta({
    example: {
      name: 'income-recheck-amman-dec',
      agentProfileVersionId: '00000000-0000-4000-8000-000000000000',
      instructions:
        "Context: {{first_name}}'s loan application was not approved because {{rejection_reason}}.\nGoal: find out whether their income has changed, confirm the new figure, ask whether they have proof of income, and connect them to a specialist if they want to reapply.",
      policy: { maxAttempts: 3, retryBackoffMinutes: [30, 240, 1440], maxConcurrentCalls: 2, callingWindow: { startHour: 9, endHour: 21 }, maxCallSeconds: 300 },
      knowledge: {
        articleIds: [],
        newArticles: [{ topic: 'processing_time', title: 'Review time (Dec campaign)', keywords: ['how long', 'days', 'when'], answer: 'Once we receive your documents, a review usually takes two to three business days.' }],
      },
      callerId: { mode: 'local_presence', phoneNumberId: null },
      leadIds: [],
    },
  });

export const CampaignCreateResult = Campaign.extend({
  leads: z.object({
    enqueued: z.number().int(),
    skippedDoNotCall: z.array(z.uuid()).describe('Leads not queued because they are marked do-not-call.'),
    workflowsStarted: z.number().int(),
    items: z.array(z.lazy(() => QueueItem)),
  }),
}).meta({ id: 'CampaignCreateResult' });

export const CampaignPatch = z
  .object({
    name: z.string().min(1).max(120).optional(),
    status: CampaignStatus.optional(),
    policy: Policy.optional(),
    agentProfileVersionId: z.uuid().optional().describe('Switch the agent (or move to a newer version of it). Calls in progress keep their agent.'),
    instructions: Instructions.optional().describe('Replaces the campaign instructions; null clears them.'),
    knowledge: CampaignKnowledgeInput.optional().describe('Replaces the campaign\'s knowledge selection.'),
    callerId: CallerIdInput.optional(),
    buyerNames: BuyerNamesInput.optional().describe('Replaces all of the campaign\'s buyer names; [] = defaults everywhere.'),
  })
  .meta({ example: { status: 'paused' } });
export const CampaignLeadsBody = z.object({
  leadIds: z.array(z.uuid()).min(1).max(500),
  dueAt: z.iso.datetime({ offset: true }).optional(),
});

// ------------------------------------------------------------------------------------------------ phone numbers
export const PhoneNumberDto = z
  .object({ id: z.uuid(), e164: z.string(), label: z.string(), country: z.string().nullable(), region: z.string().nullable(), active: z.boolean(), createdAt: Iso })
  .meta({ id: 'PhoneNumber' });
export const PhoneNumberCreate = z
  .object({
    e164: E164.describe('A Twilio number of this account or a verified caller ID. Checked against the Twilio account.'),
    label: z.string().min(1).max(80),
    country: Country.optional(),
    region: Region.optional().describe('State / region the number is local to; local presence matches it with the lead\'s `region`.'),
    active: z.boolean().default(true),
  })
  .meta({ example: { e164: '+12145550100', label: 'Dallas local', country: 'US', region: 'TX' } });
export const PhoneNumberPatch = z
  .object({ label: z.string().min(1).max(80), country: Country.nullable(), region: Region.nullable(), active: z.boolean() })
  .partial()
  .meta({ example: { region: 'TX' } });
export const CallerIdPreview = z.object({
  leadId: z.uuid(), from: z.string(), phoneNumberId: z.uuid().nullable(),
  source: z.enum(['region', 'area_code', 'country', 'campaign_number', 'platform_default']).describe('Why this number was chosen.'),
});

// ------------------------------------------------------------------------------------------------ leads
export const Lead = z
  .object({
    id: z.uuid(), firstName: z.string(), fullName: z.string(), phoneE164: z.string(), locale: z.string(), timezone: z.string(),
    region: z.string().nullable(), country: z.string().nullable(),
    rejectionCode: z.string(), rejectionReason: z.string(), rejectionCriteria: Json, reportedData: Json,
    status: z.string(), doNotCall: z.boolean(), createdAt: Iso, updatedAt: Iso,
  })
  .meta({ id: 'Lead' });
export const LeadCreate = z
  .object({
    firstName: z.string().min(1).max(60).describe('How the AI addresses the customer and confirms identity.'),
    fullName: z.string().min(1).max(120).optional(),
    phoneE164: E164.describe('Number to call. Use only numbers you own or have consent to call.'),
    locale: z.string().min(2).max(10).default('en-US'),
    timezone: Timezone.default('UTC').describe('IANA timezone. The campaign calling window is evaluated in it.'),
    region: Region.optional().describe('State / province / region (e.g. "TX", "Amman"). Local-presence campaigns dial this lead from a number in the same region.'),
    country: Country.optional(),
    rejectionCode: z.string().min(1).max(60).default('INCOME_BELOW_REQUIREMENT').describe('Drives routing rules (rejection_codes condition).'),
    rejectionReason: z.string().min(1).max(300).default('your reported monthly income was below the requirement').describe('Spoken by the AI, so write it in plain words.'),
    rejectionCriteria: Json.default({}).describe('Values the knowledge answers can reference, e.g. {"required_monthly_income": 1500}.'),
    reportedData: Json.default({}).describe('What the customer originally reported, e.g. {"monthly_income": 1200}.'),
  })
  .meta({
    example: {
      firstName: 'Ahmad', phoneE164: '+962791234567', timezone: 'Asia/Amman', region: 'Amman', country: 'JO', rejectionCode: 'INCOME_BELOW_REQUIREMENT',
      rejectionReason: 'your reported monthly income was below the requirement',
      rejectionCriteria: { required_monthly_income: 1500 }, reportedData: { monthly_income: 1200 },
    },
  });
export const LeadPatch = z
  .object({
    firstName: z.string().min(1).max(60), fullName: z.string().min(1).max(120), phoneE164: E164, locale: z.string().min(2).max(10),
    timezone: Timezone, region: Region.nullable(), country: Country.nullable(),
    rejectionReason: z.string().min(1).max(300), rejectionCriteria: Json, reportedData: Json,
    status: z.string().min(1).max(40), doNotCall: z.boolean(),
  })
  .partial()
  .meta({ example: { doNotCall: false, firstName: 'Ahmad' } });
export const LeadQuery = z.object({
  phone: E164.optional(),
  q: z.string().trim().min(1).max(60).optional().describe('Search by name or phone (contains, case-insensitive).'),
  limit: Limit,
});

// ------------------------------------------------------------------------------------------------ queue
const QueueStatus = z.enum(['pending', 'claimed', 'calling', 'awaiting_analysis', 'completed', 'exhausted', 'manual_review', 'cancelled']);
export const QueueItem = z
  .object({
    id: z.uuid(), campaignId: z.uuid(), leadId: z.uuid(), status: QueueStatus.or(z.string()), attempts: z.number().int(),
    nextAttemptAt: Iso, lastOutcome: z.string().nullable().describe('transferred | callback_requested | call_completed | no_answer | ...'), updatedAt: Iso,
  })
  .meta({ id: 'QueueItem' });
export const EnqueueBody = z
  .object({
    leadIds: z.array(z.uuid()).min(1).max(500),
    dueAt: z.iso.datetime({ offset: true }).optional().describe('When the worker may dial. Default: now.'),
  })
  .meta({ example: { leadIds: ['00000000-0000-0000-0000-000000000000'] } });
export const EnqueueResult = z.object({
  enqueued: z.number().int(),
  skippedBusy: z.number().int().describe('Leads currently being dialled, left untouched.'),
  workflowsStarted: z.number().int().describe('New Temporal workflows started (0 with ORCHESTRATOR=legacy: the worker polls).'),
  workflowsAlreadyRunning: z.number().int(),
  items: z.array(QueueItem),
});
export const WorkflowView = z
  .object({
    engine: z.literal('temporal'), workflowId: z.string(), runId: z.string(),
    status: z.string().describe('RUNNING | COMPLETED | TERMINATED | FAILED | ...'), startTime: Iso.nullable(), closeTime: Iso.nullable(),
    uiUrl: z.string().describe('Temporal Web UI: full event history (timers, activities, signals).'),
    state: z.unknown().describe('Live state from the workflow query: phase, waitingUntil, attempts, result.'),
  })
  .meta({ id: 'WorkflowView' });
export const StopBody = z.object({ reason: z.string().min(1).max(200).default('stopped_by_operator') }).meta({ example: { reason: 'customer asked not to be called' } });
export const QueueQuery = z.object({ campaignId: z.uuid().optional(), leadId: z.uuid().optional(), status: QueueStatus.optional(), limit: Limit });
export const RequeueBody = z
  .object({ dueAt: z.iso.datetime({ offset: true }).optional(), resetAttempts: z.boolean().default(true) })
  .meta({ example: { resetAttempts: true } });

// ------------------------------------------------------------------------------------------------ calls
export const CallNowBody = z
  .object({
    leadId: z.uuid(),
    campaignId: z.uuid().describe('Persona + policy to use. The campaign must be active.'),
  })
  .meta({ example: { leadId: '00000000-0000-0000-0000-000000000000', campaignId: '00000000-0000-0000-0000-000000000000' } });
export const CallNowResult = z
  .object({
    status: z.literal('placed'),
    callSessionId: z.uuid(),
    twilioCallSid: z.string(),
    queueItemId: z.uuid(),
    workflowId: z.string().nullable().describe('Temporal workflow driving this lead (null with ORCHESTRATOR=legacy).'),
    temporalUiUrl: z.string().nullable().describe('Open in a browser to watch the workflow history.'),
    next: z.string().describe('Where to follow the call.'),
  })
  .meta({ id: 'CallPlaced' });
export const CallSummary = z
  .object({
    id: z.uuid(), leadId: z.uuid(), leadName: z.string().nullable(), queueItemId: z.uuid(), attemptNumber: z.number().int(),
    status: z.string().describe('initiated | ringing | in_progress | completed | no_answer | busy | failed | cancelled'),
    twilioCallSid: z.string().nullable(), startedAt: Iso.nullable(), endedAt: Iso.nullable(), durationSeconds: z.number().nullable(),
    terminationReason: z.string().nullable(), transcriptStatus: z.string(), finalized: z.boolean(),
    outcome: z.string().nullable().describe('Queue outcome once finalized: transferred | callback_requested | call_completed | ...'),
    collectedInformation: Json.describe('Validated facts the AI recorded, e.g. {"monthly_income": 1800, "proof_available": true}'),
    recordingStatus: z.enum(['pending', 'stored', 'failed']).nullable().describe('null = the call was not recorded.'),
    insights: z
      .object({
        status: z.enum(['pending', 'processing', 'completed', 'skipped', 'failed']),
        headline: z.string().nullable(),
        sentiment: z.enum(['positive', 'neutral', 'negative', 'mixed']).nullable(),
        agentScore: z.number().nullable().describe('Mean of the agent scorecard (1-5).'),
      })
      .nullable()
      .describe('AI insights at a glance. null = not analysed (CALL_INSIGHTS_ENABLED off, or the call predates it).'),
    createdAt: Iso,
  })
  .meta({ id: 'CallSummary' });
export const TranscriptLine = z.object({ sequence: z.number().int(), speaker: z.enum(['customer', 'assistant']), text: z.string(), stage: z.string(), at: Iso }).meta({ id: 'TranscriptLine' });
const TraceEntry = z.object({ rule: z.string(), priority: z.number(), matched: z.boolean(), detail: z.string() });
export const RoutingDecisionDto = z
  .object({
    id: z.uuid(), intent: z.string(), customerRequest: z.string().nullable(), action: z.string(),
    status: z.string().describe('decided | transferring | connected | buyer_no_answer | failed | callback_requested | skipped | superseded (overtaken: arrived after its time limit or after the call ended)'),
    rule: z.string().nullable(), buyer: z.string().nullable(), reasons: z.array(z.string()), trace: z.array(TraceEntry), createdAt: Iso, updatedAt: Iso,
  })
  .meta({ id: 'RoutingDecision' });
export const CallDetail = CallSummary.extend({
  transcript: z.array(TranscriptLine),
  routingDecisions: z.array(RoutingDecisionDto),
  followUps: z.array(z.object({ id: z.uuid(), kind: z.string(), dueAt: Iso, status: z.string() })),
}).meta({ id: 'CallDetail' });
export const CallRecording = z
  .object({
    status: z.enum(['not_recorded', 'pending', 'stored', 'failed']).describe('pending = Twilio finished, archiving to the bucket is in progress.'),
    recordingId: z.uuid().nullable(),
    durationSeconds: z.number().nullable(),
    channels: z.number().int().nullable().describe('2 = dual channel (one speaker per channel).'),
    sizeBytes: z.number().nullable(),
    contentType: z.string().nullable(),
    startedAt: Iso.nullable().describe('When recording started: aligns transcript timestamps with the audio timeline.'),
    storedAt: Iso.nullable(),
    attempts: z.number().int(),
    error: z.string().nullable(),
    playbackUrl: z.string().nullable().describe('Signed, expiring link for <audio src>. Supports HTTP Range (seeking).'),
    downloadUrl: z.string().nullable(),
    expiresAt: Iso.nullable(),
    recordingEnabled: z.boolean().describe('RECORDING_ENABLED on this server.'),
  })
  .meta({ id: 'CallRecording' });

const Quote = z.string().nullable();
export const CallInsightsBody = z.object({
  headline: z.string(),
  summary: z.string(),
  outcome: z.object({ result: z.string(), detail: z.string() }),
  customer: z.object({ sentiment: z.string(), sentiment_trend: z.string(), interest_level: z.string(), sentiment_evidence: Quote }),
  key_points: z.array(z.string()),
  customer_needs: z.array(z.object({ need: z.string(), addressed: z.boolean() })),
  objections: z.array(z.object({ objection: z.string(), handling: z.string(), quote: Quote })),
  facts: z.array(z.object({ label: z.string(), value: z.string(), quote: Quote })),
  next_actions: z.array(z.object({ action: z.string(), owner: z.string(), priority: z.string(), due: z.string().nullable() })),
  agent_scorecard: z.array(z.object({ criterion: z.string(), score: z.number(), note: z.string() })),
  compliance_flags: z.array(z.object({ type: z.string(), severity: z.string(), detail: z.string(), quote: Quote })),
  coaching_tips: z.array(z.string()),
  evidence: z.object({ checked: z.number().int(), verified: z.number().int() }),
});
export const CallInsights = z
  .object({
    status: z.enum(['not_analyzed', 'pending', 'processing', 'completed', 'skipped', 'failed']),
    modelId: z.string().nullable(),
    promptVersion: z.string().nullable(),
    overallScore: z.number().nullable(),
    insights: CallInsightsBody.nullable(),
    validationFlags: z.array(z.string()).describe('e.g. unverified_quote:facts.2 = a quote the model gave was not found in the transcript and was removed.'),
    skipReason: z.string().nullable(),
    error: z.string().nullable(),
    attempts: z.number().int(),
    usage: z.object({ inputTokens: z.number().nullable(), outputTokens: z.number().nullable(), latencyMs: z.number().nullable() }),
    analyzedAt: Iso.nullable(),
    updatedAt: Iso.nullable(),
    insightsEnabled: z.boolean().describe('CALL_INSIGHTS_ENABLED on this server.'),
  })
  .meta({ id: 'CallInsights' });
export const CallQuery = z.object({ leadId: z.uuid().optional(), campaignId: z.uuid().optional(), status: z.string().optional(), limit: Limit });
export const AuditEvent = z.object({ type: z.string(), payload: Json, at: Iso });

// ------------------------------------------------------------------------------------------------ buyers
export const Buyer = z
  .object({
    id: z.uuid(), name: z.string(), displayName: z.string(), phoneE164: z.string().nullable(), timezone: z.string(),
    hoursStart: z.number().int(), hoursEnd: z.number().int(), maxConcurrentTransfers: z.number().int(), active: z.boolean(), createdAt: Iso,
    activeTransfers: z.number().int().describe('Transfers in flight right now (counted against maxConcurrentTransfers).'),
    availableNow: z.boolean(),
    unavailableReasons: z.array(z.string()).describe('Why a transfer would not go to this buyer right now (empty = available).'),
  })
  .meta({ id: 'Buyer' });
const BuyerFields = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/, 'lowercase letters, digits and dashes').describe('Stable key used in logs and reports.'),
  displayName: z.string().min(1).max(120).describe('How the AI refers to them out loud, e.g. "our appeals specialist".'),
  phoneE164: E164.nullable().default(null).describe('Number the live call is bridged to. null = never transferable (rules fall back to callback).'),
  timezone: Timezone.default('UTC'),
  hoursStart: Hour.default(9).describe('Business hours start (local hour, inclusive).'),
  hoursEnd: Hour.default(18).describe('Business hours end (local hour, exclusive).'),
  maxConcurrentTransfers: z.number().int().min(1).max(100).default(1),
  active: z.boolean().default(true),
});
export const BuyerCreate = BuyerFields.meta({
  example: { name: 'appeals-desk', displayName: 'our appeals specialist', phoneE164: '+962791234567', timezone: 'Asia/Amman', hoursStart: 8, hoursEnd: 22, maxConcurrentTransfers: 1 },
});
export const BuyerPatch = BuyerFields.omit({ name: true })
  .extend({ phoneE164: E164.nullable() })
  .partial()
  .meta({ example: { phoneE164: '+962791234567', hoursStart: 8, hoursEnd: 22 } });

// ------------------------------------------------------------------------------------------------ routing rules
const RuleAction = z.enum(['transfer', 'callback', 'handled_by_ai']);
export const Rule = z
  .object({
    id: z.uuid(), name: z.string(), priority: z.number().int(), conditions: Json, action: RuleAction, buyerId: z.uuid().nullable(),
    buyerName: z.string().nullable(), fallbackAction: z.enum(['callback', 'handled_by_ai']), active: z.boolean(),
    conditionsValid: z.boolean().describe('false = the engine skips this rule (never treated as a wildcard).'), createdAt: Iso,
  })
  .meta({ id: 'RoutingRule' });
const RuleFields = z.object({
  name: z.string().min(1).max(120),
  priority: z.number().int().min(0).max(10000).describe('Lower is evaluated first. The first matching rule wins.'),
  conditions: conditionsSchema.default({}).describe('All conditions are ANDed. An absent condition matches anything. Income conditions never match when the income is unknown.'),
  action: RuleAction.default('transfer'),
  buyerId: z.uuid().nullable().optional().describe('Required when action = transfer.'),
  fallbackAction: z.enum(['callback', 'handled_by_ai']).default('callback').describe('Used when the buyer is closed, busy or has no phone.'),
  active: z.boolean().default(true),
});
export const RuleCreate = RuleFields.refine((r) => r.action !== 'transfer' || !!r.buyerId, { message: 'buyerId is required when action is transfer', path: ['buyerId'] }).meta({
  example: { name: 'appeal -> appeals desk', priority: 10, conditions: { intents: ['appeal_decision', 'complaint'] }, action: 'transfer', buyerId: '00000000-0000-0000-0000-000000000000', fallbackAction: 'callback' },
});
export const RulePatch = RuleFields.partial().meta({ example: { priority: 5, active: true } });
export const ExplainBody = z
  .object({
    intent: z.enum(INTENTS),
    income: z.number().nonnegative().nullable().default(null).describe('Monthly income captured on the call. null = unknown.'),
    leadId: z.uuid().optional().describe("Take rejectionCode and locale from this lead."),
    campaignId: z.uuid().optional().describe("Use this campaign's buyer names in the result."),
    rejectionCode: z.string().default('INCOME_BELOW_REQUIREMENT'),
    locale: z.string().default('en-US'),
    at: z.iso.datetime({ offset: true }).optional().describe('Evaluate as if at this moment (business hours). Default: now.'),
  })
  .meta({ example: { intent: 'appeal_decision', income: 1800 } });
export const ExplainResult = z.object({
  context: z.object({ intent: z.string(), income: z.number().nullable(), rejectionCode: z.string(), locale: z.string(), at: Iso }),
  action: RuleAction,
  rule: z.string().nullable(),
  buyer: z.object({ id: z.uuid(), name: z.string(), displayName: z.string(), phoneE164: z.string().nullable() }).nullable(),
  reasons: z.array(z.string()),
  trace: z.array(TraceEntry),
});

// ------------------------------------------------------------------------------------------------ knowledge
export const Article = z
  .object({ id: z.uuid(), topic: z.string(), title: z.string(), keywords: z.array(z.string()), answer: z.string(), approved: z.boolean(), version: z.number().int(),
    campaignId: z.uuid().nullable().describe('null = shared library article; set = private to that campaign.'), createdAt: Iso })
  .meta({ id: 'KnowledgeArticle' });
export const ArticleCreate = z
  .object({
    topic: z.enum(KNOWLEDGE_TOPICS).describe('The AI looks answers up by these topics.'),
    title: z.string().min(1).max(200),
    keywords: z.array(z.string().min(2).max(40)).max(30).default([]).describe('Used when the topic is unclear: keyword overlap with the question.'),
    answer: z.string().min(1).max(2000).describe('Spoken to the customer verbatim in meaning. Placeholders from the lead: {{first_name}}, {{required_monthly_income}}, ...'),
    approved: z.boolean().default(true),
  })
  .meta({
    example: {
      topic: 'processing_time', title: 'How long a review takes', keywords: ['how long', 'time', 'days', 'when'],
      answer: 'Once we receive your documents, a review usually takes three to five business days.',
    },
  });
export const ArticleQuery = z.object({
  topic: z.enum(KNOWLEDGE_TOPICS).optional(),
  includeHistory: z.coerce.boolean().default(false),
  campaignId: z.uuid().optional().describe('List the private articles of this campaign instead of the shared library.'),
});
export const AnswerBody = z
  .object({
    question: z.string().min(1).max(300), topic: z.enum(KNOWLEDGE_TOPICS).optional(), leadId: z.uuid().optional().describe('Personalise placeholders with this lead.'),
    campaignId: z.uuid().optional().describe('Answer only from this campaign\'s knowledge selection (what the AI would say on its calls).'),
  })
  .meta({ example: { question: 'What documents do I need?', topic: 'accepted_documents' } });
export const AnswerResult = z.object({
  found: z.boolean(),
  article: Article.nullable(),
  spokenAnswer: z.string().nullable().describe('Exactly what the AI would be allowed to say.'),
});

// ------------------------------------------------------------------------------------------------ reports
const Pct = z.number().nullable().describe('Percent with one decimal; null when the denominator is 0.');
const Count = z.number().int();
export const ReportQuery = z.object({
  from: z.iso.datetime({ offset: true }).optional().describe('Default: campaign creation.'),
  to: z.iso.datetime({ offset: true }).optional().describe('Default: now.'),
  timeZone: Timezone.default('UTC').describe('Buckets days and hours in this timezone.'),
});
export const CampaignReportDto = z
  .object({
    campaign: z.object({ id: z.uuid(), name: z.string(), status: z.string(), createdAt: Iso }),
    generatedAt: Iso,
    range: z.object({ from: Iso, to: Iso, timeZone: z.string() }),
    kpis: z.object({
      leadsTotal: Count, leadsDialled: Count, leadsReached: Count, callsTotal: Count, callsAnswered: Count, answerRate: Pct,
      rightPartyContacts: Count.describe('Answered calls where the customer was confirmed as the lead.'), rightPartyRate: Pct,
      avgTalkSeconds: z.number().nullable(), medianTalkSeconds: z.number().nullable(), totalTalkSeconds: Count, avgCustomerTurns: z.number().nullable(),
      transfersAttempted: Count, transfersConnected: Count, transferConnectRate: Pct, callbacks: Count,
      incomeCollected: Count, incomeConfirmed: Count, proofAvailable: Count,
      meetsRequirement: Count.describe('Leads whose latest stated income meets their required income.'),
      avgStatedIncome: z.number().nullable(), callsInProgress: Count,
    }),
    funnel: z.array(z.object({ stage: z.string(), count: Count })).describe('Distinct leads reaching each stage.'),
    outcomes: z.array(z.object({ outcome: z.string(), count: Count })).describe('One business outcome per call.'),
    callStatus: z.array(z.object({ status: z.string(), count: Count })),
    queue: z.array(z.object({ status: z.string(), count: Count })),
    routing: z.object({
      intents: z.array(z.object({ intent: z.string(), count: Count })),
      actions: z.array(z.object({ action: z.string(), count: Count })),
      buyers: z.array(z.object({ buyer: z.string(), attempted: Count, connected: Count })),
    }),
    daily: z.array(z.object({ date: z.string(), calls: Count, answered: Count, transferred: Count })),
    hourly: z.array(z.object({ hour: Count, calls: Count, answered: Count })),
    durations: z.array(z.object({ bucket: z.string(), count: Count })),
    callerIds: z.array(z.object({ number: z.string(), calls: Count, answered: Count, answerRate: Pct })),
    leads: z.array(z.object({
      leadId: z.uuid(), name: z.string(), phone: z.string(), queueStatus: z.string(), attempts: Count, calls: Count,
      lastOutcome: z.string().nullable(), lastCallAt: Iso.nullable(), lastCallId: z.uuid().nullable(),
      reportedIncome: z.number().nullable(), statedIncome: z.number().nullable(), requiredIncome: z.number().nullable(),
      meetsRequirement: z.boolean().nullable(), transferred: z.boolean(),
    })),
  })
  .meta({ id: 'CampaignReport' });
