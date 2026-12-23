import { withTx, type Db, type Pool } from '../../db/pool.js';
import type { Logger } from '../../shared/logger.js';
import { DomainValidationError } from '../../shared/errors.js';
import type { AgentProfileRepository } from '../agents/agent-profile.repository.js';
import type { OpsRepository } from '../ops/ops.repository.js';
import type { CallOrchestrator } from '../orchestration/orchestrator.js';
import type { PhoneNumberRepository } from '../telephony/caller-id/phone-number.repository.js';

export interface NewArticle {
  topic: string;
  title: string;
  keywords: string[];
  answer: string;
  approved: boolean;
}
export interface KnowledgeInput {
  scope?: 'all' | 'selected';
  articleIds: string[];
  newArticles: NewArticle[];
}
export interface CallerIdInput {
  mode: 'fixed' | 'local_presence';
  phoneNumberId?: string | null;
}
/** What the AI calls a buyer in this campaign ("I'm connecting you to <displayName>"). */
export interface BuyerNameInput {
  buyerId: string;
  displayName: string;
}
export interface CreateCampaignInput {
  name: string;
  createdBy: string;
  /** The agent (who calls): a pinned agent profile version. */
  agentProfileVersionId: string;
  /** What this campaign's calls are about, layered on the agent's persona. */
  instructions?: string | null;
  policy: unknown;
  knowledge: KnowledgeInput;
  callerId: CallerIdInput;
  buyerNames?: BuyerNameInput[];
  leadIds: string[];
  startAt?: Date;
}
export interface UpdateCampaignInput {
  name?: string;
  status?: string;
  policy?: unknown;
  agentProfileVersionId?: string;
  /** null clears the instructions. */
  instructions?: string | null;
  knowledge?: KnowledgeInput;
  callerId?: CallerIdInput;
  /** Replaces all of the campaign's buyer names; [] = defaults everywhere. */
  buyerNames?: BuyerNameInput[];
}

/**
 * Campaign = agent (pinned agent profile version) + its own instructions + knowledge selection + caller ID strategy + calling policy + its leads.
 * Created in ONE transaction, so a half-configured campaign can never be dialled; workflows start after commit
 * (if that step fails, the reconciler picks the pending items up).
 */
export class CampaignService {
  constructor(
    private readonly pool: Pool,
    private readonly ops: OpsRepository,
    private readonly agentProfiles: AgentProfileRepository,
    private readonly phoneNumbers: PhoneNumberRepository,
    private readonly orchestrator: CallOrchestrator,
    private readonly logger: Logger,
  ) {}

  async create(input: CreateCampaignInput) {
    const leadIds = [...new Set(input.leadIds)];
    await this.validateRefs(this.pool, { agentProfileVersionId: input.agentProfileVersionId, knowledge: input.knowledge, callerId: input.callerId, buyerNames: input.buyerNames });
    const missingLeads = await this.ops.missingIds(this.pool, 'leads', leadIds);
    if (missingLeads.length) throw new DomainValidationError('lead_not_found', `${missingLeads.length} lead(s) do not exist`, { leadIds: missingLeads });
    const doNotCall = new Set(await this.ops.doNotCallLeads(this.pool, leadIds));
    const dialable = leadIds.filter((id) => !doNotCall.has(id));

    const { campaignId, items } = await withTx(this.pool, async (tx) => {
      const campaignId = await this.ops.createCampaign(tx, {
        name: input.name, createdBy: input.createdBy, agentProfileVersionId: input.agentProfileVersionId, instructions: blankToNull(input.instructions), policy: input.policy,
        knowledgeScope: scopeOf(input.knowledge), callerIdMode: input.callerId.mode, callerNumberId: input.callerId.phoneNumberId ?? null,
      });
      await this.applyKnowledge(tx, campaignId, input.knowledge);
      if (input.buyerNames?.length) await this.ops.setBuyerNames(tx, campaignId, input.buyerNames);
      const items = dialable.length ? await this.ops.enqueue(tx, campaignId, dialable, input.startAt ?? new Date()) : [];
      return { campaignId, items };
    });

    let workflowsStarted = 0;
    if (items.length) {
      try {
        workflowsStarted = (await this.orchestrator.schedule(items.map((i) => i.id))).started;
      } catch (err) {
        // The items are committed as pending: the worker's reconciler starts their workflows.
        this.logger.error({ err, campaignId }, 'campaign created but scheduling failed; reconciler will pick the items up');
      }
    }
    const campaign = (await this.ops.getCampaign(this.pool, campaignId))!;
    return {
      ...campaign,
      leads: { enqueued: items.length, skippedDoNotCall: [...doNotCall], workflowsStarted: this.orchestrator.kind === 'temporal' ? workflowsStarted : 0, items },
    };
  }

