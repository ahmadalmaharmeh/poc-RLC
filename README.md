# poc-RLC — AI Rejected-Leads Calling

PoC of the *AI-Powered Rejected Leads Calling & Intelligent Analysis* epic:
**Twilio** (telephony) + **Amazon Nova Sonic** (live voice) + **Claude on Bedrock** (post-call analysis), with the backend as the source of truth.

> Nova = real-time voice · Claude = post-call intelligence · **Backend = decisions**

## Scope of this PoC: REAL-TIME PATH only

`POST_CALL_ENABLED=false` (default). The PoC covers: scheduler → Twilio outbound call → media gateway ⇄ Nova Sonic → tools → live transcript in Postgres → call finalization.
Recording, S3, SQS, Claude analysis and qualification are **implemented but switched off** (no config, credentials or infra needed). Set `POST_CALL_ENABLED=true` plus `S3_BUCKET`/queue URLs and `docker compose --profile post-call up -d` to turn them on.
Credentials needed for the real-time path: Twilio + AWS (Bedrock/Nova Sonic) only.

## Architecture

```mermaid
flowchart LR
  subgraph Worker["worker process"]
    SCH[Scheduler<br/>SKIP LOCKED leases] --> DSP[CallDispatcher<br/>window · concurrency · DNC]
    SWP[Sweepers<br/>finalize · abandoned · outbox]
    AW[Analysis consumer] --> CL[Claude<br/>Converse + forced tool] --> VAL[zod + semantic<br/>grounding checks] --> QE[Qualification engine<br/>deterministic rules] --> OUT[OutcomeProcessor<br/>1 tx]
    RW[Recording consumer] --> S3[(S3 private/SSE)]
  end
  subgraph API["api process (latency-sensitive)"]
    WH[Twilio webhooks<br/>signature + dedup] 
    GW[Media gateway WS] --> RT[CallRuntime] --> NS[NovaSonicSession<br/>HTTP/2 bidi stream]
    RT --> TX[TranscriptCollector]
    RT --> TL[ToolExecutor<br/>allow-list + validation]
  end
  DSP -- place call --> TW((Twilio))
  TW -- voice/status/recording --> WH
  TW <-- media --> GW
  WH --> FIN[CallFinalizer<br/>exactly-once]
  RT --> FIN
  FIN -- outbox --> SQS1[[SQS analysis + DLQ]] --> AW
  WH -- recording done --> SQS2[[SQS recording + DLQ]] --> RW
  DB[(PostgreSQL)]
```

### Why it is shaped this way

| Decision | Reason |
|---|---|
| **Two processes** (`api`, `worker`) | Webhooks + audio WebSocket are latency-critical and scale on connections; scheduling, SQS consumers and sweepers scale on queue depth. Same image, different command. |
| **Audio adapter with real resampling** (8 kHz μ-law ⇄ 16 kHz in / 24 kHz out PCM, stateful, chunk-safe) | The AWS sample runs 8 kHz end-to-end with no conversion. Rates are configurable (`NOVA_*_SAMPLE_RATE`). |
| **`CallFinalizer` is the single close-out path** | Twilio "completed", the media-stream close and the sweeper race by design. Finalization needs *terminal status ∧ stream closed (or grace elapsed)*, runs under a row lock and sets `finalized_at` once → transcript can't be cut short, analysis is created exactly once. |
| **Outbox-style analysis publish** | The `call_analysis(pending)` row commits with finalization; SQS publish happens after commit; a sweeper republishes rows with `enqueued_at IS NULL/old`. No lost jobs, no Claude call inside a webhook. |
| **Idempotency gate** = conditional `pending\|retrying → processing` + `UNIQUE(call_session_id)` on the decision + `UNIQUE` follow-up | Duplicate SQS deliveries and worker crashes (stale lease) are safe. A duplicate that arrives while another worker is *processing* is **not** acked (that worker may crash). |
| **Claude via Converse with a forced tool call**, schema generated from the same zod contract | Reliable structured output; one source of truth for validation and the model's input schema. |
| **Semantic validation (evidence grounding)** | Every extracted value needs a verbatim quote from a *USER* turn. Ungrounded claims are ignored by the rules → hallucinations and transcript prompt-injection can't manufacture a qualification (tested). |
| **Rules engine per `rejection_code`** | AI recommends, backend decides. Invariants: AI alone never exceeds `potentially_qualified`; an unverified claim never counts as resolved. Raw analysis and final decision are stored separately. |
| **Tools are an allow-list with schema validation**; state lives in `ConversationContext` | Model args are untrusted. Dynamic context flows back through each tool result's `next_step` (a documented, supported mechanism) rather than assuming the system prompt can be swapped. |
| **Status state machine is monotonic** | Out-of-order/duplicate Twilio callbacks (`webhook_events` dedup + rank check) can't move a call backwards. |
| **Four state dimensions stored separately** | call status · recording status · analysis status · qualification outcome. |

