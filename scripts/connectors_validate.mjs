// Validates a connector catalog the way a contributor or a consuming tool should.
//   node scripts/connectors_validate.mjs                      the source and the published feed in this repo (schema only)
//   node scripts/connectors_validate.mjs feed.json --sig feed.sig --pubkey <base64>
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha2.js';
import { catalogSourceSchema, feedSchema, findCatalogProblems } from '../connectors/schema.mjs';

ed.hashes.sha512 = sha512;
ed.hashes.sha512Async = (message) => Promise.resolve(sha512(message));

const SOURCE_PATH = 'connectors/catalog.source.json';
const FEED_PATH = 'public/connectors/catalog.v1.json';
const SIG_PATH = 'public/connectors/catalog.v1.sig';

const failures = [];
const fail = (label, message) => failures.push(`${label}: ${message}`);

function validate(label, value, schema) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    fail(label, parsed.error.message);
    return null;
  }
  const connectors = Array.isArray(parsed.data) ? parsed.data : parsed.data.connectors;
  findCatalogProblems(connectors).forEach((problem) => fail(label, problem));
  return connectors;
}

async function verifySignature(label, feedText, sigPath, pubkey) {
  const signature = new Uint8Array(Buffer.from(fs.readFileSync(sigPath, 'utf8').trim(), 'base64'));
  const key = new Uint8Array(Buffer.from(pubkey, 'base64'));
  if (!(await ed.verifyAsync(signature, new TextEncoder().encode(feedText), key))) {
    fail(label, `signature in ${sigPath} does not verify`);
  }
}

function usageError(message) {
  console.error(message);
  process.exit(2);
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    strict: true,
    options: { sig: { type: 'string' }, pubkey: { type: 'string' } }
  });
} catch (error) {
  usageError(error.message);
}

const [target, ...extra] = args.positionals;
const { sig, pubkey } = args.values;
if (extra.length > 0) {
  usageError(`Expected one feed file, got ${args.positionals.length}.`);
}
if ((sig !== undefined || pubkey !== undefined) && !(sig && pubkey)) {
  usageError('Pass --sig <file> and --pubkey <base64> together, or neither: a signature is only checked when both are given.');
}
if (sig && !target) {
  usageError('--sig and --pubkey need a feed file to check: node scripts/connectors_validate.mjs <feed.json> --sig <file> --pubkey <base64>');
}

let verified = false;
if (target) {
  const text = fs.readFileSync(target, 'utf8');
  validate(target, JSON.parse(text), feedSchema);
  if (sig) {
    await verifySignature(target, text, sig, pubkey);
    verified = true;
  }
} else {
  const source = validate(SOURCE_PATH, JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8')), catalogSourceSchema);
  const published = validate(FEED_PATH, JSON.parse(fs.readFileSync(FEED_PATH, 'utf8')), feedSchema);
  if (source && published) {
    const publishedIds = new Set(published.map((connector) => connector.id));
    const missing = source.filter((connector) => !publishedIds.has(connector.id)).map((connector) => connector.id);
    if (missing.length > 0) {
      fail(FEED_PATH, `lags the source, republish with npm run connectors:publish (missing: ${missing.join(', ')})`);
    }
  }
}

if (failures.length > 0) {
  failures.forEach((message) => console.error(message));
  process.exit(1);
}
const checked = target ?? `${SOURCE_PATH} and ${FEED_PATH}`;
console.log(
  verified
    ? `${checked}: schema-valid and signature verified.`
    : `${checked}: schema-valid, NOT signature-verified (pass --sig and --pubkey to check the signature).`
);
