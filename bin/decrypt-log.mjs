#!/usr/bin/env node
// decrypt-log <file.enc> — local only: node --env-file=.env bin/decrypt-log.mjs <file>
// Needs LOG_KEY (same value as the repo secret). Prints the producer's full output.
import { createDecipheriv, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const key = process.env.LOG_KEY;
if (!file || !key) { console.error('usage: LOG_KEY=… decrypt-log <file.enc>'); process.exit(2); }
const b = readFileSync(file);
if (b.subarray(0, 4).toString() !== 'BSL1') { console.error('not an encrypted producer log'); process.exit(1); }
const d = createDecipheriv('aes-256-gcm', createHash('sha256').update(key).digest(), b.subarray(4, 16));
d.setAuthTag(b.subarray(16, 32));
process.stdout.write(Buffer.concat([d.update(b.subarray(32)), d.final()]));