## Repo layout

```
db/migrations/001_init.sql      schema (epic §7 + audit_events, webhook_events, follow_up_jobs)
src/
  config/        zod-validated env, optional Secrets Manager hydration
  infra/         aws clients, SQS publisher/consumer (backoff, DLQ), S3 store
  modules/
    scheduler/   campaign policy, queue leasing, dispatcher, scheduler loop
    telephony/   Twilio adapter (port), webhooks + signature guard, status service, stream tokens
    media/       Twilio WS gateway, CallRuntime (per-call orchestrator), audio/ (mulaw, resampler, adapter)
    nova/        NovaSonicSession (bidi protocol), tools, ConversationContext, prompt builder
    transcript/  ordered, non-blocking persistence, completeness tracking
    recording/   download from Twilio → private S3
    analysis/    Claude analyzer, zod contract, semantic validator, idempotent service
    qualification/ rules (income.rule.ts) + engine
    outcome/     applies decisions to lead/queue/follow-up in one tx
  server.ts      api entrypoint        worker.ts   worker entrypoint
scripts/         bootstrap-infra · seed · simulate-postcall · smoke-nova
test/            unit (audio, rules, nova protocol, …) + integration (Postgres)
```

## Run it (real-time path)

```bash
cp .env.example .env            # fill Twilio + AWS keys, PUBLIC_BASE_URL (tunnel), STREAM_TOKEN_SECRET
docker compose up -d            # postgres only (localhost:5433)
npm i
npm run db:migrate
SEED_PHONES=+1XXXXXXXXXX npm run seed     # ONLY numbers you own / have consent to call
npm run tunnel                  # ngrok; needs NGROK_AUTHTOKEN (+ NGROK_DOMAIN for a fixed URL); writes PUBLIC_BASE_URL
npm run dev:api
npm run dev:worker              # picks up the queue item and places the call
npm run show:call               # transcript + collected info of the latest call
```

Useful checks that need no phone:

```bash
npm run smoke:nova                                       # AWS creds + Nova Sonic protocol (needs Bedrock model access)
ANALYSIS_PROVIDER=mock npm run simulate:postcall         # whole post-call pipeline on Postgres, no AWS
TEST_DATABASE_URL=postgres://rlc:rlc@localhost:5433/rlc_test npm test   # integration tests drop+recreate the public schema of that DB!
```

## Verified vs. not yet verified

**Verified locally** (49 tests, typecheck, build, live API boot): audio codec/resampler, qualification rules, semantic validation, tool validation, the Nova event protocol against a fake Bedrock stream, and the full Postgres pipeline (idempotency, concurrent duplicates, retries → failed → manual review, outbox republish, lease claiming, webhook dedup/out-of-order, prompt-injection, sweeper finalization). API rejects unsigned Twilio requests and bad stream tokens.

