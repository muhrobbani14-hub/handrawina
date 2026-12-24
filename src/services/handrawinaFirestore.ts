import type { User } from 'firebase/auth';
import {
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  documentId,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type DocumentReference,
  type QueryDocumentSnapshot,
  type Unsubscribe,
  type WriteBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import type {
  AppSettings,
  CallRecord,
  ChatMessage,
  ConversationKind,
  PairedDevice,
  StatusAudience,
  StatusTheme,
  StatusUpdate,
  EncryptedMediaAttachment,
  WrappedContentKey,
} from '../types/handrawina';
import {
  CHAT_ATTACHMENT_CHUNK_SIZE_BYTES,
  LEGACY_CHAT_ATTACHMENT_CHUNK_SIZE_BYTES,
  MAX_CHAT_ATTACHMENT_CHUNK_COUNT,
  MAX_CHAT_ATTACHMENT_SIZE_BYTES,
  PREVIOUS_CHAT_ATTACHMENT_CHUNK_SIZE_BYTES,
  MAX_CHAT_ATTACHMENT_SIZE_MIB,
} from '../types/handrawina';
import {
  decryptE2eePayloadForRecipient,
  decryptCloudBackup,
  decryptE2eePayload,
  deriveConversationKey,
  deriveSessionAesKey,
  base64ToBytes,
  bytesToBase64,
  decryptMediaAttachment,
  decryptMediaAttachmentChunk,
  createMediaAttachmentChunkCryptoContext,
  encryptMediaAttachmentChunk,
  importMediaAttachmentChunkKey,
  encryptMediaAttachment,
  encryptE2eePayloadForRecipients,
  encryptCloudBackup,
  generateEcdhKeyBundle,
  generate64DigitRecoveryKey,
  bytesToHex,
  type E2eeRecipient,
  type RecipientEncryptedPayload,
  type IdentityKeyBundle,
} from '../crypto/e2eeEngine';
import { DEFAULT_APP_SETTINGS } from '../utils/settingsAndDialer';
import {
  BLUEPRINT_LIMITS,
  buildDirectConversationId,
  buildVisibleUidsForStatus,
  clampStr,
  deriveInitials,
  generateQrTokenCode,
  isValidStatusAudienceValue,
  isValidStatusThemeValue,
  mapMessageRecordToUi,
  resolvePeerPerspective,
  sanitizeFirestoreId,
  sortMessagesChronologically,
  type FirestoreConversationRecord,
  type FirestoreMessageRecord,
} from '../utils/multiUserChat';
import {
  extractPhoneFromAuthEmail,
  normalizePhoneForAuth,
  type PhoneDirectoryRecord,
  type SavedContactRecord,
  type UserDirectoryProfile,
} from '../utils/phoneAuthAndContacts';
import type { JoinBarcodeMode, MintedJoinToken } from '../components/app/JoinBarcodeModal';

const ECDH_STORAGE_PREFIX = 'handrawina_ecdh_v1_';
const DEFAULT_PRIVATE_PROFILE_PREFERENCES = {
  disappearingMessages: 'off',
  screenLockEnabled: false,
  alwaysRelayCallsTurn: false,
  lowDataCalls: false,
  defaultVideoQuality: '720p',
  soundNotifications: true,
  messagePreview: false,
  directoryVisible: true,
  autoDownloadMedia: false,
} as const;

export type UserDirectoryCursor = QueryDocumentSnapshot<DocumentData>;

export interface UserDirectoryPage {
  profiles: UserDirectoryProfile[];
  nextCursor: UserDirectoryCursor | null;
}

const USER_DIRECTORY_PAGE_SIZE = 25;
const ATTACHMENT_CHUNK_SIZE_BYTES = CHAT_ATTACHMENT_CHUNK_SIZE_BYTES;
const MAX_ATTACHMENT_CHUNK_COUNT = MAX_CHAT_ATTACHMENT_CHUNK_COUNT;
const MAX_LEGACY_ATTACHMENT_CHUNK_COUNT = 256;
const MAX_STORED_ATTACHMENT_CHUNK_COUNT = 512;
const MAX_ATTACHMENT_CHUNK_BASE64_LENGTH = 1_010_000;
const ATTACHMENT_CHUNK_BATCH_SIZE = 8;
const RETRYABLE_FIRESTORE_WRITE_CODES = new Set([
  'aborted',
  'deadline-exceeded',
  'internal',
  'unavailable',
  'unknown',
]);

async function commitFirestoreBatchWithRetry(createBatch: () => WriteBatch): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await createBatch().commit();
      return;
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code).replace(/^firestore\//, '')
          : '';
      if (!RETRYABLE_FIRESTORE_WRITE_CODES.has(code) || attempt >= 2) throw error;
      // Rebuild the same document operations after transient errors; callers must
      // keep message IDs and encrypted payloads stable across these attempts.
      await new Promise((resolve) => setTimeout(resolve, 250 * (2 ** attempt)));
    }
  }
}

async function commitAttachmentChunkBatch(
  writes: Array<{ ref: DocumentReference<DocumentData>; data: DocumentData }>
): Promise<void> {
  await commitFirestoreBatchWithRetry(() => {
    const batch = writeBatch(db);
    for (const write of writes) batch.set(write.ref, write.data);
    return batch;
  });
}

function toBlobArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

async function clearAttachmentChunkDocuments(
  messageRef: DocumentReference<DocumentData>
): Promise<void> {
  const chunksRef = collection(messageRef, 'attachmentChunks');
  let removedCount = 0;
  while (true) {
    const page = await getDocsFromServer(
      query(chunksRef, orderBy(documentId()), limit(ATTACHMENT_CHUNK_BATCH_SIZE))
    );
    if (page.empty) return;
    removedCount += page.size;
    if (removedCount > MAX_STORED_ATTACHMENT_CHUNK_COUNT) {
      throw new Error('Jumlah bagian lampiran tidak valid; lampiran lama tidak diubah.');
    }
    await commitFirestoreBatchWithRetry(() => {
      const batch = writeBatch(db);
      page.docs.forEach((chunk) => batch.delete(chunk.ref));
      return batch;
    });
  }
}

function isEncryptedMediaAttachment(value: unknown): value is EncryptedMediaAttachment {
  if (!value || typeof value !== 'object') return false;
  const attachment = value as Record<string, unknown>;
  const chunkSizeBytes = attachment.chunkSizeBytes === undefined
    ? LEGACY_CHAT_ATTACHMENT_CHUNK_SIZE_BYTES
    : attachment.chunkSizeBytes;
  const isChunkedEncryption = attachment.chunkedEncryptionVersion === 1;
  if (attachment.chunkedEncryptionVersion !== undefined && !isChunkedEncryption) return false;
  const expectedChunkCount =
    typeof attachment.sizeBytes === 'number' && Number.isInteger(attachment.sizeBytes) &&
    typeof chunkSizeBytes === 'number' && Number.isInteger(chunkSizeBytes)
      ? Math.ceil((attachment.sizeBytes + (isChunkedEncryption ? 0 : 16)) / chunkSizeBytes)
      : 0;
  return (
    typeof attachment.fileName === 'string' &&
    attachment.fileName.length > 0 &&
    attachment.fileName.length <= 160 &&
    !/[\\/\u0000-\u001f\u007f]/.test(attachment.fileName) &&
    typeof attachment.contentType === 'string' &&
    attachment.contentType.length > 0 &&
    attachment.contentType.length <= 120 &&
    typeof attachment.sizeBytes === 'number' &&
    Number.isInteger(attachment.sizeBytes) &&
    attachment.sizeBytes >= 0 &&
    attachment.sizeBytes <= MAX_CHAT_ATTACHMENT_SIZE_BYTES &&
    typeof attachment.fileKeyBase64 === 'string' &&
    attachment.fileKeyBase64.length === 44 &&
    typeof attachment.ivBase64 === 'string' &&
    attachment.ivBase64.length === 16 &&
    typeof chunkSizeBytes === 'number' &&
    [
      LEGACY_CHAT_ATTACHMENT_CHUNK_SIZE_BYTES,
      PREVIOUS_CHAT_ATTACHMENT_CHUNK_SIZE_BYTES,
      CHAT_ATTACHMENT_CHUNK_SIZE_BYTES,
    ].includes(chunkSizeBytes) &&
    (!isChunkedEncryption ||
      chunkSizeBytes === PREVIOUS_CHAT_ATTACHMENT_CHUNK_SIZE_BYTES ||
      chunkSizeBytes === CHAT_ATTACHMENT_CHUNK_SIZE_BYTES) &&
    typeof attachment.chunkCount === 'number' &&
    Number.isInteger(attachment.chunkCount) &&
    attachment.chunkCount >= 1 &&
    attachment.chunkCount <= (chunkSizeBytes === LEGACY_CHAT_ATTACHMENT_CHUNK_SIZE_BYTES
      ? MAX_LEGACY_ATTACHMENT_CHUNK_COUNT
      : MAX_ATTACHMENT_CHUNK_COUNT) &&
    attachment.chunkCount === expectedChunkCount
  );
}

async function verifyEcdhKeyPair(privateKey: CryptoKey, publicKey: CryptoKey): Promise<void> {
  const challenge = await generateEcdhKeyBundle();
  const sharedByPrivate = await globalThis.crypto.subtle.deriveBits(
    { name: 'ECDH', public: challenge.keyPair.publicKey },
    privateKey,
    256
  );
  const sharedByPublic = await globalThis.crypto.subtle.deriveBits(
    { name: 'ECDH', public: publicKey },
    challenge.keyPair.privateKey,
    256
  );
  if (
    bytesToHex(new Uint8Array(sharedByPrivate)) !==
    bytesToHex(new Uint8Array(sharedByPublic))
  ) {
    throw new Error('Pasangan kunci ECDH tidak cocok.');
  }
}

export interface PersistentIdentityKey {
  keyPair: CryptoKeyPair;
  publicKeyJwk: JsonWebKey;
  fingerprintHex: string;
}

/**
 * Loads or generates a persistent ECDH P-256 identity keypair per Firebase UID in localStorage.
 * Allows real cross-user ECDH shared secret derivation across page reloads.
 */
export async function loadOrCreateUserIdentityKey(uid: string): Promise<PersistentIdentityKey> {
  const storageKey = `${ECDH_STORAGE_PREFIX}${uid}`;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(storageKey);
  } catch {
    throw new Error('Penyimpanan kunci perangkat tidak dapat diakses.');
  }

  if (raw !== null) {
    let parsed: {
      privateJwk?: JsonWebKey;
      publicJwk?: JsonWebKey;
      fingerprintHex?: string;
    };
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch {
      throw new Error('Kunci perangkat lokal rusak. Jangan hapus data browser; pulihkan dari perangkat tertaut.');
    }
    if (!parsed.privateJwk || !parsed.publicJwk || !parsed.fingerprintHex) {
      throw new Error('Kunci perangkat lokal tidak lengkap. Pulihkan dari perangkat tertaut.');
    }
    try {
      const subtle = globalThis.crypto.subtle;
      const privateKey = await subtle.importKey(
        'jwk',
        parsed.privateJwk,
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveKey', 'deriveBits']
      );
      const publicKey = await subtle.importKey(
        'jwk',
        parsed.publicJwk,
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        []
      );
      const publicRaw = await subtle.exportKey('raw', publicKey);
      const fingerprintHex = bytesToHex(
        new Uint8Array(await subtle.digest('SHA-256', publicRaw))
      ).slice(0, 32);
      if (fingerprintHex !== parsed.fingerprintHex) {
        throw new Error('Sidik jari kunci tidak cocok.');
      }
      await verifyEcdhKeyPair(privateKey, publicKey);
      return {
        keyPair: { privateKey, publicKey },
        publicKeyJwk: parsed.publicJwk,
        fingerprintHex,
      };
    } catch {
      throw new Error('Kunci perangkat lokal tidak dapat dibuka. Pulihkan dari perangkat tertaut.');
    }
  }

  const generated: IdentityKeyBundle = await generateEcdhKeyBundle();
  try {
    const privateJwk = await globalThis.crypto.subtle.exportKey('jwk', generated.keyPair.privateKey);
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({
        privateJwk,
        publicJwk: generated.publicKeyJwk,
        fingerprintHex: generated.fingerprintHex,
      })
    );
  } catch {
    throw new Error('Kunci perangkat baru gagal disimpan. Izinkan penyimpanan lokal lalu coba lagi.');
  }
  return generated;
}

export async function importPeerPublicKey(jwk: JsonWebKey): Promise<CryptoKey | null> {
  try {
    return await globalThis.crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      []
    );
  } catch {
    return null;
  }
}

async function loadE2eeRecipients(params: {
  recipientUids: string[];
  ownerUid: string;
  identityKey: PersistentIdentityKey;
  conversation?: FirestoreConversationRecord;
}): Promise<E2eeRecipient[]> {
  const peer = params.conversation?.kind === 'direct'
    ? resolvePeerPerspective(params.conversation, params.ownerUid)
    : null;
  const maxRecipients = params.conversation
    ? BLUEPRINT_LIMITS.maxParticipants
    : BLUEPRINT_LIMITS.maxStatusAudience;
  const uniqueUids = Array.from(new Set(params.recipientUids)).slice(0, maxRecipients);
  const recipients = await Promise.all(uniqueUids.map(async (uid) => {
    if (uid === params.ownerUid) {
      return { uid, publicKeyJwk: params.identityKey.publicKeyJwk };
    }

    if (peer?.peerUid === uid && peer.peerPublicKeyJwk?.x && peer.peerPublicKeyJwk.y) {
      return { uid, publicKeyJwk: peer.peerPublicKeyJwk };
    }

    const profileSnapshot = await getDoc(doc(db, 'publicProfiles', uid));
    const profile = profileSnapshot.data();
    const x = String(profile?.publicKeyJwkX ?? '');
    const y = String(profile?.publicKeyJwkY ?? '');
    if (!profileSnapshot.exists() || !x || !y) {
      throw new Error(`Tidak dapat mengirim E2EE: kunci publik anggota ${uid} belum tersedia.`);
    }
    return {
      uid,
      publicKeyJwk: { kty: 'EC', crv: 'P-256', x, y, ext: true },
    };
  }));
  if (recipients.length !== uniqueUids.length) {
    throw new Error('Daftar penerima E2EE tidak lengkap.');
  }
  return recipients;
}

export interface HydratedUserSession {
  displayName: string;
  phoneNumber: string;
  settings: AppSettings;
  directoryVisible: boolean;
  identityKeyLinked: boolean;
}

/**
 * Ensures private/public profiles, the discoverable directory entry, and primary device stay in sync.
 */
