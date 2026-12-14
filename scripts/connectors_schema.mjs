import fs from 'node:fs';
import { feedJsonSchema } from '../connectors/schema.mjs';

const OUT = 'public/connectors/catalog.v1.schema.json';
fs.writeFileSync(OUT, `${JSON.stringify(feedJsonSchema(), null, 2)}\n`);
console.log(`Wrote ${OUT}`);