**Not verified — needs real credentials (do these first):**
1. **Nova Sonic against live Bedrock.** Event shapes follow the AWS docs/sample, but I could not call the service. `npm run smoke:nova` is the first thing to run; check model id (`amazon.nova-2-sonic-v1:0`), supported input/output sample rates (configurable), voice ids, and that the text kick-off message works as a trigger for the assistant to speak first.
2. **Twilio end-to-end** (signature URL reconstruction behind your proxy/tunnel, `<Stream>` parameters, `clear`/`mark` behaviour, recording callbacks).
3. **Claude model id** (`CLAUDE_MODEL_ID`) — use an inference profile available in your region/account.

## Live knowledge & rules-based routing

During a call the AI can go back to the system instead of guessing. Two tools, both validated server-side:

```mermaid
flowchart LR
  C[Customer question] --> AI[Nova]
  AI -- "lookup_answer(topic)" --> KB[(knowledge_articles<br/>approved answers)] --> AI
  AI -- "route_to_buyer(intent)" --> RE[Routing engine<br/>ordered rules + buyer availability]
  RE -- transfer --> TW[Twilio: bridge call to buyer] --> B((Buyer))
  RE -- callback --> FU[(follow_up_jobs)]
  RE -- handled_by_ai --> AI
  RE --> AUD[(call_routing_decisions<br/>decision + full trace)]
```

- **Answers are never improvised.** `lookup_answer` returns an *approved* article, personalised from the lead's own data (`{{required_monthly_income}}`); with no match the AI is told not to guess and to route instead.
- **Routing is deterministic and explainable** (`routing-engine.ts`, pure). Rules are ordered by priority; conditions are ANDed: `intents`, `rejection_codes`, `locales`, `min_income`, `max_income` (unknown income never matches an income rule). A matching transfer rule is used only if its buyer is *active, has a phone, is inside business hours in their own timezone, and is under their concurrent-transfer limit*; otherwise the next matching rule is tried, then the rule's fallback (callback / AI), and a callback is the default. Invalid rule conditions are rejected and the rule skipped, never treated as a wildcard.
- **The transfer is safe**: the AI first says "connecting you…", the call is bridged only after Twilio confirms that audio played (`mark`), the dial outcome comes back through a signed `<Dial action>` webhook (`connected` / `buyer_no_answer`), and every decision with its trace is stored.
- **Number capture is confirmed**: the AI reads the income back before accepting it (live testing showed "eighteen hundred" can be mis-heard as 18000).

```bash
npm run seed:routing                          # buyers, rules, approved answers (idempotent). Without a buyer phone every route falls back to a callback.
SEED_BUYER_PHONE=+... npm run seed:routing    # a SECOND phone you own, to test real live transfers
npm run route:explain -- --intent appeal_decision --income 1800     # which rules matched / were skipped and why
npm run dev:api:sim && npm run simulate:call  # full fake-Twilio test incl. transfer (hangup/transfer are logged, never sent to Twilio)
SIM_SAY="Yes, this is Ahmad.|I want to appeal the decision, can I talk to someone?" npm run simulate:call
```

Rules live in the `routing_rules` table (conditions as JSON), so the business can change routing without a deploy.

### Asynchronous tool calls (Nova 2 Sonic)

