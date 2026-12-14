import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { runAgentJob } from '../agent/src/run_job.mjs';

// A local stand-in for a data broker: opt-out form, a CAPTCHA-style gate only a person can pass,
// then a confirmation email (written to a local mbox file) whose link completes the removal.
interface Broker {
  url: string;
  mbox: string;
  submissions: string[];
  close: () => Promise<void>;
}

async function startBroker(): Promise<Broker> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unlinkd-broker-'));
  const mbox = path.join(dir, 'inbox.mbox');
  fs.writeFileSync(mbox, '');
  const submissions: string[] = [];
  let humanVerified = false;
  let base = '';

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', base);
    res.setHeader('Content-Type', 'text/html');
    if (url.pathname === '/optout') {
      res.end(`<form action="/captcha" method="get"><label>Email <input id="email" name="email"></label>
        <button id="submit" type="submit">Request removal</button></form>`);
    } else if (url.pathname === '/captcha') {
      submissions.push(url.searchParams.get('email') ?? '');
      res.end(`<p>Prove you are human</p><button id="human" onclick="document.body.insertAdjacentHTML('beforeend','<a id=continue href=/sent>Continue</a>');fetch('/verify',{method:'POST'})">I am human</button>`);
    } else if (url.pathname === '/verify') {
      humanVerified = true;
      res.end('ok');
    } else if (url.pathname === '/sent') {
      if (!humanVerified) {
        res.statusCode = 403;
        res.end('captcha not solved');
        return;
      }
      const email = submissions.at(-1) ?? '';
      fs.appendFileSync(
        mbox,
        `From broker@example.test Sat Jan 01 00:00:00 2028\nFrom: Opt-out Desk <noreply@broker.example.test>\nTo: ${email}\nSubject: Confirm your removal\nDate: ${new Date().toUTCString()}\nContent-Type: text/plain\n\nConfirm here: ${base}/confirm?token=abc123\n`
      );
      res.end('<p>Check your email to confirm.</p>');
    } else if (url.pathname === '/confirm' && url.searchParams.get('token') === 'abc123') {
      res.end('<p>Removal confirmed</p>');
    } else {
      res.statusCode = 404;
      res.end('not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    url: base,
    mbox,
    submissions,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

const launchOptions = process.env.PLAYWRIGHT_CHROMIUM_PATH
  ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH }
  : {};

function jobFor(broker: Broker) {
  return {
    version: 1,
    jobId: 'job-1',
    createdAt: new Date().toISOString(),
    connectorId: 'fixture-broker',
    connectorInstanceId: 'ci-1',
    variables: { email: 'person@example.test' },
    steps: [
      { id: 's1', title: 'Open the opt-out form', action: { kind: 'navigate', url: `${broker.url}/optout` } },
      { id: 's2', title: 'Enter email', action: { kind: 'fill', selector: '#email', value: '{{email}}' } },
      { id: 's3', title: 'Submit', action: { kind: 'click', selector: '#submit' } },
      { id: 's4', title: 'Solve the CAPTCHA', action: { kind: 'pauseForHuman', value: 'Tick the box', selector: '#continue' } },
      { id: 's5', title: 'Continue', action: { kind: 'click', selector: '#continue' } },
      { id: 's6', title: 'Wait for sent notice', action: { kind: 'waitForText', value: 'Check your email' } },
      {
        id: 's7',
        title: 'Open the confirmation email link',
        action: { kind: 'openEmailLink', value: 'Confirm your removal', url: `${broker.url}/confirm` }
      },
      { id: 's8', title: 'Confirmed', action: { kind: 'waitForText', value: 'Removal confirmed' } },
      { id: 's9', title: 'Proof', action: { kind: 'screenshot' } }
    ]
  };
}

test('the runner completes an opt-out with a person-only step and a confirmation email', async () => {
  const broker = await startBroker();
  try {
    const pauses: string[] = [];
    const result = await runAgentJob(jobFor(broker), {
      passphrase: 'correct-horse-staple-9',
      launchOptions,
      mboxPath: broker.mbox,
      emailPollMs: 100,
      emailTimeoutMs: 10_000,
      awaitHuman: async ({ stepId, page }: { stepId: string; page: Page }) => {
        pauses.push(stepId);
        await page.click('#human');
      }
    });

    expect(broker.submissions).toEqual(['person@example.test']);
    expect(pauses).toEqual(['s4']);
    expect(result.evidence).toHaveLength(1);
  } finally {
    await broker.close();
  }
});

test('a step that needs a person fails instead of being skipped when nobody can help', async () => {
  const broker = await startBroker();
  try {
    await expect(
      runAgentJob(jobFor(broker), { passphrase: 'correct-horse-staple-9', launchOptions, mboxPath: broker.mbox })
    ).rejects.toThrow(/needs a person/u);
  } finally {
    await broker.close();
  }
});

test('openEmailLink fails when no matching email arrives', async () => {
  const broker = await startBroker();
  try {
    const job = jobFor(broker);
    job.steps = [
      { id: 'e1', title: 'Wait for email', action: { kind: 'openEmailLink', value: 'Never sent', url: `${broker.url}/confirm` } }
    ];
    await expect(
      runAgentJob(job, {
        passphrase: 'correct-horse-staple-9',
        launchOptions,
        mboxPath: broker.mbox,
        emailPollMs: 50,
        emailTimeoutMs: 300
      })
    ).rejects.toThrow(/No email containing "Never sent"/u);
  } finally {
    await broker.close();
  }
});
