# unlinkd-agent

Local CLI tooling for `unlinkd` that runs on your machine (not deployed to Cloudflare Pages).

## Install

```bash
cd agent
npm install
npm run install:browsers
```

## Run a Playwright agent job

1. In the web app, add a connector instance that includes agent steps (example: `Agent: Capture URL Screenshot`).
2. Export an agent job JSON from the connector instance.

Run it locally:

```bash
cd agent
export UNLINKD_PASSPHRASE="your passphrase"
node src/cli.mjs run ../path/to/unlinkd-agent-job.json --set targetUrl="https://example.com" --out ./agent-results.json
```

Then in the web app:
- Connectors tab -> Import Agent Results (JSON)

## Form steps, people-only steps and confirmation emails

A connector's agent steps can use these actions:

| kind | fields | does |
| --- | --- | --- |
| `navigate` | `url` | opens the page |
| `fill` | `selector`, `value` | types into a field; `value` may use `{{variables}}` |
| `click` | `selector` | clicks |
| `waitForText` | `value` | waits until the text is on the page |
| `pauseForHuman` | `value` (what to do), optional `selector` | stops until a person has done it (CAPTCHA, login, consent). The CLI prompts on the terminal and needs `--headed`; without `--headed` the step fails instead of being skipped. If `selector` is given the runner then waits for it. unlinkd never tries to solve a CAPTCHA itself. |
| `openEmailLink` | `value` (text in the sender or subject), `url` (link prefix) | reads the newest matching message in a local `.mbox` export given with `--mbox`, and opens the first link under the prefix. It only reads that file; it never connects to a mail server. |
| `screenshot` | optional `selector` | saves encrypted evidence |

```bash
node src/cli.mjs run job.json --headed --mbox ~/Mail/optouts.mbox --set email="you@example.com"
```

`e2e/agent-runner.spec.ts` runs this against a local fixture broker (form, CAPTCHA-style gate, confirmation email).

### Recording and verifying a broker form map (owner procedure)

No shipped connector fills in a form yet (the shipped agent steps only open a page and take a screenshot): the form selectors can only be learned from the live site, and the tests never contact one. For each broker:

1. Open its opt-out page in a normal browser with your own details. Note the selector of each field and button (browser devtools, "Copy selector"), where a CAPTCHA or login appears, and the sender and subject of the confirmation email.
2. Write the steps in `connectors/catalog.source.json` as `type: "agent"` steps using the table above (keep the existing manual steps as the fallback), then `node scripts/connectors_validate.mjs` and publish/sign as usual.
3. Run the job once with `--headed` and your own record, save the evidence screenshots, and confirm the broker's own confirmation page. Only then set `lastReviewed`.
4. Re-run after any broker site change; a selector that stops matching makes the step fail loudly, and the manual steps still work.

## Mailbox discovery for large .mbox files

```bash
cd agent
node src/cli.mjs mbox-discover /path/to/mailbox.mbox --out ./accounts.csv
```

Import `accounts.csv` in the web app under Accounts -> Import Accounts CSV.