Nova 2 Sonic [calls tools asynchronously](https://docs.aws.amazon.com/nova/latest/nova2-userguide/sonic-async-tools.html): it keeps listening and talking while a tool runs, can issue several tool calls at once, and never cancels one. `CallRuntime.handleToolUse` follows that contract:

- **Always one answer per call.** Every `toolUseId` gets exactly one result: the tool's result, or `tool_failed` if it throws, or `tool_timeout` after `TOOL_TIMEOUT_MS` (default 8000) if it hangs. A result that arrives after its time limit is not sent again.
- **No stale actions.** A late `route_to_buyer` decision (after the time limit, or after the call ended) is never executed; its routing decision is marked `superseded`. Information the customer gave is still saved.
- **One transfer at a time.** While a transfer is being decided or is pending, another `route_to_buyer` is refused with `transfer_already_in_progress` (no new routing decision is written).
- **Ending vs. transferring.** `end_call` during a transfer is refused (`transfer_in_progress`); `route_to_buyer` after `end_call` is refused (`call_ending`). Each refusal tells the model what to say instead.

Metrics: `ToolLatency`, `ToolTimeout`, `ToolRefused`, `RoutingSuperseded`.

## Call recordings and AI call insights

```
Twilio recording callback ─► archiveRecordingWorkflow ─► Twilio .wav ─► S3 / MinIO (private, versioned)
call finalized            ─► callInsightsWorkflow     ─► transcript + context ─► Claude ─► schema ─► evidence check ─► call_insights
```

- **Storage:** `docker compose up -d minio minio-init` gives a local S3 at `http://localhost:9000`, with the console at `:9001` and a private, versioned bucket `rlc-recordings`. On real AWS, leave `S3_ENDPOINT` and the S3 keys empty and set `S3_SSE=true`. The S3 keys are separate from the Bedrock credentials.
- **Recording:** `RECORDING_ENABLED=true` plus the campaign's **Record calls** switch (Calling rules, on by default for new campaigns). Calls are recorded dual-channel. The archive workflow retries for about an hour, because Twilio publishes the media after the callback.
- **Playback:** `GET /v1/calls/{id}/recording` returns a signed, expiring link (`RECORDING_URL_TTL_SECONDS`). `/media/recordings/{id}` streams it with HTTP Range support, so seeking is instant. The link is the credential, so `<audio>` works without the API key. In the call drawer, clicking a transcript line plays from that moment.
- **AI insights:** `CALL_INSIGHTS_ENABLED=true`. Claude (`CLAUDE_MODEL_ID`, via Bedrock Converse) returns one structured tool call with these parts:
  - headline and summary;
  - outcome;
  - customer sentiment and its trend;
  - key points, needs and objections;
  - facts with verbatim quotes;
  - owned next actions;
  - a 6-criterion agent scorecard;
  - compliance flags and coaching tips.

  The server validates the output against the zod schema, removes any quote that isn't in the transcript (listed in `validationFlags`), and computes the overall score itself. Calls without real customer speech are skipped. `POST /v1/calls/{id}/insights/reanalyze` re-runs the analysis.
- **Read-only:** insights never change lead, queue or routing state. `INSIGHTS_PROVIDER=mock` runs the whole pipeline offline.
- **IAM:** the AWS identity needs `bedrock:InvokeModel` on the Claude inference profile, in addition to Nova.

## Orchestration on Temporal

Each lead in a campaign gets one durable **Temporal workflow**, `leadCallWorkflow`, with id `lead-call-{queueItemId}`. It replaces the DB-polling scheduler, its lease locks and its sweeper timeouts:

```
plan ──► wait (calling window in the lead's TZ / retry backoff / concurrency / paused) ──► plan …
  └───► dial ──► in call: wait for the `callFinalized` signal (deadline ► settle the stuck call itself)
                    └──► read outcome ──► retry scheduled? loop : done
```

- **The voice path is unchanged.** Twilio ↔ Fastify WebSocket ↔ Nova Sonic stays a direct, latency-critical stream. Temporal never touches the audio.
- **API ↔ workflow:** the API's `CallFinalizer` sends `callFinalized` as soon as a call ends, so the workflow continues immediately. If the signal is lost, the workflow's own deadline settles the call from the database.
- **No double dialling:**
  - Starting a workflow whose id is already running is rejected.
  - The `dial` activity claims the DB row before calling Twilio, so a retried activity reports the call already placed instead of placing a second one.
- **Durable timers:** waiting for 9 am in the lead's timezone or a 24 h backoff survives worker restarts and deploys.
- **Manual "call now"** (`POST /v1/calls`) is a manual-mode workflow: one immediate attempt, never retried later. If no worker picks it up within 20 s, it is terminated rather than left to dial by surprise.
- **Reconciler:** the worker hands every `pending` item of an active campaign to a workflow at startup and then every minute. This is idempotent.
- **Observability:**
  - `GET /v1/queue-items/{id}/workflow` returns the live state: phase, what it waits for and until when, and all attempts.
  - The Temporal Web UI at http://localhost:8233 shows the full event history.
  - `POST /v1/queue-items/{id}/stop` stops future attempts.
- `ORCHESTRATOR=legacy` switches back to the DB scheduler. Exactly one engine dials, never both.

Run it:
```
docker compose up -d postgres temporal
npm run dev:api        # webhooks + media + ops API
npm run dev:worker     # Temporal worker (workflows + activities) + reconciler
```

Tests:
- `test/unit/lead-call-workflow.test.ts`: workflow logic on Temporal's time-skipping server, where hours of timers run in milliseconds.
- `test/integration/temporal-e2e.test.ts`: real Temporal server + Postgres. Run it with `TEMPORAL_TEST_ADDRESS=localhost:7233`.

## Ops API & Swagger

Interactive docs are at **`{PUBLIC_BASE_URL}/docs`** (or `http://localhost:3000/docs`), and the raw OpenAPI document is at `/docs/json`. Click **Authorize** and paste `ADMIN_API_KEY` from `.env`; it is sent as the `x-api-key` header. Every `/v1` route requires it, while `/health`, `/ready` and `/docs` are public.

The request and response contracts are zod schemas (`src/http/schemas.ts`). The same schemas validate requests at runtime and generate the docs, so the two cannot drift apart. All errors share one shape: `{ error, message, details? }`.

| Area | Endpoints |
|------|-----------|
| System | `GET /v1/system/info` (mode, public URL, Nova settings) |
| Agent profiles | `GET/POST /v1/agent-profiles`, `POST /v1/agent-profiles/{profileId}/versions` (immutable versions: name, gender, voice, persona), `GET /v1/agent-profiles/voices`, `GET /v1/agent-profiles/voices/{voiceId}/sample` (WAV preview) |
| Campaigns | `GET/POST/PATCH /v1/campaigns` (prompt, knowledge, caller ID, policy, leads), `GET /v1/campaigns/{id}/report`, `POST /v1/campaigns/{id}/caller-id/preview` |
| Phone numbers | `GET/POST/PATCH /v1/phone-numbers`, `POST /v1/phone-numbers/sync` (imports your Twilio numbers) |
| Leads | `GET/POST/PATCH /v1/leads` |
| Queue (batch path) | `POST /v1/campaigns/{id}/queue`, `GET /v1/queue-items`, `POST /v1/queue-items/{id}/requeue` |
| **Calls** | `POST /v1/calls` places a real call now, no worker needed. Also `GET /v1/calls`, `GET /v1/calls/{id}` (status, transcript, collected data, routing and transfer), `/transcript`, `/events`, `POST /v1/calls/{id}/hangup` |
| Buyers | `GET/POST/PATCH /v1/buyers` (with live `availableNow` and its reasons) |
| Routing rules | `GET/POST/PATCH /v1/routing-rules`, `POST /v1/routing/explain` (dry run with full trace) |
| Knowledge | `GET/POST/PATCH /v1/knowledge-articles` (versioned), `POST /v1/knowledge/answer` (dry run) |

Safety rules for `POST /v1/calls`:
- The campaign's calling window (in the lead's timezone), its concurrency limit and `doNotCall` are enforced.
- A blocked manual dial returns `422` and is taken out of the queue, so it never turns into a surprise call later.
- Dialling the same lead in the same campaign twice returns `409`, guaranteed by one atomic claim statement.

