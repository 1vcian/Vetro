// R2 access for the app catalog's tools (M6, ADR 0033), shared by add.mjs and
// remove.mjs: credentials from ~/.config/vetro/r2.env (VETRO_R2_ENV to point
// elsewhere, values never printed), objects written with the aws CLI (as
// tools/aosp/upload-snapshot.sh) with their SHA-256 in the metadata.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CATALOG_FORMAT } from '../../web/node/catalog.mjs';

export const die = (msg) => {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
};
export const log = (msg) => console.log(msg);
export const hex = (algo, bytes) => createHash(algo).update(bytes).digest('hex');

/** R2 settings from the env file (values never printed). */
export function r2() {
  const file = process.env.VETRO_R2_ENV ?? join(homedir(), '.config/vetro/r2.env');
  if (!existsSync(file)) die(`${file} missing (R2 credentials)`);
  const env = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) env[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  for (const k of ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_URL']) if (!env[k]) die(`${file}: ${k} missing`);
  const awsEnv = { ...process.env, AWS_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY, AWS_DEFAULT_REGION: 'auto' };
  const aws = (args, { input } = {}) => spawnSync('aws', ['--endpoint-url', env.R2_ENDPOINT, ...args], { env: awsEnv, input, encoding: 'buffer', maxBuffer: 64 << 20 });
  return { bucket: env.R2_BUCKET, publicUrl: env.R2_PUBLIC_URL.replace(/\/$/, ''), aws };
}

/**
 * Uploads a local file unless the same bytes are there (sha256 metadata);
 * other bytes under the same key are an error unless `replace` or `mutable`.
 */
export function put(R, file, key, type, cache, { mutable = false, replace = false } = {}) {
  const sha = hex('sha256', readFileSync(file));
  const head = R.aws(['s3api', 'head-object', '--bucket', R.bucket, '--key', key, '--query', 'Metadata.sha256', '--output', 'text']);
  const have = head.status === 0 ? head.stdout.toString().trim() : '';
  if (have === sha) {
    log(`already on R2: ${key}`);
    return;
  }
  if (have && have !== 'None' && !replace && !mutable) die(`${key} exists on R2 with another SHA-256 (${have}); --replace to overwrite`);
  const r = R.aws(['s3', 'cp', '--only-show-errors', '--metadata', `sha256=${sha}`, '--content-type', type, '--cache-control', cache, file, `s3://${R.bucket}/${key}`]);
  if (r.status !== 0) die(`upload of ${key} failed: ${r.stderr.toString().trim()}`);
  log(`uploaded: ${key}`);
}

/** The catalog currently on R2, or a new one (`missing: 'die'` to refuse that). */
export function currentCatalog(R, { missing = 'new' } = {}) {
  const tmp = join(tmpdir(), `vetro-catalog-${process.pid}.json`);
  const r = R.aws(['s3', 'cp', '--only-show-errors', `s3://${R.bucket}/catalog/v1.json`, tmp]);
  if (r.status !== 0) {
    const err = r.stderr.toString();
    if (/404|Not Found|NoSuchKey|does not exist/i.test(err)) {
      if (missing === 'die') die('no catalog/v1.json on R2');
      log('no catalog on R2 yet: starting a new one');
      return { format: CATALOG_FORMAT, apps: [] };
    }
    die(`reading catalog/v1.json from R2 failed: ${err.trim()}`);
  }
  return JSON.parse(readFileSync(tmp, 'utf8'));
}

/** Writes the catalog to R2 (no-cache, mutable): always the last object written. */
export function putCatalog(R, file) {
  put(R, file, 'catalog/v1.json', 'application/json', 'no-cache', { mutable: true });
}
