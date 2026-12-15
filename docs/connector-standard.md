# unlinkd Connector Catalog Standard, v1

The connector catalog is a signed, versioned JSON document that says how to get
removed from a data broker (or lock down an account): which steps, in what
order, how often to re-check, where it applies, and when a person last verified
it. Any tool may consume it. This page is the contract; how the catalog is
reviewed and kept fresh is in [connector-governance.md](connector-governance.md).

## What is published

All files are served from `/connectors/` on the unlinkd site.

| File | Purpose |
| --- | --- |
| `catalog.v1.json` | The feed. Exact bytes are what is signed. |
| `catalog.v1.sig` | Base64 Ed25519 signature over those exact bytes. |
| `catalog.v1.schema.json` | JSON Schema (draft 2020-12) of the feed. |

The public key that verifies the signature is the `VITE_CONNECTOR_FEED_PUBKEY`
value in [`.env.example`](../.env.example) (base64, 32 bytes).

## Feed shape

```json
{
  "version": 1,
  "catalogVersion": "2026-06-08",
  "generatedAt": "2026-06-08T12:00:00.000Z",
  "connectors": [ { "id": "broker-whitepages", "...": "..." } ]
}
```

Each connector has:

- `id`, `name`, `category` (`broker`, `account`, `search`, `other`), `description`
- `defaultRecheckDays`: days after a completed removal before it should be re-checked
- `jurisdictions` (optional): where the procedure applies, e.g. `US-CA`; absent means anywhere
- `lastReviewed`: ISO date the steps were last verified against the live provider
- `steps`: one or more of
  - `manual`: `id`, `title`, `instructions`, optional `evidenceHint` (what proof to capture)
  - `agent`: `id`, `title`, `action` (`kind` is `navigate`, `fill`, `click`, `waitForText` or `screenshot`, with `url`, `selector`, `value` as the kind needs), optional `evidenceHint`. An agent step is a form map entry for the local Playwright agent.

The schema file is generated from [`connectors/schema.mjs`](../connectors/schema.mjs)
and is the field-by-field reference. Rules a schema cannot express, and which
the validator also enforces: connector ids are unique in the catalog, step ids
are unique within a connector, and each agent action carries what the agent
needs to run it (`navigate` a `url`, `click` a `selector`, `fill` a `selector`
and `value`, `waitForText` a `value`).

## Versioning and stability

- `version` is the format's major version. It is `1` today.
- Inside a major version a release may only add optional fields and new
  connectors, and may never remove or change the meaning of a field. Consumers
  must ignore fields they do not know.
- A breaking change publishes a new major in new files (`catalog.v2.json`,
  `.sig`, `.schema.json`). Existing `v1` files are not edited in place for
  breaking changes.
- `catalogVersion` labels a release and `generatedAt` orders releases. A
  consumer must refuse a feed whose `generatedAt` is older than the one it
  holds, so a stale mirror cannot roll it back.

## Trust model

1. Fetch `catalog.v1.json` and `catalog.v1.sig`.
2. Verify the signature over the raw feed bytes, before parsing, with the
   published key. Refuse the feed if it fails. Unsigned copies are unverified.
3. Validate against the schema.
4. Treat a connector whose `lastReviewed` is older than 90 days as unverified
   and say so to the user; the repo's CI fails a connector older than 365 days.

The reference consumer is the validator, which does steps 2 and 3:

```bash
node scripts/connectors_validate.mjs catalog.v1.json \
  --sig catalog.v1.sig --pubkey sRrWiocnHbnAcLQ59Bl6gQVUoDUVeLVw2lesvu2mWKM=
```

The app's own implementation is `src/connectors/feed.ts`.

## Contributing a connector

1. Edit `connectors/catalog.source.json` as described in
   [connector-governance.md](connector-governance.md). Set `lastReviewed` only
   after you verified the steps against the live provider.
2. Run `npm test` (it includes `src/connectors/standard.test.ts`) and
   `npm run connectors:validate`, which also reports a published feed that has
   fallen behind the source.
3. Open a pull request. Today the maintainer reviews it and, after merge, signs a
   new release with `npm run connectors:publish`. Contributors never hold the key.

If you change the schema, run `npm run connectors:schema` to regenerate
`public/connectors/catalog.v1.schema.json`; a test fails when it is stale.

## Privacy

The catalog contains procedures only. It never contains anyone's personal data,
and fetching it sends nothing about the person.