## Web console (`/app`)

A React app in `web/` (Vite, TanStack Query, Tailwind, Recharts). Its API types are generated from the OpenAPI document, so a backend schema change surfaces as a frontend type error.

```bash
npm run web:install          # once
npm run web:dev              # http://localhost:5173/app  (proxies /v1 to the API on :3000)
npm run web:build            # builds web/dist; the API then serves it at http://localhost:3000/app (restart the API after the first build)
npm run api:types            # regenerate web/src/api/schema.d.ts after changing src/http/schemas.ts
```

Sign-in uses `ADMIN_API_KEY`, kept only for the browser tab (sessionStorage). On a direct localhost request it is filled in automatically; through the public tunnel it never is.

- **Campaigns**: a list with status, progress and pause/resume. A six-step wizard covers basics, AI prompt with live preview, knowledge, caller ID, leads and review; nothing is created until the last step.
- **Campaign page**:
  - **Report**: KPIs, lead funnel, outcomes, calls over time, best hour to call, talk time, routing, caller-ID performance and per-lead results with CSV export. The date range uses the browser's time zone.
  - **Calls**: each call with its transcript, collected data and routing decisions, plus hang-up for a live call.
  - **Leads**: queue state, the next attempt, the caller number each lead will see, and adding leads.
  - **Setup**: edit every section of the campaign.
