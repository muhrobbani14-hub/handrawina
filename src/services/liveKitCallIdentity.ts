import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import type { SavedContactRecord } from '../utils/phoneAuthAndContacts';

export async function loadVerifiedCallPublicKey(
  peerUid: string,
  contacts: SavedContactRecord[]
): Promise<JsonWebKey> {
  const savedContact = contacts.find((contact) => contact.contactUid === peerUid);
  const snapshot = await getDoc(doc(db, 'publicProfiles', peerUid));
  const profile = snapshot.data();
  const x = typeof profile?.publicKeyJwkX === 'string' ? profile.publicKeyJwkX : '';
  const y = typeof profile?.publicKeyJwkY === 'string' ? profile.publicKeyJwkY : '';
  const fingerprint = typeof profile?.fingerprintHex === 'string' ? profile.fingerprintHex : '';

  if (!snapshot.exists() || profile?.uid !== peerUid || !x || !y || !fingerprint) {
    throw new Error('Kunci publik E2EE kontak belum tersedia; panggilan non-E2EE ditolak.');
  }

  const savedFingerprint = savedContact?.fingerprintHex ?? '';
  const hasSavedFingerprint = Boolean(savedFingerprint && !/^0+$/.test(savedFingerprint));
  const savedPublicKeyChanged =
    Boolean(savedContact?.publicKeyJwkX && savedContact.publicKeyJwkX !== x) ||
    Boolean(savedContact?.publicKeyJwkY && savedContact.publicKeyJwkY !== y);

  if (
    (hasSavedFingerprint && savedFingerprint !== fingerprint) ||
    savedPublicKeyChanged
  ) {
    throw new Error(
      `Kunci E2EE ${savedContact?.contactName || 'kontak'} berubah. Verifikasi identitas kontak dan tautkan perangkatnya; jangan hapus/tambah ulang kontak untuk melewati pemeriksaan ini.`
    );
  }

  return { kty: 'EC', crv: 'P-256', x, y, ext: true };
}
