import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha2.js';
import { beforeAll, describe, expect, it } from 'vitest';

ed.hashes.sha512 = sha512;
ed.hashes.sha512Async = (message) => Promise.resolve(sha512(message));

const cli = resolve(process.cwd(), 'scripts/connectors_validate.mjs');
const run = (...args: string[]) => spawnSync('node', [cli, ...args], { cwd: process.cwd(), encoding: 'utf8' });

let feed = '';
let tampered = '';
let other = '';
let sig = '';
let pubkey = '';

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'unlinkd-cli-'));
  const base = JSON.parse(readFileSync('public/connectors/catalog.v1.json', 'utf8'));
  const text = `${JSON.stringify(base, null, 2)}\n`;
  const secret = ed.utils.randomSecretKey();
  pubkey = Buffer.from(await ed.getPublicKeyAsync(secret)).toString('base64');
  const signature = await ed.signAsync(new TextEncoder().encode(text), secret);
  feed = join(dir, 'feed.json');
  tampered = join(dir, 'tampered.json');
  other = join(dir, 'other.json');
  sig = join(dir, 'feed.sig');
  writeFileSync(feed, text);
  writeFileSync(sig, Buffer.from(signature).toString('base64'));
  writeFileSync(tampered, text.replace('"catalogVersion"', '"catalogVersion": "x", "_": 0, "catalogVersionOld"'));
  writeFileSync(other, '{"version":2}');
});

describe('connectors_validate CLI', () => {
  it('fails when only --sig is given', () => {
    const result = run(feed, '--sig', sig);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/together, or neither/u);
  });

  it('fails when only --pubkey is given, or a value is empty', () => {
    expect(run(feed, '--pubkey', pubkey).status).not.toBe(0);
    expect(run(feed, '--sig', '', '--pubkey', pubkey).status).not.toBe(0);
  });

  it('validates the same file whether flags come before or after it', () => {
    const after = run(feed, '--sig', sig, '--pubkey', pubkey);
    const before = run('--sig', sig, '--pubkey', pubkey, feed);
    expect(after.status).toBe(0);
    expect(before.status).toBe(0);
    expect(before.stdout).toBe(after.stdout);
    expect(after.stdout).toContain(feed);
    expect(after.stdout).toMatch(/signature verified/u);
  });

  it('rejects unknown options and flags without a target', () => {
    expect(run(feed, '--bogus').status).not.toBe(0);
    expect(run('--sig', sig, '--pubkey', pubkey).status).not.toBe(0);
  });

  it('says plainly when the signature was not checked', () => {
    const result = run(feed);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/NOT signature-verified/u);
    expect(result.stdout).toContain(feed);
  });

  it('fails a tampered feed that carries a signature for the original', () => {
    expect(run(tampered, '--sig', sig, '--pubkey', pubkey).status).not.toBe(0);
  });

  it('fails a feed that does not match the schema', () => {
    expect(run(other).status).not.toBe(0);
  });
});