- **Agent profiles**: who calls. Each agent has a **name** (what it calls itself), a **gender** (how it refers to itself, which matters in Arabic, and which voices fit), a **voice** (one of the 6 English Nova 2 Sonic voices: Matthew and Arjun, or Tiffany, Amy, Olivia and Kiara; each has a **Listen** preview) and a **persona prompt**. The page shows every version, the changes between versions and the campaigns that use each version.

### Agent vs. campaign instructions

The system prompt is built in layers, each with more authority than the one before (`src/modules/nova/prompt-builder.ts`):

1. **Identity**, from the agent profile: "Your name is Lina. You are a female AI assistant…"
2. **Persona**, from the agent profile: tone and manner. It is the same in every campaign.
3. **Campaign instructions**, from the campaign: the goal, what to ask and what to offer. Only that campaign uses them.
4. **Voice style** and **non-negotiable guardrails**, from the server. Neither of the layers above can relax them.

**Buyer names** are set per campaign. Buyers and routing are global and fixed, but a campaign can change what the AI calls each buyer when it transfers a call ("I'm connecting you to *our senior appeals officer* now"). Each field starts with the buyer's default name; only names that differ are stored, in `campaign_buyer_names`, and they are applied when the routing decision is made.

A campaign pins an agent **version**, so editing an agent never changes a running campaign. Its Setup tab offers "Switch to vN" when a newer version exists. Placeholders are `{{agent_name}}`, `{{first_name}}` and `{{rejection_reason}}`. An unknown placeholder, such as a typo, is rejected instead of being read out as empty.

Voice previews are a real one-turn greeting generated by Nova Sonic in that voice. They are cached per voice and name, so only the first play of a voice uses Bedrock.

Report definitions (`src/modules/reports/campaign-report.ts`, unit tested):

| Metric | Definition |
|---|---|
| Answer rate | Answered calls ÷ finished calls. Calls still live are left out. |
| Right-party contact | An answered call where the person did not deny being the lead, and either confirmed it, gave their income, or was routed. |
| Outcome | One per call, first match wins: transferred → wrong person → not interested → transfer failed → callback → information collected → no resolution. Unanswered calls are classified as no answer, busy or failed. |
| Funnel | Distinct leads that reached each stage in any of their calls. |
| Meets requirement | The latest stated income, if not later corrected, is at least the lead's required income. |

## Voice quality & latency

How the agent behaves on the phone is set in code, not left to the model:

