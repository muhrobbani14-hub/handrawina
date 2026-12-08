import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STATUS_THEMES,
  findStatusReplyConversation,
  groupStatusesByViewed,
  validateStatusDraft,
} from './statusUpdates';
import type { Conversation, StatusUpdate } from '../types/handrawina';

test('validateStatusDraft rejects empty or overly long status text and validates enums', () => {
  assert.deepEqual(
    STATUS_THEMES.map((t) => t.label),
    ['Biru Dongker', 'Emas Sampanye', 'Orange Light', 'Perunggu Senja']
  );

  const emptyRes = validateStatusDraft({ text: '   ' });
  assert.equal(emptyRes.valid, false);
  assert.ok(emptyRes.error);

  const tooLongRes = validateStatusDraft({ text: 'a'.repeat(425) });
  assert.equal(tooLongRes.valid, false);

  const okRes = validateStatusDraft({
    text: 'Rilis enkripsi Sender Keys v4 berjalan mulus.',
    theme: 'orange-light',
    audience: 'close-circle',
    captionTag: 'Rilis Keamanan',
  });
  assert.equal(okRes.valid, true);
  assert.equal(okRes.theme, 'orange-light');
  assert.equal(okRes.audience, 'close-circle');
  assert.equal(okRes.captionTag, 'Rilis Keamanan');

  const navyRes = validateStatusDraft({
    text: 'Pembaruan biru dongker.',
    theme: 'navy',
  });
  assert.equal(navyRes.valid, true);
  assert.equal(navyRes.theme, 'navy');

  const fallbackEnum = validateStatusDraft({
    text: 'Pembaruan sore ini.',
    theme: 'invalid-theme',
    audience: 'invalid-audience',
  });
  assert.equal(fallbackEnum.valid, true);
  assert.equal(fallbackEnum.theme, 'champagne');
  assert.equal(fallbackEnum.audience, 'all-contacts');
});

test('groupStatusesByViewed cleanly separates own, unviewed, and viewed statuses', () => {
  const sample: StatusUpdate[] = [
    {
      id: 'st-1',
      authorId: 'self',
      authorName: 'Bima Santoso',
      authorInitials: 'BS',
      text: 'Status saya',
      theme: 'champagne',
      audience: 'all-contacts',
      createdAt: '09:00',
      expiresInLabel: '23 jam tersisa',
      viewedByMe: true,
      viewerNames: ['Raka Pratama'],
      reactions: [],
    },
    {
      id: 'st-2',
      authorId: 'peer-raka',
      authorName: 'Raka Pratama',
      authorInitials: 'RP',
      text: 'Status belum dilihat',
      theme: 'navy',
      audience: 'all-contacts',
      createdAt: '10:00',
      expiresInLabel: '22 jam tersisa',
      viewedByMe: false,
      viewerNames: [],
      reactions: [],
    },
    {
      id: 'st-3',
      authorId: 'peer-nadia',
      authorName: 'Nadia Kusuma',
      authorInitials: 'NK',
      text: 'Status sudah dilihat',
      theme: 'orange-light',
      audience: 'all-contacts',
      createdAt: '08:30',
      expiresInLabel: '20 jam tersisa',
      viewedByMe: true,
      viewerNames: ['Bima Santoso'],
      reactions: [],
    },
  ];

  const grouped = groupStatusesByViewed(sample, 'self');
  assert.equal(grouped.mine.length, 1);
  assert.equal(grouped.unviewedContacts.length, 1);
  assert.equal(grouped.viewedContacts.length, 1);
  assert.equal(grouped.unviewedContacts[0].id, 'st-2');
});

test('findStatusReplyConversation only returns a direct conversation containing both UIDs', () => {
  const conversations: Conversation[] = [
    {
      id: 'unrelated',
      name: 'Other contact',
      handle: 'Other',
      kind: 'direct',
      participantIds: ['self', 'other'],
      initials: 'OC',
      unreadCount: 0,
      lastActiveText: '',
      online: false,
      participantCount: 2,
      peerPublicKeyFingerprint: '',
      labels: [],
    },
    {
      id: 'group-with-author',
      name: 'Group',
      handle: 'Group',
      kind: 'group',
      participantIds: ['self', 'author'],
      initials: 'G',
      unreadCount: 0,
      lastActiveText: '',
      online: false,
      participantCount: 2,
      peerPublicKeyFingerprint: '',
      labels: [],
    },
    {
      id: 'author-dm',
      name: 'Status author',
      handle: 'Author',
      kind: 'direct',
      participantIds: ['self', 'author'],
      initials: 'SA',
      unreadCount: 0,
      lastActiveText: '',
      online: false,
      participantCount: 2,
      peerPublicKeyFingerprint: '',
      labels: [],
    },
  ];

  assert.equal(findStatusReplyConversation(conversations, 'self', 'author')?.id, 'author-dm');
  assert.equal(findStatusReplyConversation(conversations.slice(0, 2), 'self', 'author'), null);
});
