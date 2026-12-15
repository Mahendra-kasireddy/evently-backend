/**
 * Moves files the LOCAL upload driver stored on this computer to Cloudinary,
 * and points the database at them.
 *
 * Why: uploads made through a local backend are saved as
 * "/api/upload/file/<key>" and the file sits in ./uploads on this machine.
 * The production app resolves that path against the production server,
 * which has no such file — so the image shows nothing.
 *
 * What it does:
 *   1. Scans every collection for strings containing "/api/upload/file/<key>".
 *   2. Uploads each referenced file from ./uploads to Cloudinary. The public
 *      id comes from the storage key exactly as the Cloudinary driver does, so
 *      the `…key` fields stay valid and need no change.
 *   3. Rewrites every such string to the file's Cloudinary https URL, and marks
 *      its `media_assets` record as a Cloudinary asset.
 *
 * Files the database references but this computer no longer has are listed
 * and left alone. Nothing is deleted — ./uploads stays as it is.
 *
 * Usage:
 *   npm run assets:migrate-local                              # dry run: report only
 *   npm run assets:migrate-local -- --apply --confirm=<cloud name>
 *
 * Needs MONGO_URI (and MONGO_DB_NAME if you use it) plus CLOUDINARY_CLOUD_NAME,
 * CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET in .env. Secrets are never
 * printed.
 */
import 'dotenv/config';
import { promises as fs } from 'fs';
import { extname, resolve, sep } from 'path';
import mongoose from 'mongoose';

import configuration from '../src/config/configuration';
import {
  CloudinaryStorageDriver,
  resourceTypeOf,
} from '../src/modules/upload/drivers/cloudinary.driver';

const ROUTE = '/api/upload/file/';
/** A local file URL, absolute or root-relative; group 1 is the storage key. */
const LOCAL_URL = /(?:https?:\/\/[^\s"'()<>]*?)?\/api\/upload\/file\/([A-Za-z0-9._\-/]+)/g;

const CONTENT_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

interface Args {
  apply: boolean;
  confirm: string;
}

function parseArgs(argv: string[]): Args {
  const confirm = argv.find((a) => a.startsWith('--confirm='))?.slice('--confirm='.length) ?? '';
  return { apply: argv.includes('--apply'), confirm };
}

function redactedUri(uri: string): string {
  return uri.replace(/\/\/([^:]+):[^@]+@/, '//$1:***@');
}

/** Every storage key referenced anywhere inside a document. */
function collectKeys(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') {
    if (!value.includes(ROUTE)) return;
    for (const m of value.matchAll(LOCAL_URL)) into.add(m[1]);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v) => collectKeys(v, into));
    return;
  }
  if (value && typeof value === 'object' && !(value instanceof Date) && !isObjectId(value)) {
    Object.values(value as Record<string, unknown>).forEach((v) => collectKeys(v, into));
  }
}

function isObjectId(v: unknown): boolean {
  return (v as { _bsontype?: string })?._bsontype === 'ObjectId';
}