export async function bootstrapAuthenticatedUser(
  user: User,
  identityKey: PersistentIdentityKey
): Promise<HydratedUserSession> {
  const uid = sanitizeFirestoreId(user.uid, 'user');
  const phoneIdentity = extractPhoneFromAuthEmail(user.email);
  const defaultDisplayName = clampStr(
    user.displayName || (phoneIdentity ? phoneIdentity.formatted : user.email?.split('@')[0]),
    BLUEPRINT_LIMITS.displayNameMax,
    'Pengguna Handrawina'
  );
  const email = clampStr(user.email, BLUEPRINT_LIMITS.emailMax, '');
  const pubX = clampStr(identityKey.publicKeyJwk.x, 128, '');
  const pubY = clampStr(identityKey.publicKeyJwk.y, 128, '');

  const userRef = doc(db, 'users', uid);
  const userPath = `users/${uid}`;
  let displayName = defaultDisplayName;
  let phoneNumber = phoneIdentity ? phoneIdentity.formatted : '+62 812-0000-0000';
  let settings: AppSettings = { ...DEFAULT_APP_SETTINGS };
  let directoryVisible = true;

  try {
    const existingSnap = await getDoc(userRef);
    if (existingSnap.exists()) {
      const data = existingSnap.data();
      directoryVisible = typeof data.directoryVisible === 'boolean' ? data.directoryVisible : true;
      displayName = clampStr(String(data.displayName ?? defaultDisplayName), 80, defaultDisplayName);
      phoneNumber = phoneIdentity
        ? phoneIdentity.formatted
        : clampStr(String(data.phoneNumber ?? '+62 812-0000-0000'), 32, '+62 812-0000-0000');
      settings = {
        aboutText: clampStr(String(data.aboutText ?? DEFAULT_APP_SETTINGS.aboutText), 200, DEFAULT_APP_SETTINGS.aboutText),
        readReceiptsEnabled: Boolean(data.readReceiptsEnabled ?? DEFAULT_APP_SETTINGS.readReceiptsEnabled),
        typingIndicatorsEnabled: Boolean(data.typingIndicatorsEnabled ?? DEFAULT_APP_SETTINGS.typingIndicatorsEnabled),
        disappearingMessages: ['off', '24h', '7d', '90d'].includes(String(data.disappearingMessages))
          ? (data.disappearingMessages as AppSettings['disappearingMessages'])
          : DEFAULT_APP_SETTINGS.disappearingMessages,
        defaultVideoQuality: ['720p', '480p', '360p'].includes(String(data.defaultVideoQuality))
          ? (data.defaultVideoQuality as AppSettings['defaultVideoQuality'])
          : DEFAULT_APP_SETTINGS.defaultVideoQuality,
        lowDataCalls: Boolean(data.lowDataCalls ?? DEFAULT_APP_SETTINGS.lowDataCalls),
        autoDownloadMedia: Boolean(data.autoDownloadMedia ?? DEFAULT_APP_SETTINGS.autoDownloadMedia),
        backdropPreset: (data.backdropPreset as AppSettings['backdropPreset']) ?? DEFAULT_APP_SETTINGS.backdropPreset,
        backdropIntensity: (data.backdropIntensity as AppSettings['backdropIntensity']) ?? DEFAULT_APP_SETTINGS.backdropIntensity,
        backdropMotion: Boolean(data.backdropMotion ?? DEFAULT_APP_SETTINGS.backdropMotion),
        navbarTheme: isValidStatusThemeValue(String(data.navbarTheme ?? ''))
          ? (data.navbarTheme as StatusTheme)
          : DEFAULT_APP_SETTINGS.navbarTheme,
      };
      if (typeof data.directoryVisible !== 'boolean') {
        await updateDoc(userRef, {
          directoryVisible,
          updatedAt: serverTimestamp(),
        });
      }
    } else {
      await setDoc(userRef, {
        uid,
        displayName,
        email,
        phoneNumber,
        aboutText: settings.aboutText,
        navbarTheme: settings.navbarTheme,
        backdropPreset: settings.backdropPreset,
        backdropIntensity: settings.backdropIntensity,
        backdropMotion: settings.backdropMotion,
        readReceiptsEnabled: settings.readReceiptsEnabled,
        typingIndicatorsEnabled: settings.typingIndicatorsEnabled,
        ...DEFAULT_PRIVATE_PROFILE_PREFERENCES,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }

  // Sync non-PII public profile (for QR invites & peer ECDH key lookup)
  const pubRef = doc(db, 'publicProfiles', uid);
  const pubPath = `publicProfiles/${uid}`;
  const initials = deriveInitials(displayName);
  let identityKeyLinked = true;
  let publishedFingerprint = identityKey.fingerprintHex;
  let publishedPublicKeyX = pubX;
  let publishedPublicKeyY = pubY;
  try {
    const publication = await runTransaction(db, async (transaction) => {
      const pubSnap = await transaction.get(pubRef);
      const current = pubSnap.data();
      const currentFingerprint = String(current?.fingerprintHex ?? '');
      const currentX = String(current?.publicKeyJwkX ?? '');
      const currentY = String(current?.publicKeyJwkY ?? '');
      const hasExistingKey = Boolean(currentFingerprint || currentX || currentY);
      const sameKey =
        (!currentFingerprint || currentFingerprint === identityKey.fingerprintHex) &&
        (!currentX || currentX === pubX) &&
        (!currentY || currentY === pubY);

      if (pubSnap.exists() && hasExistingKey && !sameKey) {
        transaction.set(
          pubRef,
          { displayName, initials, online: true, updatedAt: serverTimestamp() },
          { merge: true }
        );
        return {
          identityKeyLinked: false,
          fingerprint: currentFingerprint,
          publicKeyX: currentX,
          publicKeyY: currentY,
        };
      }

      transaction.set(
        pubRef,
        {
          uid,
          displayName,
          initials,
          fingerprintHex: identityKey.fingerprintHex,
          publicKeyJwkX: pubX,
          publicKeyJwkY: pubY,
          online: true,
          ...(!pubSnap.exists() ? { createdAt: serverTimestamp() } : {}),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      return {
        identityKeyLinked: true,
        fingerprint: identityKey.fingerprintHex,
        publicKeyX: pubX,
        publicKeyY: pubY,
      };
    });
    identityKeyLinked = publication.identityKeyLinked;
    publishedFingerprint = publication.fingerprint;
    publishedPublicKeyX = publication.publicKeyX;
    publishedPublicKeyY = publication.publicKeyY;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, pubPath);
  }

  const directoryRef = doc(db, 'userDirectory', uid);
  const directoryPath = `userDirectory/${uid}`;
  try {
    const directorySnap = await getDoc(directoryRef);
    if (directoryVisible) {
      const directoryProfile = {
        uid,
        displayName,
        displayNameLower: displayName.toLowerCase(),
        initials,
        updatedAt: serverTimestamp(),
      };
      if (directorySnap.exists()) {
        await updateDoc(directoryRef, directoryProfile);
      } else {
        await setDoc(directoryRef, {
          ...directoryProfile,
          createdAt: serverTimestamp(),
        });
      }
    } else if (directorySnap.exists()) {
      await deleteDoc(directoryRef);
    }
  } catch (error) {
    handleFirestoreError(
      error,
      directoryVisible ? OperationType.WRITE : OperationType.DELETE,
      directoryPath
    );
  }

  // Sync exact phone lookup entry in /phoneDirectory/{phoneKey} so friends can add by phone number
  if (phoneIdentity) {
    const dirRef = doc(db, 'phoneDirectory', phoneIdentity.phoneKey);
    const dirPath = `phoneDirectory/${phoneIdentity.phoneKey}`;
    try {
      const dirSnap = await getDoc(dirRef);
      if (dirSnap.exists() && String(dirSnap.data().uid ?? '') === uid) {
        await updateDoc(dirRef, {
          phoneNumber: phoneIdentity.formatted,
          displayName,
          initials,
          aboutText: clampStr(settings.aboutText, BLUEPRINT_LIMITS.aboutMax, ''),
          ...(identityKeyLinked
            ? {
                fingerprintHex: publishedFingerprint,
                publicKeyJwkX: publishedPublicKeyX,
                publicKeyJwkY: publishedPublicKeyY,
              }
            : {}),
          online: true,
          updatedAt: serverTimestamp(),
        });
      } else if (
        !dirSnap.exists() &&
        publishedFingerprint.length >= 16 &&
        publishedPublicKeyX &&
        publishedPublicKeyY
      ) {
        await setDoc(dirRef, {
          phoneKey: phoneIdentity.phoneKey,
          phoneNumber: phoneIdentity.formatted,
          uid,
          displayName,
          initials,
          aboutText: clampStr(settings.aboutText, BLUEPRINT_LIMITS.aboutMax, ''),
          fingerprintHex: publishedFingerprint,
          publicKeyJwkX: publishedPublicKeyX,
          publicKeyJwkY: publishedPublicKeyY,
          online: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, dirPath);
    }
  }

  // Ensure primary web device is registered under /users/{uid}/devices/dev_primary_web
  const primaryDeviceId = 'dev_primary_web';
  const devRef = doc(db, 'users', uid, 'devices', primaryDeviceId);
  try {
    const devSnap = await getDoc(devRef);
    if (!devSnap.exists()) {
      await setDoc(devRef, {
        deviceId: primaryDeviceId,
        ownerUid: uid,
        deviceIndex: 0,
        name: 'Perangkat Utama Handrawina',
        platform: 'Web',
        isPrimary: true,
        online: true,
        advSignatureShort: `adv-${identityKey.fingerprintHex.slice(0, 12)}`,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${uid}/devices/${primaryDeviceId}`);
  }

  return { displayName, phoneNumber, settings, directoryVisible, identityKeyLinked };
}

export async function updateUserPrivateSettings(
  uid: string,
  params: {
    displayName?: string;
    phoneNumber?: string;
    settings?: Partial<AppSettings>;
  }
): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const userRef = doc(db, 'users', safeUid);
  const patch: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };

  if (params.displayName !== undefined) {
    patch.displayName = clampStr(params.displayName, BLUEPRINT_LIMITS.displayNameMax, 'Pengguna Handrawina');
  }
  if (params.phoneNumber !== undefined) {
    patch.phoneNumber = clampStr(params.phoneNumber, BLUEPRINT_LIMITS.phoneMax, '');
  }
  if (params.settings) {
    const s = params.settings;
    if (s.aboutText !== undefined) patch.aboutText = clampStr(s.aboutText, BLUEPRINT_LIMITS.aboutMax, '');
    if (s.navbarTheme !== undefined && isValidStatusThemeValue(s.navbarTheme)) patch.navbarTheme = s.navbarTheme;
    if (s.backdropPreset !== undefined) patch.backdropPreset = s.backdropPreset;
    if (s.backdropIntensity !== undefined) patch.backdropIntensity = s.backdropIntensity;
    if (s.backdropMotion !== undefined) patch.backdropMotion = Boolean(s.backdropMotion);
    if (s.readReceiptsEnabled !== undefined) patch.readReceiptsEnabled = Boolean(s.readReceiptsEnabled);
    if (s.typingIndicatorsEnabled !== undefined) patch.typingIndicatorsEnabled = Boolean(s.typingIndicatorsEnabled);
    if (s.disappearingMessages === 'off' || s.disappearingMessages === '24h' || s.disappearingMessages === '7d' || s.disappearingMessages === '90d') {
      patch.disappearingMessages = s.disappearingMessages;
    }
    if (s.defaultVideoQuality === '720p' || s.defaultVideoQuality === '480p' || s.defaultVideoQuality === '360p') {
      patch.defaultVideoQuality = s.defaultVideoQuality;
    }
    if (s.lowDataCalls !== undefined) patch.lowDataCalls = Boolean(s.lowDataCalls);
    if (s.autoDownloadMedia !== undefined) patch.autoDownloadMedia = Boolean(s.autoDownloadMedia);
  }

  try {
    await updateDoc(userRef, patch);
    if (params.displayName !== undefined) {
      const cleanName = clampStr(params.displayName, BLUEPRINT_LIMITS.displayNameMax, 'Pengguna Handrawina');
      await updateDoc(doc(db, 'publicProfiles', safeUid), {
        displayName: cleanName,
        initials: deriveInitials(cleanName),
        updatedAt: serverTimestamp(),
      });
      const directoryRef = doc(db, 'userDirectory', safeUid);
      const directorySnap = await getDoc(directoryRef);
      if (directorySnap.exists()) {
        await updateDoc(directoryRef, {
          displayName: cleanName,
          displayNameLower: cleanName.toLowerCase(),
          initials: deriveInitials(cleanName),
          updatedAt: serverTimestamp(),
        });
      }
    }
    if (params.phoneNumber && (params.displayName !== undefined || params.settings?.aboutText !== undefined)) {
      const parsedPhone = normalizePhoneForAuth(params.phoneNumber);
      if (parsedPhone.ok) {
        const dirPatch: Record<string, unknown> = { updatedAt: serverTimestamp() };
        if (params.displayName !== undefined) {
          const cleanName = clampStr(params.displayName, BLUEPRINT_LIMITS.displayNameMax, 'Pengguna Handrawina');
          dirPatch.displayName = cleanName;
          dirPatch.initials = deriveInitials(cleanName);
        }
        if (params.settings?.aboutText !== undefined) {
          dirPatch.aboutText = clampStr(params.settings.aboutText, BLUEPRINT_LIMITS.aboutMax, '');
        }
        await updateDoc(doc(db, 'phoneDirectory', parsedPhone.identity.phoneKey), dirPatch).catch(() => {});
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${safeUid}`);
  }
}

export async function updateUserDirectoryVisibility(uid: string, visible: boolean): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const userRef = doc(db, 'users', safeUid);
  const directoryRef = doc(db, 'userDirectory', safeUid);

  try {
    await runTransaction(db, async (transaction) => {
      const userSnap = await transaction.get(userRef);
      if (!userSnap.exists()) {
        throw new Error('Profil akun tidak ditemukan.');
      }
      const directorySnap = await transaction.get(directoryRef);
      const userData = userSnap.data();
      const displayName = clampStr(
        String(userData.displayName ?? 'Pengguna Handrawina'),
        BLUEPRINT_LIMITS.displayNameMax,
        'Pengguna Handrawina'
      );
      const initials = deriveInitials(displayName);

      transaction.update(userRef, {
        directoryVisible: visible,
        updatedAt: serverTimestamp(),
      });

      if (!visible) {
        if (directorySnap.exists()) transaction.delete(directoryRef);
        return;
      }

      const profile = {
        uid: safeUid,
        displayName,
        displayNameLower: displayName.toLowerCase(),
        initials,
        updatedAt: serverTimestamp(),
      };
      if (directorySnap.exists()) {
        transaction.update(directoryRef, profile);
      } else {
        transaction.set(directoryRef, {
          ...profile,
          createdAt: serverTimestamp(),
        });
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${safeUid}`);
  }
}

export async function searchUserDirectoryPage(
  searchText: string,
  cursor: UserDirectoryCursor | null = null
): Promise<UserDirectoryPage> {
  const normalizedSearch = searchText.trim().toLowerCase().slice(0, 80);
  const constraints = [
    ...(normalizedSearch
      ? [
          where('displayNameLower', '>=', normalizedSearch),
          where('displayNameLower', '<=', `${normalizedSearch}\uf8ff`),
        ]
      : []),
    orderBy('displayNameLower'),
    ...(cursor ? [startAfter(cursor)] : []),
    limit(USER_DIRECTORY_PAGE_SIZE + 1),
  ];

  try {
    const snapshot = await getDocs(
      query(collection(db, 'userDirectory'), ...constraints)
    );
    const hasMore = snapshot.docs.length > USER_DIRECTORY_PAGE_SIZE;
    const pageDocs = snapshot.docs.slice(0, USER_DIRECTORY_PAGE_SIZE);
    const profiles = pageDocs.map((profileDoc): UserDirectoryProfile => {
      const data = profileDoc.data();
      const displayName = clampStr(
        String(data.displayName ?? 'Pengguna Handrawina'),
        BLUEPRINT_LIMITS.displayNameMax,
        'Pengguna Handrawina'
      );
      return {
        uid: String(data.uid ?? profileDoc.id),
        displayName,
        initials: clampStr(String(data.initials ?? deriveInitials(displayName)), 4, 'PH'),
      };
    });
    return {
      profiles,
      nextCursor: hasMore ? pageDocs[pageDocs.length - 1] ?? null : null,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'userDirectory');
  }
}

export interface IdentityKeyBundleBackup {
  privateJwk?: JsonWebKey;
  publicJwk?: JsonWebKey;
  fingerprintHex?: string;
}

async function restoreIdentityKeyFromBundle(
  uid: string,
  bundle: IdentityKeyBundleBackup
): Promise<PersistentIdentityKey> {
  if (
    !bundle.privateJwk ||
    !bundle.publicJwk?.x ||
    !bundle.publicJwk.y ||
    !bundle.fingerprintHex
  ) {
    throw new Error('Data kunci perangkat pada QR tidak valid.');
  }

  const subtle = globalThis.crypto.subtle;
  const privateKey = await subtle.importKey(
    'jwk',
    bundle.privateJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
  const publicKey = await subtle.importKey(
    'jwk',
    bundle.publicJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    []
  );
  const publicRaw = await subtle.exportKey('raw', publicKey);
  const fingerprintHex = bytesToHex(
    new Uint8Array(await subtle.digest('SHA-256', publicRaw))
  ).slice(0, 32);
  if (fingerprintHex !== bundle.fingerprintHex) {
    throw new Error('Sidik jari kunci perangkat tidak cocok.');
  }

  await verifyEcdhKeyPair(privateKey, publicKey);

  const identityKey: PersistentIdentityKey = {
    keyPair: { privateKey, publicKey },
    publicKeyJwk: bundle.publicJwk,
    fingerprintHex,
  };
  const privateJwk = await subtle.exportKey('jwk', privateKey);
  window.localStorage.setItem(
    `${ECDH_STORAGE_PREFIX}${sanitizeFirestoreId(uid, 'user')}`,
    JSON.stringify({
      privateJwk,
      publicJwk: bundle.publicJwk,
      fingerprintHex,
    })
  );
  return identityKey;
}

export async function restoreIdentityKeyForDevicePairing(
  uid: string,
  bundle: IdentityKeyBundleBackup
): Promise<PersistentIdentityKey> {
  return restoreIdentityKeyFromBundle(uid, bundle);
}

async function restoreIdentityKeyFromTransfer(
  uid: string,
  transfer: { saltBase64: string; ivBase64: string; ciphertextBase64: string },
  secret: string
): Promise<PersistentIdentityKey> {
  const serialized = await decryptCloudBackup(transfer, secret);
  return restoreIdentityKeyFromBundle(uid, JSON.parse(serialized) as IdentityKeyBundleBackup);
}

export async function createIdentityKeyBackupFile(
  uid: string,
  identityKey: PersistentIdentityKey
): Promise<{ fileText: string; recoveryKey: string }> {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const privateJwk = await globalThis.crypto.subtle.exportKey(
    'jwk',
    identityKey.keyPair.privateKey
  );
  const recoveryKey = generate64DigitRecoveryKey();
  const encrypted = await encryptCloudBackup(
    JSON.stringify({
      ownerUid: safeUid,
      privateJwk,
      publicJwk: identityKey.publicKeyJwk,
      fingerprintHex: identityKey.fingerprintHex,
    }),
    recoveryKey
  );
  return {
    recoveryKey,
    fileText: JSON.stringify(
      {
        format: 'handrawina-e2ee-identity-backup',
        version: 1,
        createdAt: new Date().toISOString(),
        payload: encrypted,
      },
      null,
      2
    ),
  };
}

export async function restoreIdentityKeyFromBackupFile(
  uid: string,
  fileText: string,
  recoveryKey: string
): Promise<PersistentIdentityKey> {
  if (fileText.length > 50_000) {
    throw new Error('File cadangan terlalu besar atau bukan file Handrawina yang valid.');
  }
  if (!/^[0-9a-f]{64}$/i.test(recoveryKey.trim())) {
    throw new Error('Kode pemulihan harus terdiri dari 64 karakter heksadesimal.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fileText);
  } catch {
    throw new Error('Isi file cadangan bukan JSON yang valid.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Format file cadangan Handrawina tidak valid.');
  }
  const backup = parsed as Record<string, unknown>;
  const payload = backup.payload;
  if (
    backup.format !== 'handrawina-e2ee-identity-backup' ||
    backup.version !== 1 ||
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    throw new Error('File ini bukan cadangan kunci E2EE Handrawina yang didukung.');
  }

  const encrypted = payload as Record<string, unknown>;
  if (
    typeof encrypted.saltBase64 !== 'string' ||
    typeof encrypted.ivBase64 !== 'string' ||
    typeof encrypted.ciphertextBase64 !== 'string'
  ) {
    throw new Error('Data terenkripsi pada file cadangan tidak lengkap.');
  }

  let decoded: unknown;
  try {
    const serialized = await decryptCloudBackup(
      {
        saltBase64: encrypted.saltBase64,
        ivBase64: encrypted.ivBase64,
        ciphertextBase64: encrypted.ciphertextBase64,
      },
      recoveryKey.trim()
    );
    decoded = JSON.parse(serialized);
  } catch {
    throw new Error('Kode pemulihan salah atau file cadangan rusak.');
  }

  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('Isi terenkripsi pada file cadangan tidak valid.');
  }
  const bundle = decoded as IdentityKeyBundleBackup & { ownerUid?: string };
  const safeUid = sanitizeFirestoreId(uid, 'user');
  if (bundle.ownerUid !== safeUid) {
    throw new Error('Cadangan ini dibuat untuk akun Handrawina yang berbeda.');
  }
  return restoreIdentityKeyFromBundle(safeUid, bundle);
}

/**
 * Mints a real Firestore QR token so another user on another device can scan & connect.
 */
export async function mintFirestoreQrToken(params: {
  mode: JoinBarcodeMode;
  creatorUid: string;
  creatorName: string;
  identityKey: PersistentIdentityKey;
  existingCallRoomCode?: string | null;
}): Promise<MintedJoinToken> {
  const code =
    params.mode === 'call' && params.existingCallRoomCode
      ? sanitizeFirestoreId(params.existingCallRoomCode.toUpperCase(), generateQrTokenCode('call'))
      : generateQrTokenCode(params.mode);

  const safeUid = sanitizeFirestoreId(params.creatorUid, 'user');
  const cleanName = clampStr(params.creatorName, BLUEPRINT_LIMITS.displayNameMax, 'Pengguna Handrawina');
  const expiresInSec = params.mode === 'call' ? 600 : 300;
  const expiresAtMs = Date.now() + expiresInSec * 1000;

  let pairingSecret: string | undefined;
  let keyTransferFields: Record<string, string> = {};
  if (params.mode === 'pair') {
    pairingSecret = generate64DigitRecoveryKey();
    const privateJwk = await globalThis.crypto.subtle.exportKey(
      'jwk',
      params.identityKey.keyPair.privateKey
    );
    const transfer = await encryptCloudBackup(
      JSON.stringify({
        privateJwk,
        publicJwk: params.identityKey.publicKeyJwk,
        fingerprintHex: params.identityKey.fingerprintHex,
      }),
      pairingSecret
    );
    keyTransferFields = {
      keyTransferSaltBase64: transfer.saltBase64,
      keyTransferIvBase64: transfer.ivBase64,
      keyTransferCiphertextBase64: transfer.ciphertextBase64,
    };
  }

  const tokenRef = doc(db, 'qrTokens', code);
  try {
    await setDoc(tokenRef, {
      code,
      mode: params.mode,
      creatorUid: safeUid,
      creatorName: cleanName,
      creatorInitials: deriveInitials(cleanName),
      creatorFingerprint: params.identityKey.fingerprintHex,
      creatorPublicKeyX: clampStr(params.identityKey.publicKeyJwk.x, 128, ''),
      creatorPublicKeyY: clampStr(params.identityKey.publicKeyJwk.y, 128, ''),
      roomCode: params.mode === 'call' ? code : '',
      status: 'active',
      redeemedByUid: '',
      redeemedByName: '',
      conversationId: '',
      expiresAtMs,
      ...keyTransferFields,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `qrTokens/${code}`);
  }

  return {
    code,
    mode: params.mode,
    label:
      params.mode === 'invite'
        ? 'QR Hubungkan Obrolan Antar Pengguna (Firestore Real-Time)'
        : params.mode === 'pair'
        ? 'QR Transfer Kunci Perangkat E2EE'
        : 'QR Ruang Video Call WebRTC P2P',
    expiresInSec,
    roomId: params.mode === 'call' ? code : undefined,
    pairingSecret,
  };
}

/**
 * Redeems a scanned QR token in Firestore:
 * - 'invite': atomically pairs User A and User B into a shared E2EE conversation in Firestore.
 * - 'pair': restores the owner's identity key from a passphrase-encrypted transfer.
 * - 'call': returns the WebRTC roomCode to join live audio/video signaling.
 */
export async function redeemFirestoreQrToken(params: {
  code: string;
  redeemerUid: string;
  redeemerName: string;
  redeemerIdentityKey: PersistentIdentityKey;
  existingConversationIds: string[];
  deviceLabel?: string;
  deviceTransferSecret?: string;
}): Promise<{
  ok: boolean;
  mode?: JoinBarcodeMode;
  message: string;
  conversationId?: string;
  callRoomCode?: string;
  transferredIdentityKey?: PersistentIdentityKey;
}> {
  const safeCode = sanitizeFirestoreId(params.code.toUpperCase(), '');
  if (!safeCode || safeCode.length < 8) {
    return { ok: false, message: 'Format kode QR Handrawina tidak valid.' };
  }

  const tokenRef = doc(db, 'qrTokens', safeCode);
  let snap;
  try {
    snap = await getDoc(tokenRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `qrTokens/${safeCode}`);
  }

  if (!snap.exists()) {
    return {
      ok: false,
      message: 'Kode QR tidak ditemukan di database Handrawina. Minta rekan Anda membuat QR baru.',
    };
  }

  const token = snap.data();
  const mode = token.mode as JoinBarcodeMode;

  if (mode === 'call') {
    const roomCode = clampStr(String(token.roomCode || safeCode), 32, safeCode);
    return {
      ok: true,
      mode: 'call',
      callRoomCode: roomCode,
      message: `Bergabung ke ruang panggilan WebRTC ${roomCode} milik ${String(token.creatorName ?? 'Host')}.`,
    };
  }

  if (token.status !== 'active') {
    return {
      ok: false,
      message: 'Kode QR ini sudah digunakan atau kedaluwarsa. Minta rekan Anda memperbarui kode QR.',
    };
  }

  if (typeof token.expiresAtMs === 'number' && Date.now() > token.expiresAtMs) {
    return {
      ok: false,
      message: 'Kode QR sudah melewati batas waktu berlaku. Silakan buat kode baru.',
    };
  }

  const redeemerUid = sanitizeFirestoreId(params.redeemerUid, 'user');
  const redeemerName = clampStr(params.redeemerName, BLUEPRINT_LIMITS.displayNameMax, 'Pengguna Handrawina');

  if (mode === 'pair') {
    if (sanitizeFirestoreId(String(token.creatorUid ?? ''), '') !== redeemerUid) {
      return {
        ok: false,
        message: 'Transfer kunci hanya dapat dipakai pada perangkat dengan akun Handrawina yang sama.',
      };
    }
    const deviceTransferSecret = params.deviceTransferSecret?.trim() ?? '';
    const transfer = {
      saltBase64: String(token.keyTransferSaltBase64 ?? ''),
      ivBase64: String(token.keyTransferIvBase64 ?? ''),
      ciphertextBase64: String(token.keyTransferCiphertextBase64 ?? ''),
    };
    if (
      !/^[0-9a-f]{64}$/i.test(deviceTransferSecret) ||
      !transfer.saltBase64 ||
      !transfer.ivBase64 ||
      !transfer.ciphertextBase64
    ) {
      return {
        ok: false,
        message: 'Masukkan kode transfer 64 karakter dari perangkat lama dan gunakan QR terbaru.',
      };
    }
    const transferredIdentityKey = await restoreIdentityKeyFromTransfer(
      redeemerUid,
      transfer,
      deviceTransferSecret
    );
    const devId = `dev_${Date.now().toString(36)}`;
    const devName = clampStr(params.deviceLabel || `Perangkat ${redeemerName}`, 80, 'Perangkat Companion');
    const batch = writeBatch(db);
    batch.set(doc(db, 'users', redeemerUid, 'devices', devId), {
      deviceId: devId,
      ownerUid: redeemerUid,
      deviceIndex: Math.floor(Math.random() * 20) + 1,
      name: devName,
      platform: 'Web',
      isPrimary: false,
      online: true,
      advSignatureShort: `adv-${transferredIdentityKey.fingerprintHex.slice(0, 12)}`,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.update(tokenRef, {
      status: 'redeemed',
      redeemedByUid: redeemerUid,
      redeemedByName: redeemerName,
      conversationId: '',
      updatedAt: serverTimestamp(),
    });
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `qrTokens/${safeCode}`);
    }
    return {
      ok: true,
      mode: 'pair',
      message: `Kunci E2EE dipindahkan secara terenkripsi ke "${devName}".`,
      transferredIdentityKey,
    };
  }

  // Mode: 'invite' -> Real cross-user pairing between creatorUid (User A) and redeemerUid (User B)
  const creatorUid = sanitizeFirestoreId(String(token.creatorUid ?? ''), '');
  if (!creatorUid) {
    return { ok: false, message: 'Data pembuat QR tidak valid.' };
  }
  if (creatorUid === redeemerUid) {
    return {
      ok: false,
      message:
        'Ini adalah kode QR milik akun Anda sendiri. Bagikan atau pindai QR ini dari akun Google / perangkat pengguna lain untuk memulai chat dua arah.',
    };
  }

  const convId = buildDirectConversationId(creatorUid, redeemerUid);
  const convRef = doc(db, 'conversations', convId);
  const alreadyExists = params.existingConversationIds.includes(convId);

  const creatorName = clampStr(String(token.creatorName ?? 'Rekan Handrawina'), 80, 'Rekan Handrawina');
  const creatorInitials = clampStr(String(token.creatorInitials ?? deriveInitials(creatorName)), 4, 'RH');
  const creatorFingerprint = clampStr(String(token.creatorFingerprint ?? '0000000000000000'), 64, '0000000000000000');
  const creatorPubX = clampStr(String(token.creatorPublicKeyX ?? ''), 128, '');
  const creatorPubY = clampStr(String(token.creatorPublicKeyY ?? ''), 128, '');

  const redeemerInitials = deriveInitials(redeemerName);
  const redeemerFingerprint = params.redeemerIdentityKey.fingerprintHex;
  const redeemerPubX = clampStr(params.redeemerIdentityKey.publicKeyJwk.x, 128, '');
  const redeemerPubY = clampStr(params.redeemerIdentityKey.publicKeyJwk.y, 128, '');

  const batch = writeBatch(db);
  if (alreadyExists) {
    // Refresh public key coordinates on existing thread
    batch.update(convRef, {
      userAName: creatorName,
      userAInitials: creatorInitials,
      userAFingerprint: creatorFingerprint,
      userAPublicKeyX: creatorPubX,
      userAPublicKeyY: creatorPubY,
      userBName: redeemerName,
      userBInitials: redeemerInitials,
      userBFingerprint: redeemerFingerprint,
      userBPublicKeyX: redeemerPubX,
      userBPublicKeyY: redeemerPubY,
      updatedAt: serverTimestamp(),
    });
  } else {
    batch.set(convRef, {
      id: convId,
      kind: 'direct',
      name: creatorName,
      handle: 'Obrolan Terhubung via QR E2EE',
      initials: creatorInitials,
      creatorUid: redeemerUid,
      participantIds: [creatorUid, redeemerUid],
      userAUid: creatorUid,
      userAName: creatorName,
      userAInitials: creatorInitials,
      userAFingerprint: creatorFingerprint,
      userAPublicKeyX: creatorPubX,
      userAPublicKeyY: creatorPubY,
      userBUid: redeemerUid,
      userBName: redeemerName,
      userBInitials: redeemerInitials,
      userBFingerprint: redeemerFingerprint,
      userBPublicKeyX: redeemerPubX,
      userBPublicKeyY: redeemerPubY,
      senderKeyEpoch: 1,
      lastMessageText: `Terhubung melalui pemindaian QR dengan ${redeemerName}`,
      lastMessageSenderUid: redeemerUid,
      lastMessageAt: serverTimestamp(),
      lastActiveText: 'Baru saja',
      typingUid: '',
      typingName: '',
      typingExpiresAtMs: 0,
      pinnedMessageIds: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  batch.update(tokenRef, {
    status: 'redeemed',
    redeemedByUid: redeemerUid,
    redeemedByName: redeemerName,
    conversationId: convId,
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `qrTokens/${safeCode}`);
  }

  return {
    ok: true,
    mode: 'invite',
    conversationId: convId,
    message: `Berhasil terhubung dengan ${creatorName}! Obrolan real-time E2EE telah aktif di kedua akun.`,
  };
}

export async function createFirestoreGroupConversation(params: {
  creatorUid: string;
  creatorName: string;
  identityKey: PersistentIdentityKey;
  name: string;
  kind: ConversationKind;
  memberUids?: string[];
}): Promise<string> {
  const safeUid = sanitizeFirestoreId(params.creatorUid, 'user');
  const convId = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const cleanName = clampStr(params.name, BLUEPRINT_LIMITS.displayNameMax, 'Grup Handrawina');
  const cleanCreator = clampStr(params.creatorName, BLUEPRINT_LIMITS.displayNameMax, 'Pengguna Handrawina');

  const uniqueParticipants = Array.from(
    new Set([
      safeUid,
      ...(params.memberUids ?? [])
        .map((id) => sanitizeFirestoreId(id, ''))
        .filter((id) => id.length > 0),
    ])
  );
  if (uniqueParticipants.length > BLUEPRINT_LIMITS.maxParticipants) {
    throw new Error(`Grup maksimal memiliki ${BLUEPRINT_LIMITS.maxParticipants} anggota termasuk kamu.`);
  }

  try {
    await setDoc(doc(db, 'conversations', convId), {
      id: convId,
      kind: params.kind,
      name: cleanName,
      handle:
        params.kind === 'group'
          ? `Grup Terenkripsi · ${uniqueParticipants.length} anggota`
          : 'Ruang Obrolan Handrawina',
      initials: deriveInitials(cleanName),
      creatorUid: safeUid,
      participantIds: uniqueParticipants,
      ...(params.kind === 'group' ? { adminUids: [safeUid] } : {}),
      userAUid: safeUid,
      userAName: cleanCreator,
      userAInitials: deriveInitials(cleanCreator),
      userAFingerprint: params.identityKey.fingerprintHex,
      userAPublicKeyX: clampStr(params.identityKey.publicKeyJwk.x, 128, ''),
      userAPublicKeyY: clampStr(params.identityKey.publicKeyJwk.y, 128, ''),
      userBUid: '',
      userBName: '',
      userBInitials: '',
      userBFingerprint: '',
      userBPublicKeyX: '',
      userBPublicKeyY: '',
      senderKeyEpoch: 1,
      lastMessageText: `Grup dibuat oleh ${cleanCreator}`,
      lastMessageSenderUid: safeUid,
      lastMessageAt: serverTimestamp(),
      lastActiveText: 'Baru saja',
      typingUid: '',
      typingName: '',
      typingExpiresAtMs: 0,
      pinnedMessageIds: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `conversations/${convId}`);
  }
  return convId;
}

export async function updateFirestoreGroupMember(params: {
  actorUid: string;
  memberUid: string;
  conversation: FirestoreConversationRecord;
  identityKey: PersistentIdentityKey;
  action: 'add' | 'remove' | 'leave';
}): Promise<void> {
  const actorUid = sanitizeFirestoreId(params.actorUid, 'user');
  const memberUid = sanitizeFirestoreId(params.memberUid, 'user');
  const conversation = params.conversation;
  if (conversation.kind !== 'group') throw new Error('Obrolan ini bukan grup.');
  const isLeaving = params.action === 'leave';
  const currentAdmins = Array.from(new Set(conversation.adminUids?.length
    ? conversation.adminUids
    : [conversation.creatorUid]));
  if (!isLeaving && !currentAdmins.includes(actorUid)) {
    throw new Error('Hanya admin grup yang dapat mengelola anggota.');
  }
  if (isLeaving && (conversation.creatorUid === actorUid || memberUid !== actorUid)) {
    throw new Error('Pembuat grup harus tetap menjadi anggota.');
  }
  if (!memberUid || (!isLeaving && memberUid === actorUid)) {
    throw new Error('Anggota grup yang dipilih tidak valid.');
  }

  const currentUids = [...conversation.participantIds];
  let nextUids: string[];
  if (params.action === 'add') {
    if (currentUids.includes(memberUid)) throw new Error('Kontak ini sudah menjadi anggota grup.');
    if (currentUids.length >= BLUEPRINT_LIMITS.maxParticipants) {
      throw new Error(`Grup sudah mencapai batas ${BLUEPRINT_LIMITS.maxParticipants} anggota.`);
    }
    nextUids = [...currentUids, memberUid];
    await loadE2eeRecipients({
      recipientUids: nextUids,
      ownerUid: actorUid,
      identityKey: params.identityKey,
      conversation,
    });
  } else {
    if (!currentUids.includes(memberUid)) throw new Error('Kontak ini bukan anggota grup.');
    if (params.action === 'remove' && currentAdmins.includes(memberUid) && actorUid !== conversation.creatorUid) {
      throw new Error('Hanya pembuat grup yang dapat mengeluarkan admin lain.');
    }
    nextUids = currentUids.filter((uid) => uid !== memberUid);
    if (nextUids.length < 1 || !nextUids.includes(conversation.creatorUid)) {
      throw new Error('Pembuat grup harus tetap menjadi anggota.');
    }
  }
  const nextAdminUids = currentAdmins.filter((uid) => nextUids.includes(uid));

  const conversationRef = doc(db, 'conversations', sanitizeFirestoreId(conversation.id, 'conv'));
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(conversationRef);
    if (!snapshot.exists()) throw new Error('Grup sudah tidak tersedia.');
    const latest = snapshot.data();
    const latestUids = Array.isArray(latest.participantIds)
      ? latest.participantIds.filter((uid): uid is string => typeof uid === 'string')
      : [];
    const latestAdmins = Array.isArray(latest.adminUids)
      ? latest.adminUids.filter((uid): uid is string => typeof uid === 'string')
      : [String(latest.creatorUid ?? '')];
    if (
      latest.kind !== 'group' ||
      JSON.stringify(latestUids) !== JSON.stringify(currentUids) ||
      JSON.stringify(latestAdmins) !== JSON.stringify(currentAdmins)
    ) {
      throw new Error('Daftar anggota berubah. Muat ulang grup lalu coba lagi.');
    }
    if (isLeaving && (latest.creatorUid === actorUid || memberUid !== actorUid)) {
      throw new Error('Pembuat grup harus tetap menjadi anggota.');
    }
    if (!isLeaving && !latestAdmins.includes(actorUid)) {
      throw new Error('Hanya admin grup yang dapat mengelola anggota.');
    }
    if (params.action === 'remove' && latestAdmins.includes(memberUid) && actorUid !== latest.creatorUid) {
      throw new Error('Hanya pembuat grup yang dapat mengeluarkan admin lain.');
    }
    if (params.action === 'add' && latestUids.includes(memberUid)) {
      throw new Error('Kontak ini sudah ditambahkan ke grup.');
    }
    if (params.action === 'remove' && !latestUids.includes(memberUid)) {
      throw new Error('Kontak ini sudah bukan anggota grup.');
    }
    if (isLeaving && !latestUids.includes(actorUid)) {
      throw new Error('Kamu sudah bukan anggota grup.');
    }

    transaction.update(conversationRef, {
      participantIds: nextUids,
      adminUids: nextAdminUids,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function updateFirestoreGroupAdmin(params: {
  actorUid: string;
  conversationId: string;
  memberUid: string;
  action: 'promote' | 'demote';
}): Promise<void> {
  const actorUid = sanitizeFirestoreId(params.actorUid, 'user');
  const memberUid = sanitizeFirestoreId(params.memberUid, 'user');
  const conversationId = sanitizeFirestoreId(params.conversationId, 'conv');
  if (!memberUid || memberUid === actorUid) throw new Error('Pilih anggota lain untuk mengubah peran.');

  const conversationRef = doc(db, 'conversations', conversationId);
  try {
    await runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(conversationRef);
      if (!snapshot.exists()) throw new Error('Grup sudah tidak tersedia.');
      const conversation = snapshot.data();
      const participantIds = Array.isArray(conversation.participantIds)
        ? conversation.participantIds.filter((uid): uid is string => typeof uid === 'string')
        : [];
      const adminUids = Array.isArray(conversation.adminUids)
        ? conversation.adminUids.filter((uid): uid is string => typeof uid === 'string')
        : [String(conversation.creatorUid ?? '')];
      if (conversation.kind !== 'group' || conversation.creatorUid !== actorUid) {
        throw new Error('Hanya pembuat grup yang dapat mengubah peran admin.');
      }
      if (!participantIds.includes(memberUid)) throw new Error('Anggota tersebut sudah tidak ada di grup.');
      const isAdmin = adminUids.includes(memberUid);
      if (params.action === 'promote' && isAdmin) throw new Error('Anggota ini sudah menjadi admin.');
      if (params.action === 'demote' && !isAdmin) throw new Error('Anggota ini bukan admin.');
      const nextAdminUids = params.action === 'promote'
        ? [...adminUids, memberUid]
        : adminUids.filter((uid) => uid !== memberUid);
      if (!nextAdminUids.includes(String(conversation.creatorUid))) {
        throw new Error('Pembuat grup harus tetap menjadi admin.');
      }
      transaction.update(conversationRef, {
        adminUids: nextAdminUids,
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `conversations/${conversationId}`);
  }
}

export async function updateFirestoreGroupName(params: {
  actorUid: string;
  conversationId: string;
  name: string;
}): Promise<void> {
  const actorUid = sanitizeFirestoreId(params.actorUid, 'user');
  const conversationId = sanitizeFirestoreId(params.conversationId, 'conv');
  const name = clampStr(params.name.trim(), BLUEPRINT_LIMITS.displayNameMax, '');
  if (!name) throw new Error('Nama grup tidak boleh kosong.');

  const conversationRef = doc(db, 'conversations', conversationId);
  try {
    await runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(conversationRef);
      if (!snapshot.exists()) throw new Error('Grup sudah tidak tersedia.');
      const conversation = snapshot.data();
      const adminUids = Array.isArray(conversation.adminUids)
        ? conversation.adminUids.filter((uid): uid is string => typeof uid === 'string')
        : [String(conversation.creatorUid ?? '')];
      if (conversation.kind !== 'group' || !adminUids.includes(actorUid)) {
        throw new Error('Hanya admin grup yang dapat mengubah nama grup.');
      }
      transaction.update(conversationRef, {
        name,
        initials: deriveInitials(name),
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `conversations/${conversationId}`);
  }
}

export async function transferFirestoreGroupOwnership(params: {
  actorUid: string;
  conversationId: string;
  newOwnerUid: string;
}): Promise<void> {
  const actorUid = sanitizeFirestoreId(params.actorUid, 'user');
  const newOwnerUid = sanitizeFirestoreId(params.newOwnerUid, 'user');
  const conversationId = sanitizeFirestoreId(params.conversationId, 'conv');
  if (!newOwnerUid || newOwnerUid === actorUid) {
    throw new Error('Pilih anggota lain sebagai pengelola baru.');
  }

  const conversationRef = doc(db, 'conversations', conversationId);
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(conversationRef);
    if (!snapshot.exists()) throw new Error('Grup sudah tidak tersedia.');
    const conversation = snapshot.data();
    const participantIds = Array.isArray(conversation.participantIds)
      ? conversation.participantIds.filter((uid): uid is string => typeof uid === 'string')
      : [];
    if (conversation.kind !== 'group' || conversation.creatorUid !== actorUid) {
      throw new Error('Hanya pengelola grup saat ini yang bisa menyerahkan kepemilikan.');
    }
    if (!participantIds.includes(newOwnerUid)) {
      throw new Error('Pengelola baru harus sudah menjadi anggota grup.');
    }
    transaction.update(conversationRef, {
      creatorUid: newOwnerUid,
      adminUids: Array.from(new Set([
        ...(Array.isArray(conversation.adminUids)
          ? conversation.adminUids.filter((uid): uid is string => typeof uid === 'string')
          : [actorUid]),
        newOwnerUid,
      ])),
      updatedAt: serverTimestamp(),
    });
  });
}

/**
 * Encrypts the complete message payload for each participant before writing it to Firestore.
 */
export async function sendFirestoreEncryptedMessage(params: {
  conversation: FirestoreConversationRecord;
  senderUid: string;
  senderName: string;
  identityKey: PersistentIdentityKey;
  plaintext: string;
  clientMessageId?: string;
  // Set only after an earlier send with this ID returned an ambiguous failure.
  retryExistingClientMessage?: boolean;
  kind?: ChatMessage['kind'];
  voiceDurationSec?: number;
  mediaLabel?: string;
  mediaSizeKb?: number;
  attachment?: File;
  onAttachmentProgress?: (
    phase: 'reading' | 'encrypting' | 'uploading' | 'complete',
    progress?: { uploadedBytes: number; totalBytes: number }
  ) => void;
  replyTo?: NonNullable<ChatMessage['replyTo']>;
  expiresInSec?: number;
  ratchetStep: number;
}): Promise<string | null> {
  const convId = sanitizeFirestoreId(params.conversation.id, 'conv');
  const senderUid = sanitizeFirestoreId(params.senderUid, 'user');
  const cleanPlaintext = clampStr(params.plaintext, BLUEPRINT_LIMITS.messagePlaintextMax, '');
  if (!cleanPlaintext && !params.attachment) return null;
  if (
    params.attachment &&
    params.kind &&
    params.kind !== 'media' &&
    params.kind !== 'voice'
  ) {
    throw new Error('Lampiran hanya dapat dikirim sebagai pesan media atau suara.');
  }
  if (params.attachment && params.attachment.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
    throw new Error(`Ukuran lampiran maksimal ${MAX_CHAT_ATTACHMENT_SIZE_MIB} MiB.`);
  }
  if (params.attachment && !params.attachment.name.trim()) {
    throw new Error('Nama lampiran tidak valid.');
  }
  const messageKind = params.attachment
    ? params.kind === 'voice'
      ? 'voice'
      : 'media'
    : (params.kind ?? 'text');

  const messageId = sanitizeFirestoreId(
    params.clientMessageId ?? `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    'message'
  );
  let pendingUploadData: DocumentData | null = null;
  if (params.clientMessageId && (params.attachment || params.retryExistingClientMessage)) {
    const existingMessage = await getDocFromServer(
      doc(db, 'conversations', convId, 'messages', messageId)
    );
    if (existingMessage.exists()) {
      const existingData = existingMessage.data();
      if (existingData.senderId !== senderUid || existingData.conversationId !== convId) {
        throw new Error('ID pesan pengiriman ulang sudah dipakai oleh pesan lain.');
      }
      if (existingData.deletedForEveryone === true) {
        throw new Error('Lampiran ini sudah dihapus untuk semua orang dan tidak dapat diunggah ulang.');
      }
      if (
        params.attachment &&
        (existingData.attachmentUploadState === 'uploading' ||
          existingData.attachmentUploadState === 'failed')
      ) {
        pendingUploadData = existingData;
      } else {
        return messageId;
      }
    }
  }
  const allowedExpiryDurations = new Set([24 * 60 * 60, 7 * 24 * 60 * 60, 90 * 24 * 60 * 60]);
  const expiresAt = allowedExpiryDurations.has(params.expiresInSec ?? 0)
    ? Timestamp.fromMillis(Date.now() + (params.expiresInSec ?? 0) * 1000)
    : undefined;
  const participantIds = params.conversation.participantIds.slice(0, BLUEPRINT_LIMITS.maxParticipants);
  if (!participantIds.includes(senderUid)) {
    throw new Error('Pengirim tidak terdaftar sebagai anggota percakapan.');
  }
  const recipients = await loadE2eeRecipients({
    recipientUids: participantIds,
    ownerUid: senderUid,
    identityKey: params.identityKey,
    conversation: params.conversation,
  });
  const aad = `${convId}:message:${messageId}:sender:${senderUid}:v2`;
  let mediaAttachment: EncryptedMediaAttachment | undefined;
  let mediaChunkCryptoContext: Awaited<ReturnType<typeof createMediaAttachmentChunkCryptoContext>> | null = null;
  if (params.attachment) {
    params.onAttachmentProgress?.('reading');
    const rawFileName = params.attachment.name
      .replace(/[\\/\u0000-\u001f\u007f]/g, '_')
      .trim()
      .slice(0, 160);
    const fileName = rawFileName || 'lampiran';
    const mimeType = params.attachment.type.split(';', 1)[0].trim();
    const contentType =
      /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mimeType) &&
      mimeType.length <= 120
        ? mimeType
        : 'application/octet-stream';
    const attachmentAad = `${convId}:attachment:${messageId}:sender:${senderUid}:v1`;
    const chunkCount = Math.ceil(params.attachment.size / ATTACHMENT_CHUNK_SIZE_BYTES);
    if (chunkCount < 1 || chunkCount > MAX_ATTACHMENT_CHUNK_COUNT) {
      throw new Error('Lampiran melebihi batas ukuran yang didukung.');
    }
    params.onAttachmentProgress?.('encrypting');
    mediaChunkCryptoContext = await createMediaAttachmentChunkCryptoContext();
    mediaAttachment = {
      fileName,
      contentType,
      sizeBytes: params.attachment.size,
      fileKeyBase64: mediaChunkCryptoContext.fileKeyBase64,
      ivBase64: mediaChunkCryptoContext.ivBase64,
      chunkCount,
      chunkSizeBytes: ATTACHMENT_CHUNK_SIZE_BYTES,
      chunkedEncryptionVersion: 1,
    };
  }
  const encrypted = await encryptE2eePayloadForRecipients({
    plaintext: JSON.stringify({
      plaintext: cleanPlaintext,
      voiceDurationSec: Math.max(0, Math.min(3600, Math.round(params.voiceDurationSec ?? 0))),
      mediaLabel: mediaAttachment?.fileName ?? clampStr(params.mediaLabel, 200, ''),
      mediaSizeKb:
        mediaAttachment?.sizeBytes !== undefined
          ? Math.max(1, Math.round(mediaAttachment.sizeBytes / 1024))
          : Math.max(0, Math.min(1048576, Math.round(params.mediaSizeKb ?? 0))),
      ...(params.replyTo
        ? {
            replyTo: {
              messageId: clampStr(params.replyTo.messageId, 180, ''),
              senderName: clampStr(params.replyTo.senderName, 80, 'Pengguna'),
              excerpt: clampStr(params.replyTo.excerpt, 220, ''),
            },
          }
        : {}),
      ...(mediaAttachment ? { mediaAttachment } : {}),
    }),
    aad,
    recipients,
  });
  const timestampLabel = new Date().toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const messageRef = doc(db, 'conversations', convId, 'messages', messageId);
  const conversationRef = doc(db, 'conversations', convId);
  const messageData = {
    id: messageId,
    conversationId: convId,
    senderId: senderUid,
    senderName: clampStr(params.senderName, BLUEPRINT_LIMITS.displayNameMax, 'Pengguna Handrawina'),
    senderDeviceId: 'dev_primary_web',
    participantIds,
    kind: messageKind,
    plaintext: '',
    encryptionVersion: 2,
    keyEnvelopes: encrypted.keyEnvelopes,
    cipherAlgorithm: encrypted.cipherAlgorithm,
    cipherProtocol: encrypted.cipherProtocol,
    cipherIvBase64: encrypted.cipherIvBase64,
    ciphertextBase64: encrypted.ciphertextBase64,
    cipherAad: encrypted.cipherAad,
    ratchetStep: Math.max(1, params.ratchetStep),
    encryptionMode: 'ecdh-p256',
    voiceDurationSec: 0,
    mediaLabel: '',
    mediaSizeKb: 0,
    status: pendingUploadData?.status ?? 'sent',
    ...(params.conversation.kind === 'group'
      ? {
          deliveredByUids: pendingUploadData?.deliveredByUids ?? [],
          readByUids: pendingUploadData?.readByUids ?? [],
        }
      : {}),
    timestampLabel: typeof pendingUploadData?.timestampLabel === 'string'
      ? pendingUploadData.timestampLabel
      : timestampLabel,
    clientTimestampMs: typeof pendingUploadData?.clientTimestampMs === 'number'
      ? pendingUploadData.clientTimestampMs
      : Date.now(),
    ...(pendingUploadData?.expiresAt
      ? { expiresAt: pendingUploadData.expiresAt }
      : expiresAt
        ? { expiresAt }
        : {}),
    ...(params.attachment ? { attachmentUploadState: 'uploading' as const } : {}),
    createdAt: pendingUploadData?.createdAt ?? serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  let messageWriteCommitted = false;
  let failedOperationType = pendingUploadData ? OperationType.UPDATE : OperationType.CREATE;
  let failedPath = `conversations/${convId}/messages/${messageId}`;
  let failedStage = pendingUploadData ? 'update pending message' : 'create message and update conversation';
  try {
    await commitFirestoreBatchWithRetry(() => {
      const batch = writeBatch(db);
      if (pendingUploadData) {
        batch.update(messageRef, {
          keyEnvelopes: encrypted.keyEnvelopes,
          cipherAlgorithm: encrypted.cipherAlgorithm,
          cipherProtocol: encrypted.cipherProtocol,
          cipherIvBase64: encrypted.cipherIvBase64,
          ciphertextBase64: encrypted.ciphertextBase64,
          cipherAad: encrypted.cipherAad,
          ratchetStep: Math.max(1, params.ratchetStep),
          attachmentUploadState: 'uploading',
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(messageRef, messageData);
      }
      batch.update(conversationRef, {
        lastMessageText: 'Pesan terenkripsi',
        lastMessageSenderUid: senderUid,
        lastMessageAt: serverTimestamp(),
        lastActiveText: timestampLabel,
        updatedAt: serverTimestamp(),
      });
      return batch;
    });
    messageWriteCommitted = true;
    if (params.attachment && mediaAttachment && mediaChunkCryptoContext) {
      const attachment = params.attachment;
      const cryptoContext = mediaChunkCryptoContext;
      if (pendingUploadData) {
        failedOperationType = OperationType.LIST;
        failedPath = `${messageRef.path}/attachmentChunks`;
        failedStage = 'clear previous attachment chunks';
        await clearAttachmentChunkDocuments(messageRef);
      }
      const attachmentAad = `${convId}:attachment:${messageId}:sender:${senderUid}:v1`;
      params.onAttachmentProgress?.('uploading', {
        uploadedBytes: 0,
        totalBytes: attachment.size,
      });
      for (let offset = 0; offset < mediaAttachment.chunkCount; offset += ATTACHMENT_CHUNK_BATCH_SIZE) {
        const pageEnd = Math.min(offset + ATTACHMENT_CHUNK_BATCH_SIZE, mediaAttachment.chunkCount);
        const chunkWrites = await Promise.all(
          Array.from({ length: pageEnd - offset }, async (_, pageIndex) => {
            const chunkIndex = offset + pageIndex;
            const start = chunkIndex * ATTACHMENT_CHUNK_SIZE_BYTES;
            const end = Math.min(start + ATTACHMENT_CHUNK_SIZE_BYTES, attachment.size);
            const plaintextChunk = new Uint8Array(
              await attachment.slice(start, end).arrayBuffer()
            );
            const ciphertextChunk = await encryptMediaAttachmentChunk({
              plaintext: plaintextChunk,
              context: cryptoContext,
              aad: attachmentAad,
              chunkIndex,
            });
            return {
              ref: doc(messageRef, 'attachmentChunks', `chunk_${String(chunkIndex).padStart(3, '0')}`),
              data: { ciphertextBase64: bytesToBase64(ciphertextChunk) },
            };
          })
        );
        failedOperationType = OperationType.CREATE;
        failedPath = `${messageRef.path}/attachmentChunks/${chunkWrites.map((write) => write.ref.id).join(',')}`;
        failedStage = `upload encrypted attachment chunks ${offset}-${pageEnd - 1}`;
        await commitAttachmentChunkBatch(chunkWrites);
        failedOperationType = OperationType.UPDATE;
        failedPath = messageRef.path;
        failedStage = `update attachment upload progress after chunk ${pageEnd - 1}`;
        await updateDoc(messageRef, { updatedAt: serverTimestamp() });
        params.onAttachmentProgress?.('uploading', {
          uploadedBytes: Math.min(pageEnd * ATTACHMENT_CHUNK_SIZE_BYTES, attachment.size),
          totalBytes: attachment.size,
        });
      }
      failedOperationType = OperationType.UPDATE;
      failedPath = messageRef.path;
      failedStage = 'mark encrypted attachment ready';
      await updateDoc(messageRef, {
        attachmentUploadState: 'ready',
        updatedAt: serverTimestamp(),
      });
      params.onAttachmentProgress?.('complete', {
        uploadedBytes: attachment.size,
        totalBytes: attachment.size,
      });
    }
  } catch (error) {
    if (params.attachment && messageWriteCommitted) {
      let cleanupStage = 'read message before cleanup';
      try {
        const failedMessage = await getDocFromServer(messageRef);
        if (failedMessage.exists() && failedMessage.data().attachmentUploadState === 'uploading') {
          cleanupStage = 'remove incomplete attachment chunks';
          await clearAttachmentChunkDocuments(messageRef);
          cleanupStage = 'mark attachment upload as failed';
          await updateDoc(messageRef, {
            attachmentUploadState: 'failed',
            updatedAt: serverTimestamp(),
          });
        }
      } catch (cleanupError) {
        console.warn(`Could not ${cleanupStage} after ${failedStage}:`, cleanupError);
      }
    }
    console.error(`Encrypted message send failed during ${failedStage} at ${failedPath}.`);
    handleFirestoreError(error, failedOperationType, failedPath);
  }
  return messageId;
}

export interface EncryptedAttachmentDownloadSink {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

type EncryptedAttachmentDownloadParams = {
  conversationId: string;
  messageId: string;
  senderUid: string;
  attachment: EncryptedMediaAttachment;
  onProgress?: (progress: { downloadedBytes: number; totalBytes: number }) => void;
  signal?: AbortSignal;
};

function throwIfAttachmentDownloadAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error('Unduhan lampiran dibatalkan.');
  error.name = 'AbortError';
  throw error;
}

export async function downloadFirestoreEncryptedAttachment(
  params: EncryptedAttachmentDownloadParams
): Promise<Blob> {
  const blob = await downloadFirestoreEncryptedAttachmentCore(params);
  if (!blob) throw new Error('Lampiran tidak menghasilkan data untuk disimpan.');
  return blob;
}

export async function downloadFirestoreEncryptedAttachmentToSink(
  params: EncryptedAttachmentDownloadParams & { sink: EncryptedAttachmentDownloadSink }
): Promise<void> {
  try {
    await downloadFirestoreEncryptedAttachmentCore(params);
  } catch (error) {
    await params.sink.abort(error).catch(() => undefined);
    throw error;
  }
}

async function downloadFirestoreEncryptedAttachmentCore(
  params: EncryptedAttachmentDownloadParams & { sink?: EncryptedAttachmentDownloadSink }
): Promise<Blob | null> {
  const convId = sanitizeFirestoreId(params.conversationId, 'conv');
  const messageId = sanitizeFirestoreId(params.messageId, 'message');
  if (!isEncryptedMediaAttachment(params.attachment)) {
    throw new Error('Metadata lampiran tidak valid.');
  }
  throwIfAttachmentDownloadAborted(params.signal);
  params.onProgress?.({ downloadedBytes: 0, totalBytes: params.attachment.sizeBytes });
  const chunksRef = collection(db, 'conversations', convId, 'messages', messageId, 'attachmentChunks');
  const attachmentAad = `${convId}:attachment:${messageId}:sender:${sanitizeFirestoreId(params.senderUid, 'user')}:v1`;
  const blobParts: BlobPart[] = [];
  let plaintextSize = 0;

  if (params.attachment.chunkedEncryptionVersion === 1) {
    const decryptionKey = await importMediaAttachmentChunkKey(params.attachment.fileKeyBase64);
    let cursor: QueryDocumentSnapshot<DocumentData> | undefined;
    let nextChunkIndex = 0;
    while (true) {
      throwIfAttachmentDownloadAborted(params.signal);
      const pageQuery = cursor
        ? query(chunksRef, orderBy(documentId()), startAfter(cursor), limit(ATTACHMENT_CHUNK_BATCH_SIZE))
        : query(chunksRef, orderBy(documentId()), limit(ATTACHMENT_CHUNK_BATCH_SIZE));
      const page = await getDocs(pageQuery);
      throwIfAttachmentDownloadAborted(params.signal);
      if (page.empty) break;
      const plaintextChunks = await Promise.all(page.docs.map(async (snapshot, pageIndex) => {
        throwIfAttachmentDownloadAborted(params.signal);
        const expectedChunkIndex = nextChunkIndex + pageIndex;
        const chunkIndexMatch = /^chunk_(\d{3})$/.exec(snapshot.id);
        const chunkIndex = chunkIndexMatch ? Number(chunkIndexMatch[1]) : -1;
        if (chunkIndex !== expectedChunkIndex || chunkIndex >= params.attachment.chunkCount) {
          throw new Error('Indeks bagian lampiran tidak berurutan atau tidak valid.');
        }
        const encoded = snapshot.data()?.ciphertextBase64;
        if (
          typeof encoded !== 'string' ||
          encoded.length === 0 ||
          encoded.length > MAX_ATTACHMENT_CHUNK_BASE64_LENGTH
        ) {
          throw new Error('Data lampiran tidak lengkap atau ukurannya tidak valid.');
        }
        const expectedPlaintextSize = Math.min(
          params.attachment.chunkSizeBytes ?? ATTACHMENT_CHUNK_SIZE_BYTES,
          params.attachment.sizeBytes - chunkIndex * (params.attachment.chunkSizeBytes ?? ATTACHMENT_CHUNK_SIZE_BYTES)
        );
        const ciphertext = base64ToBytes(encoded);
        if (ciphertext.byteLength !== expectedPlaintextSize + 16) {
          throw new Error('Ukuran bagian terenkripsi lampiran tidak cocok.');
        }
        const plaintext = await decryptMediaAttachmentChunk({
          ciphertext,
          fileKeyBase64: params.attachment.fileKeyBase64,
          ivBase64: params.attachment.ivBase64,
          aad: attachmentAad,
          chunkIndex,
          key: decryptionKey,
        });
        throwIfAttachmentDownloadAborted(params.signal);
        if (plaintext.byteLength !== expectedPlaintextSize) {
          throw new Error('Ukuran bagian hasil dekripsi tidak cocok.');
        }
        return plaintext;
      }));
      for (const plaintext of plaintextChunks) {
        throwIfAttachmentDownloadAborted(params.signal);
        if (params.sink) await params.sink.write(plaintext);
        else blobParts.push(toBlobArrayBuffer(plaintext));
        plaintextSize += plaintext.byteLength;
        nextChunkIndex += 1;
        params.onProgress?.({
          downloadedBytes: plaintextSize,
          totalBytes: params.attachment.sizeBytes,
        });
      }
      cursor = page.docs[page.docs.length - 1];
    }
    if (nextChunkIndex !== params.attachment.chunkCount) {
      throw new Error('Lampiran tidak lengkap. Ada bagian yang belum tersedia.');
    }
  } else {
    throwIfAttachmentDownloadAborted(params.signal);
    const chunkSnapshots = await getDocs(chunksRef);
    throwIfAttachmentDownloadAborted(params.signal);
    if (chunkSnapshots.size !== params.attachment.chunkCount) {
      throw new Error('Data lampiran tidak lengkap atau memiliki jumlah bagian yang tidak cocok.');
    }
    const chunksByIndex: Array<Uint8Array | undefined> = Array.from(
      { length: params.attachment.chunkCount },
      () => undefined
    );
    for (const snapshot of chunkSnapshots.docs) {
      const chunkIndexMatch = /^chunk_(0|[1-9][0-9]*)$/.exec(snapshot.id);
      const chunkIndex = chunkIndexMatch ? Number(chunkIndexMatch[1]) : -1;
      if (
        !Number.isSafeInteger(chunkIndex) ||
        chunkIndex < 0 ||
        chunkIndex >= chunksByIndex.length ||
        chunksByIndex[chunkIndex]
      ) {
        throw new Error('Indeks bagian lampiran tidak valid.');
      }
      const encoded = snapshot.data()?.ciphertextBase64;
      if (
        typeof encoded !== 'string' ||
        encoded.length === 0 ||
        encoded.length > MAX_ATTACHMENT_CHUNK_BASE64_LENGTH
      ) {
        throw new Error('Data lampiran tidak lengkap atau ukurannya tidak valid.');
      }
      chunksByIndex[chunkIndex] = base64ToBytes(encoded);
    }
    const chunks = chunksByIndex.map((chunk) => {
      if (!chunk) throw new Error('Bagian lampiran hilang.');
      return chunk;
    });
    const encryptedSize = chunks.reduce((total, chunk) => total + chunk.length, 0);
    if (encryptedSize !== params.attachment.sizeBytes + 16) {
      throw new Error('Ukuran data terenkripsi lampiran tidak cocok.');
    }
    const ciphertext = new Uint8Array(encryptedSize);
    let offset = 0;
    for (const chunk of chunks) {
      ciphertext.set(chunk, offset);
      offset += chunk.length;
    }
    const plaintext = await decryptMediaAttachment({
      ciphertext,
      fileKeyBase64: params.attachment.fileKeyBase64,
      ivBase64: params.attachment.ivBase64,
      aad: attachmentAad,
    });
    throwIfAttachmentDownloadAborted(params.signal);
    if (plaintext.byteLength !== params.attachment.sizeBytes) {
      throw new Error('Ukuran hasil dekripsi lampiran tidak cocok.');
    }
    if (params.sink) await params.sink.write(plaintext);
    else blobParts.push(toBlobArrayBuffer(plaintext));
    plaintextSize = plaintext.byteLength;
    params.onProgress?.({
      downloadedBytes: plaintextSize,
      totalBytes: params.attachment.sizeBytes,
    });
  }
  if (plaintextSize !== params.attachment.sizeBytes) {
    throw new Error('Ukuran hasil dekripsi lampiran tidak cocok.');
  }
  const supportedContentTypes = [
    'audio/webm',
    'audio/ogg',
    'audio/mp4',
    'video/mp4',
    'video/webm',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/avif',
  ];
  const contentType = supportedContentTypes.includes(params.attachment.contentType.toLowerCase())
    ? params.attachment.contentType.toLowerCase()
    : 'application/octet-stream';
  if (params.sink) {
    await params.sink.close();
    return null;
  }
  return new Blob(blobParts, { type: contentType });
}

export async function decryptMessageRecord(
  rec: FirestoreMessageRecord,
  conv: FirestoreConversationRecord,
  currentUid: string,
  identityKey: PersistentIdentityKey
): Promise<ChatMessage> {
  if (rec.deletedForEveryone) {
    return mapMessageRecordToUi(
      { ...rec, kind: 'system' },
      'Pesan ini dihapus oleh pengirim.',
      'encrypted'
    );
  }
  if (!rec.ciphertextBase64 || !rec.cipherIvBase64) {
    return mapMessageRecordToUi(rec, undefined, 'legacy');
  }
  if (rec.encryptionVersion === 2) {
    try {
      if (!rec.keyEnvelopes?.length || rec.cipherProtocol !== 'ECDH-ES+A256GCM') {
        throw new Error('Envelope E2EE tidak lengkap.');
      }
      const payload: RecipientEncryptedPayload = {
        encryptionVersion: 2,
        cipherAlgorithm: 'AES-256-GCM',
        cipherProtocol: 'ECDH-ES+A256GCM',
        cipherIvBase64: rec.cipherIvBase64,
        ciphertextBase64: rec.ciphertextBase64,
        cipherAad: rec.cipherAad,
        keyEnvelopes: rec.keyEnvelopes,
      };
      const decoded = await decryptE2eePayloadForRecipient({
        payload,
        recipientUid: currentUid,
        identityPrivateKey: identityKey.keyPair.privateKey,
      });
      const content = JSON.parse(decoded) as {
        plaintext?: unknown;
        voiceDurationSec?: unknown;
        mediaLabel?: unknown;
        mediaSizeKb?: unknown;
        mediaAttachment?: unknown;
        replyTo?: unknown;
      };
      if (typeof content.plaintext !== 'string') {
        throw new Error('Konten pesan E2EE tidak valid.');
      }
      const mediaAttachment =
        content.mediaAttachment === undefined
          ? undefined
          : isEncryptedMediaAttachment(content.mediaAttachment)
            ? content.mediaAttachment
            : null;
      if (mediaAttachment === null) {
        throw new Error('Metadata lampiran E2EE tidak valid.');
      }
      const message = mapMessageRecordToUi(
        {
          ...rec,
          plaintext: content.plaintext,
          voiceDurationSec:
            typeof content.voiceDurationSec === 'number' ? content.voiceDurationSec : 0,
          mediaLabel: typeof content.mediaLabel === 'string' ? content.mediaLabel : '',
          mediaSizeKb: typeof content.mediaSizeKb === 'number' ? content.mediaSizeKb : 0,
        },
        content.plaintext,
        'encrypted'
      );
      const replyRecord =
        content.replyTo && typeof content.replyTo === 'object' && !Array.isArray(content.replyTo)
          ? (content.replyTo as Record<string, unknown>)
          : null;
      const replyTo =
        replyRecord && typeof replyRecord.messageId === 'string'
          ? {
              messageId: clampStr(replyRecord.messageId, 180, ''),
              senderName: clampStr(String(replyRecord.senderName ?? ''), 80, 'Pengguna'),
              excerpt: clampStr(String(replyRecord.excerpt ?? ''), 220, ''),
            }
          : undefined;
      return {
        ...message,
        ...(replyTo ? { replyTo } : {}),
        ...(mediaAttachment ? { mediaAttachment } : {}),
      };
    } catch {
      return mapMessageRecordToUi({ ...rec, plaintext: '' }, '', 'unavailable');
    }
  }
  try {
    const epoch = conv.senderKeyEpoch || 1;
    let key: CryptoKey | null = null;
    if (rec.encryptionMode === 'ecdh-p256' && conv.kind === 'direct') {
      const peer = resolvePeerPerspective(conv, currentUid);
      if (peer.peerPublicKeyJwk) {
        const peerKey = await importPeerPublicKey(peer.peerPublicKeyJwk);
        if (peerKey) {
          key = await deriveSessionAesKey(
            identityKey.keyPair.privateKey,
            peerKey,
            `${conv.id}:epoch-${epoch}`
          );
        }
      }
    } else {
      key = await deriveConversationKey(conv.id, epoch);
    }

    if (key) {
      const decrypted = await decryptE2eePayload(key, {
        algorithm: rec.cipherAlgorithm,
        protocol: rec.cipherProtocol,
        ivBase64: rec.cipherIvBase64,
        ciphertextBase64: rec.ciphertextBase64,
        ratchetStep: rec.ratchetStep,
        aad: rec.cipherAad,
      });
      return mapMessageRecordToUi(rec, decrypted, 'legacy');
    }
  } catch {
    // If local ECDH private key changed on a brand-new browser session, fall back cleanly
  }
  return mapMessageRecordToUi(rec, rec.plaintext, 'legacy');
}

export async function markFirestoreMessagesDelivered(
  convId: string,
  messages: ChatMessage[],
  currentUid: string,
  isGroupConversation = false
): Promise<void> {
  const incoming = messages.filter(
    (message) =>
      message.senderId !== currentUid &&
      message.senderId !== 'system' &&
      (isGroupConversation
        ? !message.deliveredByUids?.includes(currentUid)
        : message.status === 'sent')
  );
  if (incoming.length === 0) return;

  for (let offset = 0; offset < incoming.length; offset += 25) {
    const batch = writeBatch(db);
    for (const message of incoming.slice(offset, offset + 25)) {
      batch.update(doc(db, 'conversations', convId, 'messages', message.id), {
        ...(isGroupConversation
          ? { deliveredByUids: arrayUnion(currentUid) }
          : { status: 'delivered' }),
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `conversations/${convId}/messages`);
    }
  }
}

export async function markFirestoreMessagesRead(
  convId: string,
  messages: ChatMessage[],
  currentUid: string,
  isGroupConversation = false
): Promise<void> {
  const unreadIncoming = messages.filter(
    (message) =>
      message.senderId !== currentUid &&
      message.senderId !== 'system' &&
      (isGroupConversation
        ? !message.readByUids?.includes(currentUid)
        : message.status !== 'read')
  );
  if (unreadIncoming.length === 0) return;

  for (let offset = 0; offset < unreadIncoming.length; offset += 25) {
    const batch = writeBatch(db);
    for (const msg of unreadIncoming.slice(offset, offset + 25)) {
      if (isGroupConversation) {
        batch.update(doc(db, 'conversations', convId, 'messages', msg.id), {
          readByUids: arrayUnion(currentUid),
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.update(doc(db, 'conversations', convId, 'messages', msg.id), {
          status: 'read',
          updatedAt: serverTimestamp(),
        });
      }
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `conversations/${convId}/messages`);
      return;
    }
  }
}

export async function updateFirestoreTyping(
  convId: string,
  currentUid: string,
  displayName: string,
  isTyping: boolean
): Promise<void> {
  try {
    await updateDoc(doc(db, 'conversations', convId), {
      typingUid: isTyping ? sanitizeFirestoreId(currentUid, 'user') : '',
      typingName: isTyping ? clampStr(displayName, 80, '') : '',
      typingExpiresAtMs: isTyping ? Date.now() + 6_000 : 0,
    });
  } catch {
    // Non-critical typing updates fail silently
  }
}

export async function setFirestoreConversationPinnedMessages(
  conversationId: string,
  messageIds: string[]
): Promise<void> {
  const safeConversationId = sanitizeFirestoreId(conversationId, 'conversation');
  const safeMessageIds = messageIds.map((messageId) => sanitizeFirestoreId(messageId, 'message'));
  if (safeMessageIds.length > 3 || new Set(safeMessageIds).size !== safeMessageIds.length) {
    throw new Error('Obrolan hanya dapat menyematkan maksimal tiga pesan yang berbeda.');
  }
  try {
    await updateDoc(doc(db, 'conversations', safeConversationId), {
      pinnedMessageIds: safeMessageIds,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `conversations/${safeConversationId}`);
  }
}

export function subscribeUserConversations(
  uid: string,
  onChange: (records: FirestoreConversationRecord[]) => void
): Unsubscribe {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const attemptedPreviewScrubs = new Set<string>();
  const q = query(
    collection(db, 'conversations'),
    where('participantIds', 'array-contains', safeUid)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const stalePreviewDocs = snapshot.docs.filter(
        (d) =>
          String(d.data().lastMessageText ?? '') !== 'Pesan terenkripsi' &&
          !attemptedPreviewScrubs.has(d.id)
      ).slice(0, 450);
      if (stalePreviewDocs.length > 0) {
        const batch = writeBatch(db);
        for (const conversationDoc of stalePreviewDocs) {
          attemptedPreviewScrubs.add(conversationDoc.id);
          batch.update(conversationDoc.ref, {
            lastMessageText: 'Pesan terenkripsi',
            updatedAt: serverTimestamp(),
          });
        }
        void batch.commit().catch((error) => {
          console.warn('Unable to clear legacy plaintext chat previews from Firestore.', error);
        });
      }

      const list: FirestoreConversationRecord[] = snapshot.docs.map((d) => {
        const data = d.data();
        const updatedAt = data.updatedAt as { toMillis?: () => number } | undefined;
        return {
          id: String(data.id ?? d.id),
          kind: (data.kind as ConversationKind) ?? 'direct',
          name: String(data.name ?? 'Obrolan'),
          handle: String(data.handle ?? ''),
          initials: String(data.initials ?? 'HN'),
          creatorUid: String(data.creatorUid ?? ''),
          participantIds: Array.isArray(data.participantIds) ? data.participantIds.map(String) : [],
          adminUids: Array.isArray(data.adminUids)
            ? Array.from(new Set(data.adminUids.filter((uid): uid is string => typeof uid === 'string')))
            : [String(data.creatorUid ?? '')],
          pinnedMessageIds: Array.isArray(data.pinnedMessageIds)
            ? Array.from(new Set(data.pinnedMessageIds.filter((id): id is string => typeof id === 'string'))).slice(0, 3)
            : [],
          userAUid: String(data.userAUid ?? ''),
          userAName: String(data.userAName ?? ''),
          userAInitials: String(data.userAInitials ?? ''),
          userAPhone: typeof data.userAPhone === 'string' ? data.userAPhone : '',
          userAFingerprint: String(data.userAFingerprint ?? ''),
          userAPublicKeyX: String(data.userAPublicKeyX ?? ''),
          userAPublicKeyY: String(data.userAPublicKeyY ?? ''),
          userBUid: String(data.userBUid ?? ''),
          userBName: String(data.userBName ?? ''),
          userBInitials: String(data.userBInitials ?? ''),
          userBPhone: typeof data.userBPhone === 'string' ? data.userBPhone : '',
          userBFingerprint: String(data.userBFingerprint ?? ''),
          userBPublicKeyX: String(data.userBPublicKeyX ?? ''),
          userBPublicKeyY: String(data.userBPublicKeyY ?? ''),
          senderKeyEpoch: Number(data.senderKeyEpoch ?? 1),
          lastMessageText: String(data.lastMessageText ?? ''),
          lastMessageSenderUid: String(data.lastMessageSenderUid ?? ''),
          lastMessageAtMs: typeof data.lastMessageAt?.toMillis === 'function'
            ? data.lastMessageAt.toMillis()
            : updatedAt?.toMillis
              ? updatedAt.toMillis()
              : 0,
          lastActiveText: String(data.lastActiveText ?? 'Aktif'),
          typingUid: String(data.typingUid ?? ''),
          typingName: String(data.typingName ?? ''),
          typingExpiresAtMs: Number(data.typingExpiresAtMs ?? 0),
          updatedAtMs: updatedAt?.toMillis ? updatedAt.toMillis() : 0,
        };
      });
      list.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
      onChange(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, 'conversations');
    }
  );
}

export const CHAT_MESSAGE_PAGE_SIZE = 120;

export interface ConversationMessagePageInfo {
  cursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

export interface LoadedConversationMessagePage extends ConversationMessagePageInfo {
  messages: ChatMessage[];
}

function toFirestoreMessageRecord(
  snapshot: QueryDocumentSnapshot<DocumentData>,
  conv: FirestoreConversationRecord
): FirestoreMessageRecord | null {
  const data = snapshot.data();
  const expiresAtMs = typeof data.expiresAt?.toMillis === 'function'
    ? data.expiresAt.toMillis()
    : undefined;
  if (expiresAtMs && expiresAtMs <= Date.now()) {
    void deleteExpiredFirestoreMessage(conv.id, snapshot.id);
    return null;
  }
  return {
    id: String(data.id ?? snapshot.id),
    conversationId: String(data.conversationId ?? conv.id),
    senderId: String(data.senderId ?? ''),
    senderName: String(data.senderName ?? 'Pengguna'),
    senderDeviceId: String(data.senderDeviceId ?? 'dev_web'),
    participantIds: Array.isArray(data.participantIds) ? data.participantIds.map(String) : [],
    kind: (data.kind as ChatMessage['kind']) ?? 'text',
    plaintext: String(data.plaintext ?? ''),
    cipherAlgorithm: 'AES-256-GCM',
    cipherProtocol:
      (data.cipherProtocol as FirestoreMessageRecord['cipherProtocol']) ??
      'Signal-DoubleRatchet',
    cipherIvBase64: String(data.cipherIvBase64 ?? ''),
    ciphertextBase64: String(data.ciphertextBase64 ?? ''),
    cipherAad: String(data.cipherAad ?? ''),
    ratchetStep: Number(data.ratchetStep ?? 1),
    encryptionMode: (data.encryptionMode as 'ecdh-p256' | 'room-aes256') ?? 'room-aes256',
    encryptionVersion: data.encryptionVersion === 2 ? 2 : 1,
    keyEnvelopes: Array.isArray(data.keyEnvelopes)
      ? (data.keyEnvelopes as WrappedContentKey[])
      : [],
    voiceDurationSec: Number(data.voiceDurationSec ?? 0),
    mediaLabel: String(data.mediaLabel ?? ''),
    mediaSizeKb: Number(data.mediaSizeKb ?? 0),
    status: (data.status as 'sent' | 'delivered' | 'read') ?? 'sent',
    ...(Array.isArray(data.deliveredByUids)
      ? {
          deliveredByUids: Array.from(new Set(data.deliveredByUids.filter(
            (uid): uid is string => typeof uid === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(uid)
          ))).slice(0, 49),
        }
      : {}),
    ...(Array.isArray(data.readByUids)
      ? {
          readByUids: Array.from(new Set(data.readByUids.filter(
            (uid): uid is string => typeof uid === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(uid)
          ))).slice(0, 49),
        }
      : {}),
    ...(data.attachmentUploadState === 'uploading' ||
      data.attachmentUploadState === 'ready' ||
      data.attachmentUploadState === 'failed'
      ? { attachmentUploadState: data.attachmentUploadState }
      : {}),
    timestampLabel: String(data.timestampLabel ?? '00:00'),
    clientTimestampMs: Number(data.clientTimestampMs ?? 0),
    createdAtMs:
      typeof data.createdAt?.toMillis === 'function'
        ? data.createdAt.toMillis()
        : Number(data.clientTimestampMs ?? 0),
    updatedAtMs:
      typeof data.updatedAt?.toMillis === 'function'
        ? data.updatedAt.toMillis()
        : undefined,
    expiresAtMs,
    deletedForEveryone: data.deletedForEveryone === true,
    edited: data.edited === true,
  };
}

export async function loadOlderConversationMessages(
  conv: FirestoreConversationRecord,
  currentUid: string,
  identityKey: PersistentIdentityKey,
  cursor: QueryDocumentSnapshot<DocumentData>
): Promise<LoadedConversationMessagePage> {
  const safeUid = sanitizeFirestoreId(currentUid, 'user');
  const messagesRef = collection(db, 'conversations', conv.id, 'messages');
  const pageQuery = query(
    messagesRef,
    where('participantIds', 'array-contains', safeUid),
    orderBy('createdAt', 'desc'),
    startAfter(cursor),
    limit(CHAT_MESSAGE_PAGE_SIZE + 1)
  );
  const snapshot = await getDocsFromServer(pageQuery);
  const pageDocs = snapshot.docs.slice(0, CHAT_MESSAGE_PAGE_SIZE);
  const records = pageDocs
    .map((messageSnapshot) => toFirestoreMessageRecord(messageSnapshot, conv))
    .filter((record): record is FirestoreMessageRecord => record !== null);
  const messages = await Promise.all(
    sortMessagesChronologically(records).map((record) =>
      decryptMessageRecord(record, conv, safeUid, identityKey)
    )
  );
  return {
    messages,
    cursor: pageDocs.at(-1) ?? null,
    hasMore: snapshot.docs.length > CHAT_MESSAGE_PAGE_SIZE,
  };
}

export function subscribeConversationMessages(
  conv: FirestoreConversationRecord,
  currentUid: string,
  identityKey: PersistentIdentityKey,
  onChange: (messages: ChatMessage[]) => void,
  onError?: (error: unknown) => void,
  historyPage?: { onPageInfo: (pageInfo: ConversationMessagePageInfo) => void }
): Unsubscribe {
  const safeUid = sanitizeFirestoreId(currentUid, 'user');
  const path = `conversations/${conv.id}/messages`;
  const messagesRef = collection(db, 'conversations', conv.id, 'messages');
  const q = historyPage
    ? query(
        messagesRef,
        where('participantIds', 'array-contains', safeUid),
        orderBy('createdAt', 'desc'),
        limit(CHAT_MESSAGE_PAGE_SIZE + 1)
      )
    : query(messagesRef, where('participantIds', 'array-contains', safeUid));
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let latestMessages: ChatMessage[] = [];
  let snapshotGeneration = 0;
  const decryptedCache = new Map<string, { fingerprint: string; message: ChatMessage }>();
  const publishActiveMessages = () => {
    if (expiryTimer) clearTimeout(expiryTimer);
    const now = Date.now();
    const active = latestMessages.filter((message) => !message.expiresAtMs || message.expiresAtMs > now);
    onChange(active);
    latestMessages
      .filter((message) => Boolean(message.expiresAtMs && message.expiresAtMs <= now))
      .forEach((message) => void deleteExpiredFirestoreMessage(conv.id, message.id));
    const nextExpiry = active.reduce<number | null>(
      (nearest, message) => message.expiresAtMs && (nearest === null || message.expiresAtMs < nearest)
        ? message.expiresAtMs
        : nearest,
      null
    );
    if (nextExpiry !== null) {
      expiryTimer = setTimeout(publishActiveMessages, Math.max(0, nextExpiry - Date.now() + 25));
    }
  };
  const unsubscribe = onSnapshot(
    q,
    async (snapshot) => {
      const generation = ++snapshotGeneration;
      try {
        const pageDocs = historyPage
          ? snapshot.docs.slice(0, CHAT_MESSAGE_PAGE_SIZE)
          : snapshot.docs;
        if (historyPage) {
          historyPage.onPageInfo({
            cursor: pageDocs.at(-1) ?? null,
            hasMore: snapshot.docs.length > CHAT_MESSAGE_PAGE_SIZE,
          });
        }
        const rawRecords = pageDocs
          .map((messageSnapshot) => toFirestoreMessageRecord(messageSnapshot, conv))
          .filter((record): record is FirestoreMessageRecord => record !== null);
        const sorted = sortMessagesChronologically(rawRecords);
        const visibleMessageIds = new Set(sorted.map((record) => record.id));
        const decrypted = await Promise.all(sorted.map(async (rec) => {
          const fingerprint = JSON.stringify([
            rec.senderId,
            rec.kind,
            rec.plaintext,
            rec.cipherAlgorithm,
            rec.cipherProtocol,
            rec.cipherIvBase64,
            rec.ciphertextBase64,
            rec.cipherAad,
            rec.ratchetStep,
            rec.encryptionMode,
            rec.encryptionVersion,
            rec.keyEnvelopes,
            rec.deletedForEveryone,
            conv.senderKeyEpoch,
          ]);
          const cached = decryptedCache.get(rec.id);
          if (cached?.fingerprint === fingerprint) {
            const refreshed = mapMessageRecordToUi(rec, cached.message.plaintext, cached.message.encryptionState);
            return {
              ...cached.message,
              ...refreshed,
              plaintext: cached.message.plaintext,
              mediaAttachment: cached.message.mediaAttachment,
              replyTo: cached.message.replyTo,
              mediaLabel: cached.message.mediaLabel,
              mediaSizeKb: cached.message.mediaSizeKb,
              voiceDurationSec: cached.message.voiceDurationSec,
            };
          }
          const message = await decryptMessageRecord(rec, conv, safeUid, identityKey);
          if (generation === snapshotGeneration) {
            decryptedCache.set(rec.id, { fingerprint, message });
          }
          return message;
        }));
        if (generation !== snapshotGeneration) return;
        for (const messageId of decryptedCache.keys()) {
          if (!visibleMessageIds.has(messageId)) decryptedCache.delete(messageId);
        }
        latestMessages = decrypted;
        publishActiveMessages();
      } catch (error) {
        if (onError) onError(error);
        else handleFirestoreError(error, OperationType.LIST, path);
      }
    },
    (error) => {
      if (onError) onError(error);
      else handleFirestoreError(error, OperationType.LIST, path);
    }
  );
  return () => {
    snapshotGeneration += 1;
    if (expiryTimer) clearTimeout(expiryTimer);
    decryptedCache.clear();
    unsubscribe();
  };
}

async function deleteExpiredFirestoreMessage(conversationId: string, messageId: string): Promise<void> {
  const safeConversationId = sanitizeFirestoreId(conversationId, 'conversation');
  const safeMessageId = sanitizeFirestoreId(messageId, 'message');
  if (!safeConversationId || !safeMessageId) return;
  const messageRef = doc(db, 'conversations', safeConversationId, 'messages', safeMessageId);
  try {
    const messageSnapshot = await getDocFromServer(messageRef);
    if (!messageSnapshot.exists()) return;
    const expiresAt = messageSnapshot.data().expiresAt as { toMillis?: () => number } | undefined;
    if (!expiresAt?.toMillis || expiresAt.toMillis() > Date.now()) return;

    const chunksRef = collection(db, 'conversations', safeConversationId, 'messages', safeMessageId, 'attachmentChunks');
    const chunks = await getDocsFromServer(chunksRef);
    if (chunks.size > MAX_STORED_ATTACHMENT_CHUNK_COUNT) {
      console.warn('Expired message attachment has too many chunks to clean safely.');
      return;
    }
    const conversationRef = doc(db, 'conversations', safeConversationId);
    const conversationSnapshot = await getDocFromServer(conversationRef);
    const pinnedMessageIds = Array.isArray(conversationSnapshot.data()?.pinnedMessageIds)
      ? (conversationSnapshot.data()?.pinnedMessageIds as unknown[]).filter((id): id is string => typeof id === 'string')
      : [];
    for (let offset = 0; offset < chunks.docs.length; offset += ATTACHMENT_CHUNK_BATCH_SIZE) {
      await commitFirestoreBatchWithRetry(() => {
        const batch = writeBatch(db);
        chunks.docs
          .slice(offset, offset + ATTACHMENT_CHUNK_BATCH_SIZE)
          .forEach((chunk) => batch.delete(chunk.ref));
        return batch;
      });
    }
    await commitFirestoreBatchWithRetry(() => {
      const batch = writeBatch(db);
      batch.delete(messageRef);
      if (pinnedMessageIds.includes(safeMessageId)) {
        batch.update(conversationRef, {
          pinnedMessageIds: pinnedMessageIds.filter((id) => id !== safeMessageId),
          updatedAt: serverTimestamp(),
        });
      }
      return batch;
    });
  } catch (error) {
    console.warn(
      `Could not clean up expired message ${safeConversationId}/${safeMessageId}:`,
      error
    );
  }
}

export async function editFirestoreTextMessage(params: {
  uid: string;
  conversation: FirestoreConversationRecord;
  identityKey: PersistentIdentityKey;
  message: ChatMessage;
  plaintext: string;
}): Promise<void> {
  const safeUid = sanitizeFirestoreId(params.uid, 'user');
  const safeConversationId = sanitizeFirestoreId(params.conversation.id, 'conversation');
  const safeMessageId = sanitizeFirestoreId(params.message.id, 'message');
  const plaintext = clampStr(
    params.plaintext,
    BLUEPRINT_LIMITS.messagePlaintextMax,
    ''
  );
  if (!plaintext) throw new Error('Pesan tidak boleh kosong.');

  const messageRef = doc(
    db,
    'conversations',
    safeConversationId,
    'messages',
    safeMessageId
  );
  let snapshot;
  try {
    snapshot = await getDoc(messageRef);
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.GET,
      `conversations/${safeConversationId}/messages/${safeMessageId}`
    );
  }
  if (!snapshot.exists()) throw new Error('Pesan sudah tidak tersedia.');
  const existing = snapshot.data();
  if (existing.senderId !== safeUid) {
    throw new Error('Kamu hanya dapat mengedit pesan yang kamu kirim.');
  }
  if (existing.deletedForEveryone === true) {
    throw new Error('Pesan yang sudah dihapus tidak dapat diedit.');
  }
  if (existing.kind !== 'text' || existing.encryptionVersion !== 2) {
    throw new Error('Hanya pesan teks E2EE baru yang dapat diedit.');
  }
  const createdAtMs =
    typeof existing.createdAt?.toMillis === 'function'
      ? existing.createdAt.toMillis()
      : 0;
  if (!createdAtMs || Date.now() - createdAtMs > 15 * 60 * 1000) {
    throw new Error('Pesan hanya bisa diedit dalam 15 menit setelah dikirim.');
  }

  const currentParticipants = Array.isArray(existing.participantIds)
    ? existing.participantIds.map(String).sort()
    : [];
  const conversationParticipants = params.conversation.participantIds.slice().sort();
  if (
    currentParticipants.length === 0 ||
    currentParticipants.join('|') !== conversationParticipants.join('|')
  ) {
    throw new Error('Daftar anggota obrolan berubah; muat ulang sebelum mengedit pesan.');
  }

  const recipients = await loadE2eeRecipients({
    recipientUids: currentParticipants,
    ownerUid: safeUid,
    identityKey: params.identityKey,
    conversation: params.conversation,
  });
  const aad = `${safeConversationId}:message:${safeMessageId}:sender:${safeUid}:v2`;
  const encrypted = await encryptE2eePayloadForRecipients({
    plaintext: JSON.stringify({
      plaintext,
      voiceDurationSec: 0,
      mediaLabel: '',
      mediaSizeKb: 0,
      ...(params.message.replyTo
        ? {
            replyTo: {
              messageId: clampStr(params.message.replyTo.messageId, 180, ''),
              senderName: clampStr(params.message.replyTo.senderName, 80, 'Pengguna'),
              excerpt: clampStr(params.message.replyTo.excerpt, 220, ''),
            },
          }
        : {}),
    }),
    aad,
    recipients,
  });

  try {
    await updateDoc(messageRef, {
      keyEnvelopes: encrypted.keyEnvelopes,
      cipherAlgorithm: encrypted.cipherAlgorithm,
      cipherProtocol: encrypted.cipherProtocol,
      cipherIvBase64: encrypted.cipherIvBase64,
      ciphertextBase64: encrypted.ciphertextBase64,
      cipherAad: encrypted.cipherAad,
      edited: true,
      editedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `conversations/${safeConversationId}/messages/${safeMessageId}`
    );
  }
}

export async function deleteFirestoreMessageForEveryone(params: {
  uid: string;
  conversationId: string;
  messageId: string;
}): Promise<void> {
  const safeUid = sanitizeFirestoreId(params.uid, 'user');
  const safeConversationId = sanitizeFirestoreId(params.conversationId, 'conversation');
  const safeMessageId = sanitizeFirestoreId(params.messageId, 'message');
  const messageRef = doc(
    db,
    'conversations',
    safeConversationId,
    'messages',
    safeMessageId
  );
  const messagePath = `conversations/${safeConversationId}/messages/${safeMessageId}`;
  let snapshot;
  try {
    snapshot = await getDocFromServer(messageRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, messagePath);
  }
  if (!snapshot.exists()) throw new Error('Pesan sudah tidak tersedia.');
  const message = snapshot.data();
  if (message.senderId !== safeUid) {
    throw new Error('Kamu hanya dapat menghapus pesan yang kamu kirim.');
  }
  const alreadyDeleted = message.deletedForEveryone === true;
  if (!alreadyDeleted) {
    const createdAtMs =
      typeof message.createdAt?.toMillis === 'function'
        ? message.createdAt.toMillis()
        : 0;
    if (!createdAtMs || Date.now() - createdAtMs > 48 * 60 * 60 * 1000) {
      throw new Error('Pesan hanya bisa dihapus untuk semua orang dalam 48 jam setelah dikirim.');
    }
    if (message.encryptionVersion !== 2 || !Array.isArray(message.keyEnvelopes)) {
      throw new Error('Pesan lama ini belum mendukung penghapusan untuk semua orang.');
    }
  }

  const chunksRef = collection(
    db,
    'conversations',
    safeConversationId,
    'messages',
    safeMessageId,
    'attachmentChunks'
  );
  let chunkSnapshot;
  try {
    chunkSnapshot = await getDocsFromServer(chunksRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, `${messagePath}/attachmentChunks`);
  }
  if (chunkSnapshot.size > MAX_STORED_ATTACHMENT_CHUNK_COUNT) {
    throw new Error('Jumlah bagian lampiran tidak valid; pesan tidak diubah.');
  }

  const conversationRef = doc(db, 'conversations', safeConversationId);
  try {
    let pinnedMessageIds: string[] = [];
    if (!alreadyDeleted) {
      const conversationSnapshot = await getDocFromServer(conversationRef);
      pinnedMessageIds = Array.isArray(conversationSnapshot.data()?.pinnedMessageIds)
        ? (conversationSnapshot.data()?.pinnedMessageIds as unknown[]).filter(
            (id): id is string => typeof id === 'string'
          )
        : [];
    }

    const firstChunkPage = chunkSnapshot.docs.slice(0, ATTACHMENT_CHUNK_BATCH_SIZE);
    if (!alreadyDeleted || firstChunkPage.length > 0) {
      await commitFirestoreBatchWithRetry(() => {
        const firstBatch = writeBatch(db);
        if (!alreadyDeleted) {
          if (pinnedMessageIds.includes(safeMessageId)) {
            firstBatch.update(conversationRef, {
              pinnedMessageIds: pinnedMessageIds.filter((id) => id !== safeMessageId),
              updatedAt: serverTimestamp(),
            });
          }
          firstBatch.update(messageRef, {
            deletedForEveryone: true,
            plaintext: '',
            ciphertextBase64: '',
            cipherIvBase64: '',
            cipherAad: '',
            keyEnvelopes: [],
            mediaLabel: '',
            mediaSizeKb: 0,
            voiceDurationSec: 0,
            updatedAt: serverTimestamp(),
          });
        }
        firstChunkPage.forEach((chunk) => firstBatch.delete(chunk.ref));
        return firstBatch;
      });
    }

    for (let offset = firstChunkPage.length; offset < chunkSnapshot.docs.length; offset += ATTACHMENT_CHUNK_BATCH_SIZE) {
      await commitFirestoreBatchWithRetry(() => {
        const chunkBatch = writeBatch(db);
        chunkSnapshot.docs
          .slice(offset, offset + ATTACHMENT_CHUNK_BATCH_SIZE)
          .forEach((chunk) => chunkBatch.delete(chunk.ref));
        return chunkBatch;
      });
    }

    const leftoverChunks = await getDocsFromServer(chunksRef);
    for (let offset = 0; offset < leftoverChunks.docs.length; offset += ATTACHMENT_CHUNK_BATCH_SIZE) {
      await commitFirestoreBatchWithRetry(() => {
        const chunkBatch = writeBatch(db);
        leftoverChunks.docs
          .slice(offset, offset + ATTACHMENT_CHUNK_BATCH_SIZE)
          .forEach((chunk) => chunkBatch.delete(chunk.ref));
        return chunkBatch;
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, messagePath);
  }
}

export function subscribeUserDevices(
  uid: string,
  onChange: (devices: PairedDevice[]) => void
): Unsubscribe {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const path = `users/${safeUid}/devices`;
  const q = query(collection(db, 'users', safeUid, 'devices'), where('ownerUid', '==', safeUid));
  return onSnapshot(
    q,
    (snapshot) => {
      const devices: PairedDevice[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          deviceId: String(data.deviceId ?? d.id),
          deviceIndex: Number(data.deviceIndex ?? 0),
          name: String(data.name ?? 'Perangkat'),
          platform: (data.platform as PairedDevice['platform']) ?? 'Web',
          isPrimary: Boolean(data.isPrimary),
          online: Boolean(data.online),
          lastActive: data.online ? 'Aktif sekarang' : 'Terakhir aktif',
          advSignatureShort: String(data.advSignatureShort ?? 'adv-e2ee'),
        };
      });
      devices.sort((a, b) => a.deviceIndex - b.deviceIndex);
      onChange(devices);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

export function subscribeUserMutedConversations(
  uid: string,
  onChange: (conversationIds: string[]) => void
): Unsubscribe {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const path = `users/${safeUid}/mutedConversations`;
  const mutedQuery = query(
    collection(db, 'users', safeUid, 'mutedConversations'),
    where('ownerUid', '==', safeUid)
  );
  return onSnapshot(
    mutedQuery,
    (snapshot) => onChange(snapshot.docs.map((item) => item.id)),
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export type FirestoreConversationPreference = {
  pinned: boolean;
  archived: boolean;
  markedUnread: boolean;
  starredMessageIds: string[];
  hiddenMessageIds: string[];
  clearedAtMs?: number;
  deletedAtMs?: number;
};

export function subscribeUserConversationPreferences(
  uid: string,
  onChange: (preferences: Record<string, FirestoreConversationPreference>) => void
): Unsubscribe {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const path = `users/${safeUid}/conversationPreferences`;
  const preferencesQuery = query(
    collection(db, 'users', safeUid, 'conversationPreferences'),
    where('ownerUid', '==', safeUid)
  );
  return onSnapshot(
    preferencesQuery,
    (snapshot) => {
      const preferences = Object.fromEntries(
        snapshot.docs.map((item) => {
          const data = item.data();
          return [
            item.id,
            {
              pinned: Boolean(data.pinned),
              archived: Boolean(data.archived),
              markedUnread: Boolean(data.markedUnread),
              starredMessageIds: Array.isArray(data.starredMessageIds)
                ? Array.from(new Set(data.starredMessageIds.filter((id): id is string => typeof id === 'string'))).slice(0, 500)
                : [],
              hiddenMessageIds: Array.isArray(data.hiddenMessageIds)
                ? Array.from(new Set(data.hiddenMessageIds.filter((id): id is string => typeof id === 'string'))).slice(0, 2000)
                : [],
              ...(Number.isSafeInteger(data.clearedAtMs) && data.clearedAtMs >= 0
                ? { clearedAtMs: data.clearedAtMs as number }
                : {}),
              ...(Number.isSafeInteger(data.deletedAtMs) && data.deletedAtMs >= 0
                ? { deletedAtMs: data.deletedAtMs as number }
                : {}),
            },
          ];
        })
      );
      onChange(preferences);
    },
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export async function setFirestoreConversationPreference(
  uid: string,
  conversationId: string,
  preference: FirestoreConversationPreference
): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const safeConversationId = sanitizeFirestoreId(conversationId, 'conversation');
  const preferenceRef = doc(db, 'users', safeUid, 'conversationPreferences', safeConversationId);
  try {
    await setDoc(preferenceRef, {
      ownerUid: safeUid,
      conversationId: safeConversationId,
      pinned: Boolean(preference.pinned),
      archived: Boolean(preference.archived),
      markedUnread: Boolean(preference.markedUnread),
      starredMessageIds: Array.from(new Set(preference.starredMessageIds.filter(Boolean))).slice(0, 500),
      hiddenMessageIds: Array.from(new Set(preference.hiddenMessageIds.filter(Boolean))).slice(0, 2000),
      ...(Number.isSafeInteger(preference.clearedAtMs) && (preference.clearedAtMs ?? -1) >= 0
        ? { clearedAtMs: preference.clearedAtMs }
        : {}),
      ...(Number.isSafeInteger(preference.deletedAtMs) && (preference.deletedAtMs ?? -1) >= 0
        ? { deletedAtMs: preference.deletedAtMs }
        : {}),
      updatedAt: serverTimestamp(),
    }, { merge: true });
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.WRITE,
      `users/${safeUid}/conversationPreferences/${safeConversationId}`
    );
  }
}

export async function setFirestoreConversationMuted(
  uid: string,
  conversationId: string,
  muted: boolean
): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const safeConversationId = sanitizeFirestoreId(conversationId, 'conversation');
  const muteRef = doc(db, 'users', safeUid, 'mutedConversations', safeConversationId);
  try {
    if (muted) {
      await setDoc(muteRef, {
        ownerUid: safeUid,
        conversationId: safeConversationId,
        mutedAt: serverTimestamp(),
      });
    } else {
      await deleteDoc(muteRef);
    }
  } catch (error) {
    handleFirestoreError(
      error,
      muted ? OperationType.WRITE : OperationType.DELETE,
      `users/${safeUid}/mutedConversations/${safeConversationId}`
    );
  }
}

export async function removeUserDevice(uid: string, deviceId: string): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const safeDevId = sanitizeFirestoreId(deviceId, '');
  if (!safeDevId) return;
  try {
    await deleteDoc(doc(db, 'users', safeUid, 'devices', safeDevId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/${safeUid}/devices/${safeDevId}`);
  }
}

export function subscribeUserStatuses(
  uid: string,
  identityKey: PersistentIdentityKey,
  onChange: (statuses: StatusUpdate[]) => void
): Unsubscribe {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const q = query(collection(db, 'statuses'), where('visibleToUids', 'array-contains', safeUid));
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let latestStatuses: Array<{ expiresAtMs: number; status: StatusUpdate }> = [];
  const publishActiveStatuses = () => {
    if (expiryTimer) clearTimeout(expiryTimer);
    const now = Date.now();
    const active = latestStatuses.filter((item) => item.expiresAtMs > now);
    onChange(active.map((item) => item.status));
    const nextExpiry = active.reduce<number | null>(
      (nearest, item) => nearest === null || item.expiresAtMs < nearest ? item.expiresAtMs : nearest,
      null
    );
    if (nextExpiry !== null) {
      expiryTimer = setTimeout(publishActiveStatuses, Math.max(0, nextExpiry - Date.now() + 25));
    }
  };
  const unsubscribe = onSnapshot(
    q,
    async (snapshot) => {
      const items = await Promise.all(snapshot.docs.map(async (d) => {
        const data = d.data();
        const createdAtMs = typeof data.createdAt?.toMillis === 'function' ? data.createdAt.toMillis() : 0;
        const expiresAtMs = typeof data.expiresAt?.toMillis === 'function'
          ? data.expiresAt.toMillis()
          : createdAtMs + 24 * 60 * 60 * 1000;
        if (expiresAtMs <= Date.now()) {
          if (String(data.authorId ?? '') === safeUid) void deleteFirestoreStatus(d.id);
          return null;
        }
        const viewerUids = Array.isArray(data.viewerUids) ? data.viewerUids.map(String) : [];
        const viewerNames = Array.isArray(data.viewerNames) ? data.viewerNames.map(String) : [];
        const createdAt = data.createdAt as { toDate?: () => Date } | undefined;
        const createdLabel = createdAt?.toDate
          ? createdAt.toDate().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false })
          : 'Baru saja';
        const encryptionVersion = data.encryptionVersion === 2 ? 2 : 1;
        const keyEnvelopes = Array.isArray(data.keyEnvelopes)
          ? (data.keyEnvelopes as WrappedContentKey[])
          : [];
        let text = String(data.text ?? '');
        let captionTag = String(data.captionTag ?? '') || undefined;
        let encryptionState: StatusUpdate['encryptionState'] = 'legacy';
        if (encryptionVersion === 2) {
          try {
            const decoded = await decryptE2eePayloadForRecipient({
              payload: {
                encryptionVersion: 2,
                cipherAlgorithm: 'AES-256-GCM',
                cipherProtocol: 'ECDH-ES+A256GCM',
                cipherIvBase64: String(data.cipherIvBase64 ?? ''),
                ciphertextBase64: String(data.ciphertextBase64 ?? ''),
                cipherAad: String(data.cipherAad ?? ''),
                keyEnvelopes,
              },
              recipientUid: safeUid,
              identityPrivateKey: identityKey.keyPair.privateKey,
            });
            const content = JSON.parse(decoded) as { text?: unknown; captionTag?: unknown };
            if (typeof content.text !== 'string') {
              throw new Error('Konten status E2EE tidak valid.');
            }
            text = content.text;
            captionTag = typeof content.captionTag === 'string' ? content.captionTag : undefined;
            encryptionState = 'encrypted';
          } catch {
            text = '';
            captionTag = undefined;
            encryptionState = 'unavailable';
          }
        }
        return {
          createdMs: createdAtMs,
          expiresAtMs,
          status: {
            id: String(data.id ?? d.id),
            authorId: String(data.authorId ?? ''),
            authorName: String(data.authorName ?? 'Pengguna'),
            authorInitials: String(data.authorInitials ?? 'HN'),
            text,
            captionTag,
            encryptionVersion,
            encryptionState,
            theme: isValidStatusThemeValue(String(data.theme ?? '')) ? (data.theme as StatusTheme) : 'navy',
            audience: isValidStatusAudienceValue(String(data.audience ?? ''))
              ? (data.audience as StatusAudience)
              : 'all-contacts',
            createdAt: createdLabel,
            expiresAtMs,
            expiresInLabel: `${Math.max(1, Math.ceil((expiresAtMs - Date.now()) / (60 * 60 * 1000)))} jam tersisa`,
            viewedByMe: viewerUids.includes(safeUid) || String(data.authorId) === safeUid,
            viewerNames,
            reactions: [
              { label: 'Setuju', count: 0 },
              { label: 'Mantap', count: 0 },
              { label: 'Siap', count: 0 },
            ],
          } satisfies StatusUpdate,
        };
      }));
      latestStatuses = items
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((a, b) => b.createdMs - a.createdMs);
      publishActiveStatuses();
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, 'statuses');
    }
  );
  return () => {
    if (expiryTimer) clearTimeout(expiryTimer);
    unsubscribe();
  };
}

export async function createFirestoreStatus(params: {
  authorUid: string;
  authorName: string;
  text: string;
  theme: StatusTheme;
  audience: StatusAudience;
  captionTag?: string;
  identityKey: PersistentIdentityKey;
  conversations: FirestoreConversationRecord[];
  contactUids?: string[];
}): Promise<string> {
  const safeUid = sanitizeFirestoreId(params.authorUid, 'user');
  const statusId = `st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const expiresAt = Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000);
  const cleanName = clampStr(params.authorName, BLUEPRINT_LIMITS.displayNameMax, 'Pengguna Handrawina');
  const audience = isValidStatusAudienceValue(params.audience)
    ? params.audience
    : 'all-contacts';
  const visibleToUids = buildVisibleUidsForStatus(
    safeUid,
    params.conversations,
    params.contactUids ?? [],
    audience
  );
  const recipients = await loadE2eeRecipients({
    recipientUids: visibleToUids,
    ownerUid: safeUid,
    identityKey: params.identityKey,
  });
  const encrypted = await encryptE2eePayloadForRecipients({
    plaintext: JSON.stringify({
      text: clampStr(params.text, BLUEPRINT_LIMITS.statusTextMax, ''),
      captionTag: clampStr(params.captionTag, BLUEPRINT_LIMITS.captionTagMax, ''),
    }),
    aad: `${statusId}:status:${safeUid}:v2`,
    recipients,
  });

  try {
    await setDoc(doc(db, 'statuses', statusId), {
      id: statusId,
      authorId: safeUid,
      authorName: cleanName,
      authorInitials: deriveInitials(cleanName),
      text: '',
      captionTag: '',
      encryptionVersion: 2,
      keyEnvelopes: encrypted.keyEnvelopes,
      cipherAlgorithm: encrypted.cipherAlgorithm,
      cipherProtocol: encrypted.cipherProtocol,
      cipherIvBase64: encrypted.cipherIvBase64,
      ciphertextBase64: encrypted.ciphertextBase64,
      cipherAad: encrypted.cipherAad,
      theme: isValidStatusThemeValue(params.theme) ? params.theme : 'navy',
      audience,
      visibleToUids,
      viewerUids: [],
      viewerNames: [],
      expiresAt,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `statuses/${statusId}`);
  }
  return statusId;
}

export async function markFirestoreStatusViewed(
  statusId: string,
  viewerUid: string,
  viewerName: string
): Promise<void> {
  const safeId = sanitizeFirestoreId(statusId, '');
  const safeUid = sanitizeFirestoreId(viewerUid, 'user');
  if (!safeId) return;
  const ref = doc(db, 'statuses', safeId);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) return;
    const data = snap.data();
    const viewerUids = Array.isArray(data.viewerUids) ? data.viewerUids.map(String) : [];
    const viewerNames = Array.isArray(data.viewerNames) ? data.viewerNames.map(String) : [];
    if (viewerUids.includes(safeUid) || viewerUids.length >= BLUEPRINT_LIMITS.maxStatusAudience) return;
    await updateDoc(ref, {
      viewerUids: [...viewerUids, safeUid],
      viewerNames: [...viewerNames, clampStr(viewerName, 80, 'Pengguna')],
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `statuses/${safeId}`);
  }
}

export async function deleteFirestoreStatus(statusId: string): Promise<void> {
  const safeId = sanitizeFirestoreId(statusId, '');
  if (!safeId) return;
  try {
    await deleteDoc(doc(db, 'statuses', safeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `statuses/${safeId}`);
  }
}

export function subscribeUserCallLogs(
  uid: string,
  onChange: (calls: CallRecord[]) => void
): Unsubscribe {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const q = query(collection(db, 'users', safeUid, 'callLogs'), where('ownerUid', '==', safeUid));
  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs.map((d) => {
        const data = d.data();
        const createdAt = data.createdAt as { toMillis?: () => number } | undefined;
        return {
          createdMs: createdAt?.toMillis ? createdAt.toMillis() : 0,
          rec: {
            id: String(data.id ?? d.id),
            conversationId: String(data.conversationId ?? ''),
            peerName: String(data.peerName ?? 'Rekan'),
            mode: (data.mode as 'audio' | 'video') ?? 'video',
            topology: (data.topology as CallRecord['topology']) ?? 'P2P-DTLS-SRTP',
            participants: Array.isArray(data.participants) ? data.participants.map(String) : [],
            startedAt: String(data.startedAtLabel ?? 'Baru saja'),
            durationSec: Number(data.durationSec ?? 0),
            direction: (data.direction as 'outgoing' | 'incoming') ?? 'outgoing',
            outcome: (data.outcome as CallRecord['outcome']) ??
              (Number(data.durationSec ?? 0) > 0 ? 'completed' : 'missed'),
          } satisfies CallRecord,
        };
      });
      items.sort((a, b) => b.createdMs - a.createdMs);
      onChange(items.map((x) => x.rec));
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, `users/${safeUid}/callLogs`);
    }
  );
}

export async function logFirestoreCall(
  uid: string,
  params: Omit<CallRecord, 'id' | 'startedAt'>
): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const callId = `call_${Date.now().toString(36)}`;
  const startedAtLabel = new Date().toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  try {
    await setDoc(doc(db, 'users', safeUid, 'callLogs', callId), {
      id: callId,
      ownerUid: safeUid,
      conversationId: clampStr(params.conversationId, 128, 'room'),
      peerName: clampStr(params.peerName, 80, 'Rekan Handrawina'),
      mode: params.mode,
      topology: params.topology,
      participants: params.participants.slice(0, 10).map((p) => clampStr(p, 80, 'Peserta')),
      startedAtLabel,
      durationSec: Math.max(0, Math.min(86400, Math.round(params.durationSec))),
      direction: params.direction,
      outcome: params.outcome ?? (params.durationSec > 0 ? 'completed' : 'missed'),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `users/${safeUid}/callLogs/${callId}`);
  }
}

export async function deleteFirestoreCallLog(uid: string, callId: string): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const safeCallId = sanitizeFirestoreId(callId, 'call');
  if (!safeUid || !safeCallId) throw new Error('ID riwayat panggilan tidak valid.');
  try {
    await deleteDoc(doc(db, 'users', safeUid, 'callLogs', safeCallId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/${safeUid}/callLogs/${safeCallId}`);
  }
}

export async function clearFirestoreCallHistory(uid: string): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  if (!safeUid) throw new Error('ID akun tidak valid.');
  const callLogsRef = collection(db, 'users', safeUid, 'callLogs');
  const deletePageSize = 400;
  try {
    while (true) {
      const page = await getDocs(
        query(callLogsRef, where('ownerUid', '==', safeUid), limit(deletePageSize))
      );
      if (page.empty) return;
      await commitFirestoreBatchWithRetry(() => {
        const batch = writeBatch(db);
        page.docs.forEach((callLog) => batch.delete(callLog.ref));
        return batch;
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/${safeUid}/callLogs`);
  }
}

// =========================================================================
// WhatsApp-Style Phone Directory Lookup & Personal Saved Contacts Book
// =========================================================================

/**
 * Performs a single-document exact phone lookup on /phoneDirectory/{phoneKey}.
 * Listing/scraping is strictly forbidden by Firestore rules.
 */
export async function lookupPhoneDirectory(
  phoneInput: string,
  countryCode = '+62'
): Promise<
  | { ok: true; found: true; entry: PhoneDirectoryRecord }
  | { ok: true; found: false; normalizedFormatted: string; phoneKey: string }
  | { ok: false; error: string }
> {
  const norm = normalizePhoneForAuth(phoneInput, countryCode);
  if (!norm.ok) {
    return { ok: false, error: norm.error };
  }

  const ref = doc(db, 'phoneDirectory', norm.identity.phoneKey);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      return {
        ok: true,
        found: false,
        normalizedFormatted: norm.identity.formatted,
        phoneKey: norm.identity.phoneKey,
      };
    }
    const d = snap.data();
    return {
      ok: true,
      found: true,
      entry: {
        phoneKey: String(d.phoneKey ?? norm.identity.phoneKey),
        phoneNumber: String(d.phoneNumber ?? norm.identity.formatted),
        uid: String(d.uid ?? ''),
        displayName: String(d.displayName ?? 'Pengguna Handrawina'),
        initials: String(d.initials ?? 'HN'),
        aboutText: String(d.aboutText ?? ''),
        fingerprintHex: String(d.fingerprintHex ?? '0000000000000000'),
        publicKeyJwkX: String(d.publicKeyJwkX ?? ''),
        publicKeyJwkY: String(d.publicKeyJwkY ?? ''),
        online: Boolean(d.online ?? true),
      },
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `phoneDirectory/${norm.identity.phoneKey}`);
  }
}

/**
 * Subscribes to the user's personal WhatsApp-style saved contacts (/users/{uid}/contacts).
 */
export function subscribeUserContacts(
  uid: string,
  onChange: (contacts: SavedContactRecord[]) => void
): Unsubscribe {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const path = `users/${safeUid}/contacts`;
  const q = query(collection(db, 'users', safeUid, 'contacts'), where('ownerUid', '==', safeUid));
  return onSnapshot(
    q,
    (snapshot) => {
      const items: SavedContactRecord[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          contactUid: String(data.contactUid ?? d.id),
          ownerUid: String(data.ownerUid ?? safeUid),
          contactName: String(data.contactName ?? data.profileName ?? 'Kontak'),
          profileName: String(data.profileName ?? data.contactName ?? 'Pengguna'),
          phoneNumber: String(data.phoneNumber ?? ''),
          phoneKey: String(data.phoneKey ?? ''),
          initials: String(data.initials ?? deriveInitials(String(data.contactName ?? 'HN'))),
          aboutText: String(data.aboutText ?? ''),
          fingerprintHex: String(data.fingerprintHex ?? '0000000000000000'),
          publicKeyJwkX: String(data.publicKeyJwkX ?? ''),
          publicKeyJwkY: String(data.publicKeyJwkY ?? ''),
        };
      });
      items.sort((a, b) => a.contactName.localeCompare(b.contactName, 'id-ID'));
      onChange(items);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

export function subscribeUserBlockedUsers(
  uid: string,
  onChange: (blockedUids: string[]) => void
): Unsubscribe {
  const safeUid = sanitizeFirestoreId(uid, 'user');
  const path = `users/${safeUid}/blockedUsers`;
  const blockedQuery = query(
    collection(db, 'users', safeUid, 'blockedUsers'),
    where('ownerUid', '==', safeUid)
  );
  return onSnapshot(
    blockedQuery,
    (snapshot) => onChange(snapshot.docs.map((item) => item.id)),
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export async function setFirestoreUserBlocked(
  ownerUid: string,
  blockedUid: string,
  blocked: boolean
): Promise<void> {
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'user');
  const safeBlockedUid = sanitizeFirestoreId(blockedUid, 'user');
  if (!safeOwnerUid || !safeBlockedUid || safeOwnerUid === safeBlockedUid) {
    throw new Error('Kontak yang dipilih tidak valid untuk diblokir.');
  }
  const blockedRef = doc(db, 'users', safeOwnerUid, 'blockedUsers', safeBlockedUid);
  try {
    if (blocked) {
      await setDoc(blockedRef, {
        ownerUid: safeOwnerUid,
        blockedUid: safeBlockedUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await deleteDoc(blockedRef);
    }
  } catch (error) {
    handleFirestoreError(
      error,
      blocked ? OperationType.WRITE : OperationType.DELETE,
      `users/${safeOwnerUid}/blockedUsers/${safeBlockedUid}`
    );
  }
}

/**
 * Saves or updates a peer in /users/{ownerUid}/contacts/{contactUid} (e.g. from "Simpan ke Kontak" banner).
 */
export async function saveUserContactOnly(params: {
  ownerUid: string;
  contactUid: string;
  contactName: string;
  profileName: string;
  phoneNumber: string;
  phoneKey: string;
  aboutText?: string;
  fingerprintHex: string;
  publicKeyJwkX: string;
  publicKeyJwkY: string;
}): Promise<void> {
  const ownerUid = sanitizeFirestoreId(params.ownerUid, 'user');
  const contactUid = sanitizeFirestoreId(params.contactUid, 'peer');
  const cleanContactName = clampStr(params.contactName, BLUEPRINT_LIMITS.displayNameMax, 'Kontak Baru');
  const cleanProfileName = clampStr(params.profileName, BLUEPRINT_LIMITS.displayNameMax, cleanContactName);
  const requestedPhoneKey = params.phoneKey.replace(/\D/g, '').slice(0, 15);
  if (requestedPhoneKey && requestedPhoneKey.length < 8) {
    throw new Error('Format nomor telepon kontak tidak valid.');
  }

  const ref = doc(db, 'users', ownerUid, 'contacts', contactUid);
  const path = `users/${ownerUid}/contacts/${contactUid}`;
  const existing = await getDoc(ref).catch((error: unknown) => {
    handleFirestoreError(error, OperationType.GET, path);
  });
  const existingData = existing.exists() ? existing.data() : {};
  const cleanPhoneKey = requestedPhoneKey || String(existingData.phoneKey ?? '');
  const cleanPhoneNumber =
    clampStr(params.phoneNumber, BLUEPRINT_LIMITS.phoneMax, '') ||
    String(existingData.phoneNumber ?? (cleanPhoneKey ? `+${cleanPhoneKey}` : ''));

  if (existing.exists()) {
    try {
      await updateDoc(ref, {
        contactName: cleanContactName,
        profileName: cleanProfileName,
        phoneNumber: cleanPhoneNumber,
        phoneKey: cleanPhoneKey,
        initials: deriveInitials(cleanContactName),
        aboutText: clampStr(params.aboutText, BLUEPRINT_LIMITS.aboutMax, ''),
        fingerprintHex: clampStr(params.fingerprintHex, 64, '0000000000000000'),
        publicKeyJwkX: clampStr(params.publicKeyJwkX, 128, ''),
        publicKeyJwkY: clampStr(params.publicKeyJwkY, 128, ''),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  } else {
    try {
      await setDoc(ref, {
        contactUid,
        ownerUid,
        contactName: cleanContactName,
        profileName: cleanProfileName,
        phoneNumber: cleanPhoneNumber,
        phoneKey: cleanPhoneKey,
        initials: deriveInitials(cleanContactName),
        aboutText: clampStr(params.aboutText, BLUEPRINT_LIMITS.aboutMax, ''),
        fingerprintHex: clampStr(params.fingerprintHex, 64, '0000000000000000'),
        publicKeyJwkX: clampStr(params.publicKeyJwkX, 128, ''),
        publicKeyJwkY: clampStr(params.publicKeyJwkY, 128, ''),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  }
}

export async function saveUserDirectoryContact(
  ownerUid: string,
  profile: UserDirectoryProfile
): Promise<void> {
  const safeOwner = sanitizeFirestoreId(ownerUid, 'user');
  const safeContact = sanitizeFirestoreId(profile.uid, 'peer');
  if (safeOwner === safeContact) {
    throw new Error('Anda tidak dapat menambahkan akun sendiri.');
  }

  const profileSnap = await getDoc(doc(db, 'publicProfiles', safeContact)).catch(
    (error: unknown) => {
      handleFirestoreError(error, OperationType.GET, `publicProfiles/${safeContact}`);
    }
  );
  if (!profileSnap.exists() || profileSnap.data().uid !== safeContact) {
    throw new Error('Profil publik pengguna tidak ditemukan.');
  }
  const publicProfile = profileSnap.data();
  const displayName = clampStr(
    String(publicProfile.displayName ?? profile.displayName),
    BLUEPRINT_LIMITS.displayNameMax,
    profile.displayName
  );

  await saveUserContactOnly({
    ownerUid: safeOwner,
    contactUid: safeContact,
    contactName: displayName,
    profileName: displayName,
    phoneNumber: '',
    phoneKey: '',
    aboutText: '',
    fingerprintHex: String(publicProfile.fingerprintHex ?? '0000000000000000'),
    publicKeyJwkX: String(publicProfile.publicKeyJwkX ?? ''),
    publicKeyJwkY: String(publicProfile.publicKeyJwkY ?? ''),
  });
}

export async function getCurrentContactKeyFingerprint(contactUid: string): Promise<string> {
  const safeContact = sanitizeFirestoreId(contactUid, 'peer');
  const profileRef = doc(db, 'publicProfiles', safeContact);
  try {
    const profileSnap = await getDoc(profileRef);
    const profile = profileSnap.data();
    const fingerprint = String(profile?.fingerprintHex ?? '');
    if (
      !profileSnap.exists() ||
      profile?.uid !== safeContact ||
      !profile?.publicKeyJwkX ||
      !profile?.publicKeyJwkY ||
      !/^[0-9a-f]{16,64}$/i.test(fingerprint)
    ) {
      throw new Error('Profil belum memiliki kunci E2EE yang valid.');
    }
    return fingerprint;
  } catch (error) {
    if (error instanceof Error && error.message === 'Profil belum memiliki kunci E2EE yang valid.') {
      throw error;
    }
    handleFirestoreError(error, OperationType.GET, `publicProfiles/${safeContact}`);
  }
}

export async function refreshSavedContactPublicKey(
  ownerUid: string,
  contactUid: string,
  expectedFingerprint: string
): Promise<void> {
  const safeOwner = sanitizeFirestoreId(ownerUid, 'user');
  const safeContact = sanitizeFirestoreId(contactUid, 'peer');
  if (!/^[0-9a-f]{16,64}$/i.test(expectedFingerprint)) {
    throw new Error('Sidik jari kunci baru tidak valid.');
  }
  const contactRef = doc(db, 'users', safeOwner, 'contacts', safeContact);
  const profileRef = doc(db, 'publicProfiles', safeContact);
  try {
    await runTransaction(db, async (transaction) => {
      const [contactSnap, profileSnap] = await Promise.all([
        transaction.get(contactRef),
        transaction.get(profileRef),
      ]);
      const profile = profileSnap.data();
      const fingerprint = String(profile?.fingerprintHex ?? '');
      const publicKeyJwkX = String(profile?.publicKeyJwkX ?? '');
      const publicKeyJwkY = String(profile?.publicKeyJwkY ?? '');
      if (!contactSnap.exists()) {
        throw new Error('Kontak tidak ditemukan; muat ulang daftar kontak.');
      }
      if (
        !profileSnap.exists() ||
        profile?.uid !== safeContact ||
        fingerprint !== expectedFingerprint ||
        !publicKeyJwkX ||
        !publicKeyJwkY
      ) {
        throw new Error('Kunci kontak berubah saat verifikasi. Periksa sidik jari terbaru lalu coba lagi.');
      }
      transaction.update(contactRef, {
        fingerprintHex: fingerprint,
        publicKeyJwkX,
        publicKeyJwkY,
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === 'Kontak tidak ditemukan; muat ulang daftar kontak.' ||
        error.message === 'Kunci kontak berubah saat verifikasi. Periksa sidik jari terbaru lalu coba lagi.')
    ) {
      throw error;
    }
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `users/${safeOwner}/contacts/${safeContact}`
    );
  }
}

export async function deleteUserContact(ownerUid: string, contactUid: string): Promise<void> {
  const safeOwner = sanitizeFirestoreId(ownerUid, 'user');
  const safeContact = sanitizeFirestoreId(contactUid, '');
  if (!safeContact) return;
  try {
    await deleteDoc(doc(db, 'users', safeOwner, 'contacts', safeContact));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/${safeOwner}/contacts/${safeContact}`);
  }
}

/**
 * WhatsApp-style "Simpan Kontak & Mulai Chat":
 * 1. Saves the peer into the user's personal /users/{uid}/contacts/{peerUid}
 * 2. Creates or refreshes the deterministic E2EE direct conversation /conversations/dm_{uidA}_{uidB}
 *    including both users' formatted phone numbers so the recipient immediately sees who messaged them.
 */
export async function saveContactAndStartDirectChat(params: {
  ownerUid: string;
  ownerName: string;
  ownerPhone: string;
  ownerIdentityKey: PersistentIdentityKey;
  peer: PhoneDirectoryRecord;
  contactName: string;
  existingConversationIds: string[];
}): Promise<{ conversationId: string }> {
  const ownerUid = sanitizeFirestoreId(params.ownerUid, 'user');
  const peerUid = sanitizeFirestoreId(params.peer.uid, 'peer');
  if (ownerUid === peerUid) {
    throw new Error('Ini adalah nomor telepon akun Anda sendiri.');
  }

  // 1. Save contact in personal contact book
  await saveUserContactOnly({
    ownerUid,
    contactUid: peerUid,
    contactName: params.contactName,
    profileName: params.peer.displayName,
    phoneNumber: params.peer.phoneNumber,
    phoneKey: params.peer.phoneKey,
    aboutText: params.peer.aboutText,
    fingerprintHex: params.peer.fingerprintHex,
    publicKeyJwkX: params.peer.publicKeyJwkX,
    publicKeyJwkY: params.peer.publicKeyJwkY,
  });

  // 2. Ensure deterministic direct E2EE conversation exists between both accounts
  const convId = buildDirectConversationId(ownerUid, peerUid);
  const convRef = doc(db, 'conversations', convId);
  const cleanOwnerName = clampStr(params.ownerName, BLUEPRINT_LIMITS.displayNameMax, 'Pengguna Handrawina');
  const cleanOwnerPhone = clampStr(params.ownerPhone, BLUEPRINT_LIMITS.phoneMax, '');
  const cleanPeerName = clampStr(params.peer.displayName, BLUEPRINT_LIMITS.displayNameMax, 'Kontak Handrawina');
  const cleanPeerPhone = clampStr(params.peer.phoneNumber, BLUEPRINT_LIMITS.phoneMax, '');

  const alreadyExists = params.existingConversationIds.includes(convId);
  try {
    if (alreadyExists) {
      const existingSnap = await getDoc(convRef);
      if (existingSnap.exists()) {
        const cur = existingSnap.data();
        const iAmUserA = cur.userAUid === ownerUid;
        await updateDoc(convRef, {
          userAName: iAmUserA ? cleanOwnerName : cleanPeerName,
          userAInitials: deriveInitials(iAmUserA ? cleanOwnerName : cleanPeerName),
          userAPhone: iAmUserA ? cleanOwnerPhone : cleanPeerPhone,
          userAFingerprint: iAmUserA
            ? params.ownerIdentityKey.fingerprintHex
            : clampStr(params.peer.fingerprintHex, 64, '0000000000000000'),
          userAPublicKeyX: iAmUserA
            ? clampStr(params.ownerIdentityKey.publicKeyJwk.x, 128, '')
            : clampStr(params.peer.publicKeyJwkX, 128, ''),
          userAPublicKeyY: iAmUserA
            ? clampStr(params.ownerIdentityKey.publicKeyJwk.y, 128, '')
            : clampStr(params.peer.publicKeyJwkY, 128, ''),
          userBName: iAmUserA ? cleanPeerName : cleanOwnerName,
          userBInitials: deriveInitials(iAmUserA ? cleanPeerName : cleanOwnerName),
          userBPhone: iAmUserA ? cleanPeerPhone : cleanOwnerPhone,
          userBFingerprint: iAmUserA
            ? clampStr(params.peer.fingerprintHex, 64, '0000000000000000')
            : params.ownerIdentityKey.fingerprintHex,
          userBPublicKeyX: iAmUserA
            ? clampStr(params.peer.publicKeyJwkX, 128, '')
            : clampStr(params.ownerIdentityKey.publicKeyJwk.x, 128, ''),
          userBPublicKeyY: iAmUserA
            ? clampStr(params.peer.publicKeyJwkY, 128, '')
            : clampStr(params.ownerIdentityKey.publicKeyJwk.y, 128, ''),
          updatedAt: serverTimestamp(),
        });
        return { conversationId: convId };
      }
    }

    await setDoc(convRef, {
      id: convId,
      kind: 'direct',
      name: cleanPeerName,
      handle: cleanPeerPhone || 'Obrolan E2EE Handrawina',
      initials: deriveInitials(cleanPeerName),
      creatorUid: ownerUid,
      participantIds: [ownerUid, peerUid],
      userAUid: ownerUid,
      userAName: cleanOwnerName,
      userAInitials: deriveInitials(cleanOwnerName),
      userAPhone: cleanOwnerPhone,
      userAFingerprint: params.ownerIdentityKey.fingerprintHex,
      userAPublicKeyX: clampStr(params.ownerIdentityKey.publicKeyJwk.x, 128, ''),
      userAPublicKeyY: clampStr(params.ownerIdentityKey.publicKeyJwk.y, 128, ''),
      userBUid: peerUid,
      userBName: cleanPeerName,
      userBInitials: deriveInitials(cleanPeerName),
      userBPhone: cleanPeerPhone,
      userBFingerprint: clampStr(params.peer.fingerprintHex, 64, '0000000000000000'),
      userBPublicKeyX: clampStr(params.peer.publicKeyJwkX, 128, ''),
      userBPublicKeyY: clampStr(params.peer.publicKeyJwkY, 128, ''),
      senderKeyEpoch: 1,
      lastMessageText: `Obrolan terenkripsi dimulai dengan ${cleanPeerName}`,
      lastMessageSenderUid: ownerUid,
      lastMessageAt: serverTimestamp(),
      lastActiveText: 'Baru saja',
      typingUid: '',
      typingName: '',
      typingExpiresAtMs: 0,
      pinnedMessageIds: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `conversations/${convId}`);
  }

  return { conversationId: convId };
}

