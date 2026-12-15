// Normative definition of the unlinkd connector catalog format, version 1.
// publish, the validator and the generated JSON Schema all read this file;
// the app's runtime parser (src/connectors/feed.ts) must accept the same
// documents, which src/connectors/standard.test.ts enforces.
import { z } from 'zod';

export const FEED_FORMAT_VERSION = 1;

export const connectorStepSchema = z.union([
  z.object({
    id: z.string().min(1).describe('Stable step id, unique within the connector.'),
    type: z.literal('manual'),
    title: z.string().min(1),
    instructions: z.string().min(1).describe('What the person does, in plain words.'),
    evidenceHint: z.string().optional().describe('What proof to capture for this step.')
  }),
  z.object({
    id: z.string().min(1).describe('Stable step id, unique within the connector.'),
    type: z.literal('agent'),
    title: z.string().min(1),
    action: z.object({
      kind: z.enum(['navigate', 'fill', 'click', 'waitForText', 'pauseForHuman', 'openEmailLink', 'screenshot']),
      selector: z.string().optional().describe('CSS selector for fill/click/waitForText.'),
      value: z.string().optional().describe('Text to type, text to wait for, what to ask the person (pauseForHuman), or sender/subject text to match (openEmailLink).'),
      url: z.string().optional().describe('Target of a navigate step, or the origin and path a confirmation link must be under (openEmailLink).')
    }),
    evidenceHint: z.string().optional()
  })
]);

export const connectorDefinitionSchema = z.object({
  id: z.string().min(1).describe('Stable connector id, unique in the catalog, e.g. broker-whitepages.'),
  name: z.string().min(1),
  category: z.enum(['broker', 'account', 'search', 'other']),
  description: z.string().min(1),
  defaultRecheckDays: z.number().int().positive().describe('Days after completion before the removal should be re-checked.'),
  steps: z.array(connectorStepSchema).min(1),
  jurisdictions: z.array(z.string()).optional().describe('Where the procedure applies, e.g. US-CA. Absent means anywhere.'),
  lastReviewed: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/u, 'lastReviewed must be an ISO date (YYYY-MM-DD)')
    .describe('Date the steps were last verified against the live provider.')
});

export const catalogSourceSchema = z.array(connectorDefinitionSchema);

export const feedSchema = z.object({
  version: z.literal(FEED_FORMAT_VERSION).describe('Format major version. Breaking changes publish a new major.'),
  catalogVersion: z.string().min(1).describe('Label of this catalog release, usually a date.'),
  generatedAt: z.string().min(1).describe('ISO timestamp the feed was generated; consumers reject older feeds.'),
  connectors: z.array(connectorDefinitionSchema)
});

/** JSON Schema (draft 2020-12) of a published feed, for consumers outside this codebase. */
export function feedJsonSchema() {
  return {
    ...z.toJSONSchema(feedSchema, { io: 'input' }),
    title: 'unlinkd connector catalog feed v1'
  };
}

/**
 * Rules a JSON Schema cannot express. Returns human-readable problems, empty when the catalog is sound.
 * @param {{ id: string, steps: { id: string, type: string, action?: { kind: string, url?: string, selector?: string, value?: string } }[] }[]} connectors
 */
export function findCatalogProblems(connectors) {
  const problems = [];
  const seen = new Set();
  for (const connector of connectors) {
    if (seen.has(connector.id)) {
      problems.push(`duplicate connector id: ${connector.id}`);
    }
    seen.add(connector.id);

    const stepIds = new Set();
    for (const step of connector.steps) {
      if (stepIds.has(step.id)) {
        problems.push(`${connector.id}: duplicate step id ${step.id}`);
      }
      stepIds.add(step.id);

      // Same requirements the local agent enforces when it runs the step.
      const action = step.type === 'agent' ? step.action : undefined;
      if (action?.kind === 'navigate' && !action.url) {
        problems.push(`${connector.id}/${step.id}: navigate needs a url`);
      }
      if ((action?.kind === 'click' || action?.kind === 'fill') && !action.selector) {
        problems.push(`${connector.id}/${step.id}: ${action.kind} needs a selector`);
      }
      if ((action?.kind === 'fill' || action?.kind === 'waitForText') && action.value === undefined) {
        problems.push(`${connector.id}/${step.id}: ${action.kind} needs a value`);
      }
      if (action?.kind === 'openEmailLink' && !(action.value && URL.canParse(action.url ?? ''))) {
        problems.push(`${connector.id}/${step.id}: openEmailLink needs a value (sender or subject text) and a url the link must be under`);
      }
    }
  }
  return problems;
}
