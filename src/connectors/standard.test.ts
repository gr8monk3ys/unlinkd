import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  catalogSourceSchema,
  feedJsonSchema,
  feedSchema,
  findCatalogProblems
} from '../../connectors/schema.mjs';
import { parseConnectorCatalogFeedV1 } from './feed';

ed.hashes.sha512 = sha512;
ed.hashes.sha512Async = (message) => Promise.resolve(sha512(message));

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const source: unknown = JSON.parse(read('connectors/catalog.source.json'));
const feedText = read('public/connectors/catalog.v1.json');
const feed = JSON.parse(feedText) as { connectors: { id: string; steps: { id: string }[] }[] };

/** Documents the app, the zod schema and the published JSON Schema must all judge the same way. */
const variants: [string, unknown][] = [
  ['the published feed', feed],
  ['wrong format version', { ...feed, version: 2 }],
  ['no connectors list', { ...feed, connectors: undefined }],
  ['bad lastReviewed', { ...feed, connectors: [{ ...feed.connectors[0], lastReviewed: 'June 2026' }] }],
  ['no steps', { ...feed, connectors: [{ ...feed.connectors[0], steps: [] }] }],
  ['unknown category', { ...feed, connectors: [{ ...feed.connectors[0], category: 'crypto' }] }],
  ['non-positive recheck', { ...feed, connectors: [{ ...feed.connectors[0], defaultRecheckDays: 0 }] }]
];

describe('connector catalog standard v1', () => {
  it('ships a JSON Schema generated from the normative zod definition', () => {
    expect(JSON.parse(read('public/connectors/catalog.v1.schema.json'))).toEqual(feedJsonSchema());
  });

  it.each(variants)('app parser, zod schema and JSON Schema agree on: %s', (_name, value) => {
    const fromJsonSchema = z.fromJSONSchema(JSON.parse(read('public/connectors/catalog.v1.schema.json')));
    const verdict = feedSchema.safeParse(value).success;
    expect(parseConnectorCatalogFeedV1(value) !== null).toBe(verdict);
    expect(fromJsonSchema.safeParse(value).success).toBe(verdict);
  });

  it('keeps the authored source and the published feed valid and sound', () => {
    expect(catalogSourceSchema.safeParse(source).success).toBe(true);
    expect(findCatalogProblems(source as never)).toEqual([]);
    expect(findCatalogProblems(feed.connectors as never)).toEqual([]);
  });

  it('publishes a feed whose signature verifies with the key the app ships', async () => {
    const pubkey = /^VITE_CONNECTOR_FEED_PUBKEY=(.+)$/mu.exec(read('.env.example'))?.[1] ?? '';
    const signature = new Uint8Array(Buffer.from(read('public/connectors/catalog.v1.sig').trim(), 'base64'));
    const key = new Uint8Array(Buffer.from(pubkey, 'base64'));
    expect(await ed.verifyAsync(signature, new TextEncoder().encode(feedText), key)).toBe(true);
  });

  it('lists the same agent actions everywhere they are written down', () => {
    const copies = ['connectors/schema.mjs', 'agent/src/schema.mjs', 'src/connectors/feed.ts', 'src/core/agent.ts'].map(
      (path) => [path, /kind: z\.enum\(\[([^\]]+)\]\)/u.exec(read(path))?.[1]?.replace(/\s/gu, '')] as const
    );
    const types = /kind: ('navigate'[^;]+);/u.exec(read('src/core/types.ts'))?.[1]?.replace(/\s/gu, '').replaceAll('|', ',');
    const expected = copies[0][1];
    expect(expected, 'connectors/schema.mjs has no action kind list').toBeTruthy();
    for (const [path, kinds] of [...copies, ['src/core/types.ts', types] as const]) {
      expect(kinds, `${path} lists different agent actions than connectors/schema.mjs. Add or remove the action in every copy.`).toBe(expected);
    }
  });

  it('flags what a JSON Schema cannot express', () => {
    const agent = (id: string, action: object) => ({ id, type: 'agent', title: 't', action });
    const problems = findCatalogProblems([
      { id: 'a', steps: [agent('s', { kind: 'screenshot' }), agent('s', { kind: 'fill', selector: '#x' })] },
      { id: 'a', steps: [agent('n', { kind: 'navigate' }), agent('c', { kind: 'click' })] },
      { id: 'b', steps: [agent('e', { kind: 'openEmailLink', value: 'Desk' }), agent('p', { kind: 'pauseForHuman' })] }
    ]);
    expect(problems).toEqual([
      'a: duplicate step id s',
      'a/s: fill needs a value',
      'duplicate connector id: a',
      'a/n: navigate needs a url',
      'a/c: click needs a selector',
      'b/e: openEmailLink needs a value (sender or subject text) and a url the link must be under'
    ]);
  });
});
