import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { buyerUnavailability, evaluateRouting } from '../../modules/routing/routing-engine.js';
import { HttpError, notFound } from '../errors.js';
import { TAGS } from '../openapi.js';
import type { OpsDeps } from '../ops-api.js';
import {
  AnswerBody, AnswerResult, Article, ArticleCreate, ArticleQuery, Buyer, BuyerCreate, BuyerPatch, ExplainBody, ExplainResult,
  IdParams, Rule, RuleCreate, RulePatch, errors,
} from '../schemas.js';

/** Buyers, routing rules (with a dry-run explainer) and the approved knowledge base (with a dry-run answer). */
export const routingRoutes = (d: OpsDeps): FastifyPluginAsyncZod => async (app) => {
  /** Buyer rows enriched with live availability, exactly as the routing engine sees them right now. */
  const withAvailability = async <T extends { id: string }>(rows: T[]) => {
    const live = await d.routingRepo.loadBuyers(d.pool);
    const now = new Date();
    return rows.map((b) => {
      const reasons = buyerUnavailability(live.get(b.id), now);
      return { ...b, activeTransfers: live.get(b.id)?.activeTransfers ?? 0, availableNow: reasons.length === 0, unavailableReasons: reasons };
    });
  };

  // ---------------------------------------------------------------------------------------------- buyers
  app.get('/buyers', {
    schema: {
      tags: [TAGS.buyers], summary: 'List buyers with live availability (step 4)',
      description: '`availableNow` and `unavailableReasons` are computed exactly as the routing engine sees them right now: active flag, phone, business hours in the buyer\'s timezone, and concurrent transfers.',
      response: { 200: z.array(Buyer), ...errors(401) },
    },
  }, async () => withAvailability(await d.ops.listBuyers(d.pool)));

  app.get('/buyers/:id', {
    schema: { tags: [TAGS.buyers], summary: 'Get a buyer', params: IdParams, response: { 200: Buyer, ...errors(401, 404) } },
  }, async (req) => {
    const b = await d.ops.getBuyer(d.pool, req.params.id);
    if (!b) throw notFound('buyer');
    return (await withAvailability([b]))[0]!;
  });

  app.post('/buyers', {
    schema: {
      tags: [TAGS.buyers], summary: 'Create a buyer',
      description: '`phoneE164` is where live calls are bridged. **Only use a number whose owner agreed to receive test transfers.**',
      body: BuyerCreate, response: { 201: Buyer, ...errors(400, 401, 409) },
    },
  }, async (req, reply) => reply.code(201).send((await withAvailability([await d.ops.createBuyer(d.pool, req.body)]))[0]!));

  app.patch('/buyers/:id', {
    schema: { tags: [TAGS.buyers], summary: 'Update a buyer (phone, hours, capacity, active)', params: IdParams, body: BuyerPatch, response: { 200: Buyer, ...errors(400, 401, 404) } },
  }, async (req) => {
    const b = await d.ops.updateBuyer(d.pool, req.params.id, req.body);
    if (!b) throw notFound('buyer');
    return (await withAvailability([b]))[0]!;
  });

  // ---------------------------------------------------------------------------------------------- rules
  app.get('/routing-rules', {
    schema: { tags: [TAGS.rules], summary: 'List routing rules in evaluation order', response: { 200: z.array(Rule), ...errors(401) } },
  }, async () => d.ops.listRules(d.pool));

  app.get('/routing-rules/:id', {
    schema: { tags: [TAGS.rules], summary: 'Get a routing rule', params: IdParams, response: { 200: Rule, ...errors(401, 404) } },
  }, async (req) => (await d.ops.getRule(d.pool, req.params.id)) ?? Promise.reject(notFound('routing rule')));

  app.post('/routing-rules', {
    schema: {
      tags: [TAGS.rules], summary: 'Create a routing rule (step 5)',
      description: [
        'Rules are evaluated by ascending `priority`. The first rule whose conditions all match decides.',
        '',
        '`conditions` fields:',
        '- `intents`: customer intents (see `/v1/system/info`).',
        '- `rejection_codes`: the lead\'s rejection codes.',
        '- `locales`: prefix match, so `en` matches `en-US`.',
        '- `min_income` / `max_income`: never match while the income is unknown.',
        '',
        'Unknown condition fields are rejected.',
      ].join('\n'),
      body: RuleCreate, response: { 201: Rule, ...errors(400, 401, 409, 422) },
    },
  }, async (req, reply) => reply.code(201).send(await d.ops.createRule(d.pool, req.body)));

  app.patch('/routing-rules/:id', {
    schema: { tags: [TAGS.rules], summary: 'Update a routing rule', params: IdParams, body: RulePatch, response: { 200: Rule, ...errors(400, 401, 404, 422) } },
  }, async (req) => {
    const current = await d.ops.getRule(d.pool, req.params.id);
    if (!current) throw notFound('routing rule');
    const action = req.body.action ?? current.action;
    const buyerId = req.body.buyerId !== undefined ? req.body.buyerId : current.buyerId;
    if (action === 'transfer' && !buyerId) throw new HttpError(400, 'validation_error', 'buyerId is required when action is transfer');
    return (await d.ops.updateRule(d.pool, req.params.id, req.body))!;
  });

  app.post('/routing/explain', {
    schema: {
      tags: [TAGS.rules], summary: 'Dry-run the routing engine, no call needed (step 5)',
      description: 'Runs the same engine the live call uses, against the current rules and live buyer availability. The response shows every rule that was evaluated and why it matched or was skipped. Nothing is written.',
      body: ExplainBody, response: { 200: ExplainResult, ...errors(400, 401, 404) },
    },
  }, async (req) => {
    let { rejectionCode, locale } = req.body;
    if (req.body.leadId) {
      const lead = await d.ops.getLead(d.pool, req.body.leadId);
      if (!lead) throw notFound('lead');
      ({ rejectionCode, locale } = lead);
    }
    const at = req.body.at ? new Date(req.body.at) : new Date();
    const [rules, buyers] = await Promise.all([d.routingRepo.loadRules(d.pool, d.logger), d.routingRepo.loadBuyers(d.pool, req.body.campaignId ?? null)]);
    const r = evaluateRouting(rules, buyers, { intent: req.body.intent, income: req.body.income, rejectionCode, locale, now: at });
    return {
      context: { intent: req.body.intent, income: req.body.income, rejectionCode, locale, at: at.toISOString() },
      action: r.action,
      rule: r.ruleName,
      buyer: r.buyer ? { id: r.buyer.id, name: r.buyer.name, displayName: r.buyer.displayName, phoneE164: r.buyer.phoneE164 } : null,
      reasons: r.reasons,
      trace: r.trace,
    };
  });

  // ---------------------------------------------------------------------------------------------- knowledge
  app.get('/knowledge-articles', {
    schema: {
      tags: [TAGS.knowledge], summary: 'List approved answers (latest version per topic)',
      querystring: ArticleQuery, response: { 200: z.array(Article), ...errors(400, 401) },
    },
  }, async (req) => d.ops.listArticles(d.pool, req.query));

  app.post('/knowledge-articles', {
    schema: {
      tags: [TAGS.knowledge], summary: 'Publish an answer (new version of a topic) (step 6)',
      description: 'Publishing a topic again creates the next version. The live call serves the latest **approved** version, and older versions stay for audit.',
      body: ArticleCreate, response: { 201: Article, ...errors(400, 401) },
    },
  }, async (req, reply) => reply.code(201).send(await d.ops.publishArticle(d.pool, req.body)));

  app.patch('/knowledge-articles/:id', {
    schema: {
      tags: [TAGS.knowledge], summary: 'Approve / withdraw an answer version',
      description: 'Withdrawing the latest version makes the AI fall back to the previous approved version. If none is left, the AI says it will connect a specialist.',
      params: IdParams, body: z.object({ approved: z.boolean() }), response: { 200: Article, ...errors(400, 401, 404) },
    },
  }, async (req) => (await d.ops.setArticleApproved(d.pool, req.params.id, req.body.approved)) ?? Promise.reject(notFound('knowledge article')));

  app.post('/knowledge/answer', {
    schema: {
      tags: [TAGS.knowledge], summary: 'Dry-run: what would the AI answer? (step 6)',
      description: 'Runs the same lookup the AI uses on a call (`lookup_answer`), including placeholder personalisation from the lead. `found: false` means that on a call the AI would not guess: it would offer a specialist instead.',
      body: AnswerBody, response: { 200: AnswerResult, ...errors(400, 401, 404) },
    },
  }, async (req) => {
    const lead = req.body.leadId ? await d.leads.getById(d.pool, req.body.leadId) : null;
    if (req.body.leadId && !lead) throw notFound('lead');
    if (req.body.campaignId && !(await d.ops.getCampaign(d.pool, req.body.campaignId))) throw notFound('campaign');
    const hit = await d.knowledge.answer({
      campaignId: req.body.campaignId ?? null,
      topic: req.body.topic,
      question: req.body.question,
      lead: lead ?? ({ firstName: 'there', rejectionReason: '', rejectionCriteria: {} } as never),
    });
    if (!hit) return { found: false, article: null, spokenAnswer: null };
    return { found: true, article: (await d.ops.getArticle(d.pool, hit.article.id))!, spokenAnswer: hit.text };
  });
};
