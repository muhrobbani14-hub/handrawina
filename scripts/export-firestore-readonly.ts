import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import {
  DocumentReference,
  FieldPath,
  GeoPoint,
  getFirestore,
  Timestamp,
  type CollectionReference,
  type DocumentData,
  type QueryDocumentSnapshot,
} from 'firebase-admin/firestore';

const PAGE_SIZE = 250;
const DEFAULT_MAX_DOCUMENTS = 10_000;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Options {
  outputPath: string;
  projectId: string;
  databaseId: string;
  maxDocuments: number;
}

function parseArgs(argv: string[]): Options {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) {
      throw new Error(`Nilai untuk ${arg} belum diisi.`);
    }
    values.set(arg, next);
    index += 1;
  }

  const outputPath = values.get('--out');
  if (!outputPath) {
    throw new Error(
      'Tentukan lokasi file di luar folder proyek dengan --out, misalnya --out C:\\Users\\adam\\Downloads\\handrawina-firestore-backup.jsonl.'
    );
  }

  const projectId = values.get('--project-id');
  const databaseId = values.get('--database-id');
  if (!projectId || !databaseId) {
    throw new Error(
      'Untuk mencegah salah project, sertakan --project-id dan --database-id secara eksplisit.'
    );
  }

  const maxDocuments = Number(values.get('--max-documents') ?? DEFAULT_MAX_DOCUMENTS);
  if (!Number.isSafeInteger(maxDocuments) || maxDocuments < 1) {
    throw new Error('--max-documents harus berupa bilangan bulat positif.');
  }

  return {
    outputPath: resolve(outputPath),
    projectId,
    databaseId,
    maxDocuments,
  };
}

function assertOutputOutsideRepo(outputPath: string): void {
  const pathFromRepo = relative(REPO_ROOT, outputPath);
  if (pathFromRepo === '' || (!pathFromRepo.startsWith('..') && !isAbsolute(pathFromRepo))) {
    throw new Error('Simpan backup di luar folder proyek agar data pribadi tidak ikut ter-commit.');
  }
}

function encodeValue(value: unknown): unknown {
  if (value instanceof Timestamp) {
    return { __firestoreType: 'timestamp', seconds: value.seconds, nanoseconds: value.nanoseconds };
  }
  if (value instanceof GeoPoint) {
    return { __firestoreType: 'geopoint', latitude: value.latitude, longitude: value.longitude };
  }
  if (value instanceof DocumentReference) {
    return { __firestoreType: 'reference', path: value.path };
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { __firestoreType: 'bytes', base64: Buffer.from(value).toString('base64') };
  }
  if (value instanceof Date) {
    return { __firestoreType: 'date', iso: value.toISOString() };
  }
  if (Array.isArray(value)) return value.map(encodeValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, nested]) => [key, encodeValue(nested)])
    );
  }
  if (typeof value === 'bigint') return { __firestoreType: 'bigint', value: value.toString() };
  return value;
}

async function writeLine(stream: WriteStream, value: unknown): Promise<void> {
  if (!stream.write(`${JSON.stringify(value)}\n`)) {
    await once(stream, 'drain');
  }
}

async function exportCollection(
  collection: CollectionReference<DocumentData>,
  stream: WriteStream,
  state: { documentCount: number; maxDocuments: number }
): Promise<void> {
  let lastDocument: QueryDocumentSnapshot<DocumentData> | undefined;

  while (true) {
    const remaining = state.maxDocuments - state.documentCount;
    const pageLimit = Math.min(PAGE_SIZE, Math.max(1, remaining + 1));
    let query = collection.orderBy(FieldPath.documentId()).limit(pageLimit);
    if (lastDocument) query = query.startAfter(lastDocument);
    const snapshot = await query.get();
    if (snapshot.empty) return;
    if (remaining <= 0) {
      throw new Error(
        `Batas aman ${state.maxDocuments} dokumen tercapai. File belum lengkap; cek ukuran data sebelum menjalankan ulang dengan batas lebih tinggi.`
      );
    }
    if (snapshot.size > remaining) {
      throw new Error(
        `Database memiliki lebih dari batas aman ${state.maxDocuments} dokumen. File belum lengkap; cek ukuran data sebelum menjalankan ulang dengan batas lebih tinggi.`
      );
    }

    for (const document of snapshot.docs) {
      state.documentCount += 1;
      await writeLine(stream, {
        type: 'document',
        path: document.ref.path,
        data: encodeValue(document.data()),
      });

      const subcollections = await document.ref.listCollections();
      for (const subcollection of subcollections) {
        await exportCollection(subcollection, stream, state);
      }
    }

    lastDocument = snapshot.docs[snapshot.docs.length - 1];
    if (snapshot.size < pageLimit) return;
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  assertOutputOutsideRepo(options.outputPath);
  await mkdir(dirname(options.outputPath), { recursive: true });

  const stream = createWriteStream(options.outputPath, { encoding: 'utf8', flags: 'wx' });
  await once(stream, 'open');
  const app = initializeApp(
    { credential: applicationDefault(), projectId: options.projectId },
    'handrawina-readonly-firestore-export'
  );

  const state = { documentCount: 0, maxDocuments: options.maxDocuments };
  try {
    const db = getFirestore(app, options.databaseId);
    await writeLine(stream, {
      type: 'manifest',
      projectId: options.projectId,
      databaseId: options.databaseId,
      exportedAt: new Date().toISOString(),
      formatVersion: 1,
      mode: 'read-only',
    });

    const collections = await db.listCollections();
    for (const collection of collections) {
      await exportCollection(collection, stream, state);
    }

    await writeLine(stream, { type: 'complete', documentCount: state.documentCount });
    stream.end();
    await once(stream, 'finish');
    console.log(`Selesai: ${state.documentCount} dokumen disalin ke ${options.outputPath}`);
  } catch (error) {
    stream.destroy();
    throw error;
  } finally {
    await deleteApp(app);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