  async update(id: string, input: UpdateCampaignInput) {
    if (!(await this.ops.getCampaign(this.pool, id))) return null;
    await this.validateRefs(this.pool, { agentProfileVersionId: input.agentProfileVersionId, knowledge: input.knowledge, callerId: input.callerId, buyerNames: input.buyerNames, campaignId: id });
    await withTx(this.pool, async (tx) => {
      await this.ops.updateCampaign(tx, id, {
        name: input.name, status: input.status, policy: input.policy, agentProfileVersionId: input.agentProfileVersionId,
        instructions: input.instructions === undefined ? undefined : blankToNull(input.instructions),
        knowledgeScope: input.knowledge ? scopeOf(input.knowledge) : undefined,
        callerIdMode: input.callerId?.mode,
        callerNumberId: input.callerId ? (input.callerId.phoneNumberId ?? null) : undefined,
      });
      if (input.knowledge) await this.applyKnowledge(tx, id, input.knowledge);
      if (input.buyerNames) await this.ops.setBuyerNames(tx, id, input.buyerNames);
    });
    return this.ops.getCampaign(this.pool, id);
  }

  /** Queues more leads into an existing campaign. */
  async addLeads(campaignId: string, leadIdsIn: string[], dueAt: Date) {
    const leadIds = [...new Set(leadIdsIn)];
    const missing = await this.ops.missingIds(this.pool, 'leads', leadIds);
    if (missing.length) throw new DomainValidationError('lead_not_found', `${missing.length} lead(s) do not exist`, { leadIds: missing });
    const items = await this.ops.enqueue(this.pool, campaignId, leadIds, dueAt);
    const wf = await this.orchestrator.schedule(items.map((i) => i.id));
    return { enqueued: items.length, skippedBusy: leadIds.length - items.length, workflowsStarted: this.orchestrator.kind === 'temporal' ? wf.started : 0, workflowsAlreadyRunning: wf.alreadyRunning, items };
  }

  // ------------------------------------------------------------------------------------------------------------

  /** Pinned articles = the chosen library versions + the campaign's own new articles. */
  private async applyKnowledge(tx: Db, campaignId: string, k: KnowledgeInput): Promise<void> {
    const created: string[] = [];
    for (const a of k.newArticles) created.push((await this.ops.publishArticle(tx, { ...a, campaignId })).id);
    await this.ops.setCampaignArticles(tx, campaignId, [...new Set([...k.articleIds, ...created])]);
  }

  /** campaignId: when updating, the campaign's own private articles may be re-selected. */
  private async validateRefs(db: Db, p: { agentProfileVersionId?: string; knowledge?: KnowledgeInput; callerId?: CallerIdInput; buyerNames?: BuyerNameInput[]; campaignId?: string }): Promise<void> {
    if (p.buyerNames?.length) {
      const ids = p.buyerNames.map((b) => b.buyerId);
      if (new Set(ids).size !== ids.length) throw new DomainValidationError('duplicate_buyer', 'each buyer may appear once in buyerNames');
      const missing = await this.ops.missingIds(db, 'buyers', ids);
      if (missing.length) throw new DomainValidationError('buyer_not_found', `${missing.length} buyer(s) do not exist`, { buyerIds: missing });
    }
    if (p.agentProfileVersionId) {
      const agent = await this.agentProfiles.get(db, p.agentProfileVersionId);
      if (!agent) throw new DomainValidationError('agent_profile_not_found', 'agentProfileVersionId does not exist');
      if (!agent.isActive) throw new DomainValidationError('agent_profile_inactive', `${agent.name} v${agent.version} is inactive`);
    }
    if (p.knowledge?.articleIds.length) {
      const ids = [...new Set(p.knowledge.articleIds)];
      const { rows } = await db.query<{ id: string; campaign_id: string | null; approved: boolean }>(
        `SELECT id, campaign_id, approved FROM knowledge_articles WHERE id = ANY($1::uuid[])`, [ids],
      );
      const found = new Map(rows.map((r) => [r.id, r]));
      const missing = ids.filter((i) => !found.has(i));
      if (missing.length) throw new DomainValidationError('article_not_found', `${missing.length} knowledge article(s) do not exist`, { articleIds: missing });
      const foreign = rows.filter((r) => r.campaign_id !== null && r.campaign_id !== p.campaignId).map((r) => r.id);
      if (foreign.length) throw new DomainValidationError('article_not_shared', 'only shared library articles (or this campaign\'s own) can be selected; private articles belong to their campaign', { articleIds: foreign });
      const withdrawn = rows.filter((r) => !r.approved).map((r) => r.id);
      if (withdrawn.length) throw new DomainValidationError('article_not_approved', 'withdrawn articles cannot be selected', { articleIds: withdrawn });
    }
    if (p.callerId?.phoneNumberId) {
      const n = await this.phoneNumbers.get(db, p.callerId.phoneNumberId);
      if (!n) throw new DomainValidationError('phone_number_not_found', 'phoneNumberId does not exist');
      if (!n.active) throw new DomainValidationError('phone_number_inactive', `${n.e164} is inactive`);
    }
  }
}

const blankToNull = (s: string | null | undefined) => (s?.trim() ? s.trim() : null);
const scopeOf = (k: KnowledgeInput): 'all' | 'selected' => k.scope ?? (k.articleIds.length + k.newArticles.length > 0 ? 'selected' : 'all');