- **Speaking style** (`prompt-builder.ts`): at most two short sentences per turn, one question per turn, no filler. It says a holding phrase before slow tools and asks "anything else?" before closing.
- **Identity gate**: "hello" is not a confirmation. Unclear or garbled answers, especially numbers, are asked again, never guessed.
- **Turn detection**: `NOVA_ENDPOINTING_SENSITIVITY` (HIGH, MEDIUM or LOW) controls how quickly Nova decides the customer has finished. `NOVA_TEMPERATURE` is 0.4 so phrasing stays on script.
- **Silence handling**: the runtime starts a timer only when Twilio's `turn` mark confirms the audio has finished playing. An energy VAD on the inbound audio cancels it while the customer is talking. After `SILENCE_NUDGE_SECONDS` of silence the agent asks "are you still there?", and after a further `SILENCE_HANGUP_SECONDS` it ends politely.
- **Measured, not guessed**: every call logs `greeting started`, `response latency` per turn (from the moment the customer stopped talking, detected by the VAD, to the first assistant audio) and a `call latency summary` (p50/p90/max). These are also EMF metrics: `GreetingLatency`, `ResponseLatency`, `ToolLatency`, `SilenceNudge`.

Simulator baseline (API on a laptop in Amman, Bedrock in us-east-1): greeting about 1.3 s, response p50 about 2.0 s. Running the API in the same AWS region as Bedrock and Twilio's media edge should remove two intercontinental round trips per turn; that is the next big latency gain.

## Known gaps / next steps (deliberately out of PoC scope)

- **Nova session limit**: PoC wraps up and ends the call before `NOVA_MAX_SESSION_SECONDS`. A real continuation would open a second session seeded with transcript history (`NovaSonicSession.start({history})` already supports this).
- Answering-machine detection / voicemail handling; DTMF.
- Follow-up jobs are persisted but nothing consumes them yet (they should create new queue items).
- Recording consent policy is a per-campaign flag (`recordCalls`); legal rules per jurisdiction (disclosure, DNC lists, calling hours) must be encoded before any real use.
- IaC (queues, DLQ alarms, IAM, KMS), CloudWatch dashboards/alarms on the EMF metrics emitted (`CallPlaced`, `AnalysisFailed`, `NovaError`, `BargeIn`, …), and a DLQ/runbook.
- Least-privilege IAM: `bedrock:InvokeModel`, `bedrock:InvokeModelWithBidirectionalStream`, `s3:PutObject` on the bucket, `sqs:*Message` on both queues, `secretsmanager:GetSecretValue`.
- Real lead integration: replace `LeadRepository` + the stub `leads` table with the host platform's lead service.

## Campaign configuration (prompt, knowledge, caller ID, leads)

`POST /v1/campaigns` configures a whole campaign in **one transaction**:

| Field | What it does |
|---|---|
| `systemPrompt` *or* `agentProfileVersionId` | The campaign's persona/goal. A prompt is saved as an immutable agent profile version (`campaign:<name>`); `PATCH` with a new prompt creates the next version. Guardrails and voice style are always appended. |
| `knowledge.articleIds` | Pick existing library answers; those exact versions are pinned to the campaign. |
| `knowledge.newArticles` | Answers written for this campaign only: they never change what other campaigns say. |
| `knowledge.scope` | `selected` (default when articles are given): the AI answers **only** from the selection. `all`: whole library (+ the campaign's own articles, which win). |
| `callerId.mode` | `fixed`: every call from `phoneNumberId` (or `TWILIO_FROM_NUMBER`). `local_presence`: per lead, a number in the lead's `region` → closest area code → same country → campaign number → platform default. Never crosses countries; inactive numbers are never used. |
| `leadIds`, `startAt` | Leads queued immediately (each gets a durable workflow). Do-not-call leads are skipped and listed. |

Caller ID numbers: `GET/POST/PATCH /v1/phone-numbers`, `POST /v1/phone-numbers/sync` (imports the Twilio account's numbers and verified caller IDs). In `twilio` mode a number must belong to the account. Set `region` on numbers and leads for local presence; dry-run with `POST /v1/campaigns/{id}/caller-id/preview`. The chosen number is stored on the call (`call_sessions.caller_number`) and re-used as caller ID when the AI transfers the call.