/** The document with every local URL swapped for its Cloudinary one. */
function rewrite(value: unknown, urls: Map<string, string>): unknown {
  if (typeof value === 'string') {
    if (!value.includes(ROUTE)) return value;
    return value.replace(LOCAL_URL, (whole, key: string) => urls.get(key) ?? whole);
  }
  if (Array.isArray(value)) return value.map((v) => rewrite(v, urls));
  if (value && typeof value === 'object' && !(value instanceof Date) && !isObjectId(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      out[k] = rewrite(v, urls);
    return out;
  }
  return value;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error('MONGO_URI is not set. Add it to .env first.');
    process.exit(1);
  }

  const values = configuration() as unknown as {
    upload: {
      cloudinary: { cloudName: string; apiKey: string; apiSecret: string; folder: string };
      local: { dir: string };
    };
  };
  const cloud = values.upload.cloudinary;
  if (!cloud.cloudName || !cloud.apiKey || !cloud.apiSecret) {
    console.error(
      'Cloudinary is not configured. Copy CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and ' +
        'CLOUDINARY_API_SECRET from the Render dashboard into .env first.',
    );
    process.exit(1);
  }
  if (args.apply && args.confirm !== cloud.cloudName) {
    console.error(
      `Refusing to write: pass --confirm=<your Cloudinary cloud name> with --apply, ` +
        `so the target account is named on purpose.`,
    );
    process.exit(1);
  }

  const root = resolve(process.cwd(), values.upload.local.dir);
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 8000,
    ...(process.env.MONGO_DB_NAME ? { dbName: process.env.MONGO_DB_NAME } : {}),
  });
  const db = mongoose.connection.db;
  if (!db) throw new Error('No database connection');

  console.log(`mode      : ${args.apply ? 'APPLY' : 'dry run (nothing is changed)'}`);
  console.log(`database  : ${db.databaseName} (${redactedUri(uri)})`);
  console.log(`cloudinary: ${cloud.cloudName}, folder "${cloud.folder}"`);
  console.log(`local dir : ${root}\n`);

  // 1. Find every referenced key, and where.
  const collections = (await db.listCollections({}, { nameOnly: true }).toArray())
    .map((c) => c.name)
    .filter((n) => !n.startsWith('system.'));
  const keys = new Set<string>();
  const docsWith = new Map<string, number>();
  for (const name of collections) {
    let count = 0;
    for await (const doc of db.collection(name).find({})) {
      const found = new Set<string>();
      collectKeys(doc, found);
      if (found.size) {
        count += 1;
        found.forEach((k) => keys.add(k));
      }
    }
    if (count) docsWith.set(name, count);
  }

  console.log(`local file references: ${keys.size} files in`);
  for (const [name, n] of docsWith) console.log(`  - ${name}: ${n} document(s)`);
  if (!keys.size) {
    console.log('\nNothing to move — every stored file already has a full URL.');
    await mongoose.disconnect();
    return;
  }

  // 2. Which of them this computer still has.
  const present: string[] = [];
  const missing: string[] = [];
  for (const key of keys) {
    const path = resolve(root, key);
    if (!path.startsWith(root + sep)) {
      missing.push(`${key} (outside the uploads folder — skipped)`);
      continue;
    }
    try {
      await fs.access(path);
      present.push(key);
    } catch {
      missing.push(key);
    }
  }
  console.log(`\nfound on this computer: ${present.length}`);
  if (missing.length) {
    console.log(`missing (left as they are — re-upload these by hand): ${missing.length}`);
    missing.slice(0, 40).forEach((k) => console.log(`  - ${k}`));
    if (missing.length > 40) console.log(`  … and ${missing.length - 40} more`);
  }

  if (!args.apply) {
    console.log(
      `\nDry run only. To upload ${present.length} file(s) and update the database:\n` +
        `  npm run assets:migrate-local -- --apply --confirm=${cloud.cloudName}`,
    );
    await mongoose.disconnect();
    return;
  }

  // 3. Upload.
  const driver = new CloudinaryStorageDriver({
    cloudName: cloud.cloudName,
    apiKey: cloud.apiKey,
    apiSecret: cloud.apiSecret,
    folder: cloud.folder,
  });
  const urls = new Map<string, string>();
  const meta = new Map<string, { publicId: string; resourceType: string }>();
  let failed = 0;
  for (const [i, key] of present.entries()) {
    const type = CONTENT_TYPES[extname(key).toLowerCase()] ?? 'application/octet-stream';
    try {
      const body = await fs.readFile(resolve(root, key));
      const stored = await driver.put(key, body, type);
      urls.set(key, stored.url);
      meta.set(key, {
        publicId: stored.publicId ?? '',
        resourceType: stored.resourceType ?? resourceTypeOf(key, type),
      });
      console.log(`  [${i + 1}/${present.length}] uploaded ${key}`);
    } catch (err) {
      failed += 1;
      console.log(`  [${i + 1}/${present.length}] FAILED ${key}: ${(err as Error).message}`);
    }
  }

  // 4. Rewrite references (only to files that uploaded).
  let updatedDocs = 0;
  for (const name of docsWith.keys()) {
    const col = db.collection(name);
    for await (const doc of col.find({})) {
      const set: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(doc)) {
        if (field === '_id') continue;
        const next = rewrite(value, urls);
        if (JSON.stringify(next) !== JSON.stringify(value)) set[field] = next;
      }
      if (Object.keys(set).length) {
        await col.updateOne({ _id: doc._id }, { $set: set });
        updatedDocs += 1;
      }
    }
  }

  // 5. The upload records: now Cloudinary assets.
  let assets = 0;
  for (const [key, url] of urls) {
    const m = meta.get(key);
    const res = await db.collection('media_assets').updateOne(
      { key },
      {
        $set: {
          provider: 'cloudinary',
          url,
          publicId: m?.publicId ?? '',
          resourceType: m?.resourceType ?? '',
        },
      },
    );
    assets += res.modifiedCount;
  }

  console.log(
    `\ndone: uploaded ${urls.size}, failed ${failed}, documents updated ${updatedDocs}, ` +
      `upload records updated ${assets}.`,
  );
  if (failed) console.log('Re-run the same command to retry the ones that failed.');
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(`\nStopped: ${(err as Error).message}`);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
