import { describe, expect, it } from 'vitest';
import { findEmailLink } from '../../agent/src/mailbox.mjs';

const since = new Date('2028-01-01T00:00:00Z');

function message(headers: string, body: string): string {
  return `From broker@example.test Sat Jan 01 00:00:00 2028\n${headers}\n\n${body}\n`;
}

describe('findEmailLink', () => {
  const plain = message(
    'From: Desk <noreply@broker.example.test>\nSubject: Confirm your removal\nDate: Sat, 01 Jan 2028 10:00:00 +0000',
    'Click https://broker.example.test/confirm?token=a&amp;b=1 to confirm. Or https://other.example.test/x'
  );

  it('returns the link under the prefix from a matching message', () => {
    expect(findEmailLink(plain, { contains: 'confirm your removal', urlPrefix: 'https://broker.example.test/', since })).toBe(
      'https://broker.example.test/confirm?token=a&b=1'
    );
  });

  it('ignores messages from before the job started', () => {
    expect(findEmailLink(plain, { contains: 'removal', urlPrefix: 'https://broker.example.test/', since: new Date('2028-02-01') })).toBeNull();
  });

  it('never returns a link outside the expected prefix', () => {
    expect(findEmailLink(plain, { contains: 'removal', urlPrefix: 'https://evil.example/', since })).toBeNull();
  });

  it('never returns a link on another host that merely starts with the prefix text', () => {
    const lookalike = message(
      'From: Desk <noreply@broker.example.test>\nSubject: Confirm your removal\nDate: Sat, 01 Jan 2028 10:00:00 +0000',
      'https://broker.example.test.evil.example/confirm https://broker.example.test@evil.example/confirm'
    );
    expect(findEmailLink(lookalike, { contains: 'removal', urlPrefix: 'https://broker.example.test', since })).toBeNull();
    expect(findEmailLink(plain, { contains: 'removal', urlPrefix: 'https://broker.example.test', since })).toBe(
      'https://broker.example.test/confirm?token=a&b=1'
    );
  });

  it('matches on sender and decodes quoted-printable and base64 bodies', () => {
    const qp = message(
      'From: Desk <noreply@broker.example.test>\nSubject: Hello\nDate: Sat, 01 Jan 2028 10:00:00 +0000\nContent-Transfer-Encoding: quoted-printable',
      'Go: https://broker.example.test/c?t=3D1=\n23'
    );
    const b64 = message(
      'From: Other <a@b.test>\nSubject: Hi\nDate: Sat, 01 Jan 2028 11:00:00 +0000\nContent-Transfer-Encoding: base64',
      Buffer.from('https://broker.example.test/b64').toString('base64')
    );
    expect(findEmailLink(qp, { contains: 'broker.example.test', urlPrefix: 'https://broker.example.test/', since })).toBe(
      'https://broker.example.test/c?t=123'
    );
    expect(findEmailLink(b64, { contains: 'a@b.test', urlPrefix: 'https://broker.example.test/', since })).toBe(
      'https://broker.example.test/b64'
    );
  });

  it('prefers the newest matching message', () => {
    const newer = message(
      'From: Desk <noreply@broker.example.test>\nSubject: Confirm your removal\nDate: Sat, 01 Jan 2028 12:00:00 +0000',
      'https://broker.example.test/confirm?token=new'
    );
    expect(findEmailLink(plain + newer, { contains: 'removal', urlPrefix: 'https://broker.example.test/', since })).toBe(
      'https://broker.example.test/confirm?token=new'
    );
  });
});
