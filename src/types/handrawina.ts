export type AppWorkspaceTab =
  | 'status'
  | 'calls'
  | 'security'
  | 'chats'
  | 'settings';

export type ConversationKind = 'direct' | 'group' | 'business';

export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'read';

export interface EncryptedEnvelope {
  algorithm: 'AES-256-GCM';
  protocol: 'ECDH-ES+A256GCM' | 'Signal-DoubleRatchet' | 'SenderKeys-O1';
  ivBase64: string;
  ciphertextBase64: string;
  ratchetStep: number;
  senderKeyEpoch?: number;
  aad: string;
}

export interface WrappedContentKey {
  recipientUid: string;
  ephemeralPublicKeyJwk: JsonWebKey;
  ivBase64: string;
  ciphertextBase64: string;
}

export interface ProductAttachment {
  productId: string;
  sku: string;
  title: string;
  priceIdr: number;
  description: string;
}

export interface EncryptedMediaAttachment {
  fileName: string;
  contentType: string;
  sizeBytes: number;
  fileKeyBase64: string;
  ivBase64: string;
  chunkCount: number;
  /** Omitted in older messages, which use 256 KiB chunks. */
  chunkSizeBytes?: number;
  /** New uploads encrypt each stored chunk independently to avoid buffering the full file. */
  chunkedEncryptionVersion?: 1;
}

export const LEGACY_CHAT_ATTACHMENT_CHUNK_SIZE_BYTES = 256 * 1024;
export const PREVIOUS_CHAT_ATTACHMENT_CHUNK_SIZE_BYTES = 512 * 1024;
// Base64 encoded ciphertext stays below Firestore's 1 MiB document limit.
export const CHAT_ATTACHMENT_CHUNK_SIZE_BYTES = 736 * 1024;
export const MAX_CHAT_ATTACHMENT_CHUNK_COUNT = 256;
// Keep the limit within Firestore Rules' supported chunk_000 through chunk_255 IDs.
export const MAX_CHAT_ATTACHMENT_SIZE_BYTES =
  MAX_CHAT_ATTACHMENT_CHUNK_COUNT * CHAT_ATTACHMENT_CHUNK_SIZE_BYTES - 16;
export const MAX_CHAT_ATTACHMENT_SIZE_MIB = Math.round(
  MAX_CHAT_ATTACHMENT_SIZE_BYTES / (1024 * 1024)
);

export interface ChatMessage {
  id: string;
  conversationId: string;
  senderId: string;
  senderName: string;
  senderDeviceId: string;
  kind: 'text' | 'voice' | 'media' | 'product' | 'system';
  plaintext: string;
  replyTo?: {
    messageId: string;
    senderName: string;
    excerpt: string;
  };
  encryptionVersion?: 1 | 2;
  encryptionState?: 'encrypted' | 'legacy' | 'unavailable';
  voiceDurationSec?: number;
  mediaLabel?: string;
  mediaSizeKb?: number;
  mediaAttachment?: EncryptedMediaAttachment;
  product?: ProductAttachment;
  envelope?: EncryptedEnvelope;
  timestamp: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  expiresAtMs?: number;
  deletedForEveryone?: boolean;
  edited?: boolean;
  status: MessageStatus;
  deliveredByUids?: string[];
  readByUids?: string[];
  attachmentUploadState?: 'uploading' | 'ready' | 'failed';
}

export interface Conversation {
  id: string;
  creatorUid?: string;
  participantIds?: string[];
  adminUids?: string[];
  pinnedMessageIds?: string[];
  name: string;
  handle: string;
  kind: ConversationKind;
  initials: string;
  unreadCount: number;
  lastMessagePreview?: string;
  lastActiveText: string;
  online: boolean;
  participantCount: number;
  maxParticipants?: number;
  senderKeyEpoch?: number;
  peerPublicKeyFingerprint: string;
  labels: string[];
  pinned?: boolean;
  archived?: boolean;
}

export interface PairedDevice {
  deviceId: string;
  deviceIndex: number;
  name: string;
  platform: 'iOS' | 'Android' | 'Web' | 'Desktop';
  isPrimary: boolean;
  online: boolean;
  lastActive: string;
  advSignatureShort: string;
}

export interface AccountProfile {
  accountId: string;
  displayName: string;
  phoneNumber: string;
  phoneHashShort: string;
  primaryIdentityPubShort: string;
  primaryPhoneOnline: boolean;
}

export interface BusinessProduct {
  id: string;
  sku: string;
  title: string;
  priceIdr: number;
  description: string;
  active: boolean;
}

export interface AutoReplyRule {
  id: string;
  triggerKeyword: string;
  responseText: string;
  enabled: boolean;
}

export interface WebhookEndpoint {
  id: string;
  targetUrl: string;
  events: string[];
  circuitState: 'CLOSED' | 'OPEN';
  lastDeliveredAt: string | null;
}

export interface WebhookDeliveryLog {
  id: string;
  webhookId: string;
  event: string;
  statusCode: number;
  signatureHeader: string;
  latencyMs: number;
  timestamp: string;
}

export interface CallRecord {
  id: string;
  conversationId: string;
  peerName: string;
  mode: 'audio' | 'video';
  topology: 'P2P-DTLS-SRTP' | 'TURN-Relay-SRTP' | 'SFU-SFrame-E2EE';
  participants: string[];
  startedAt: string;
  durationSec: number;
  direction: 'outgoing' | 'incoming';
  outcome?: 'completed' | 'missed' | 'declined' | 'cancelled' | 'failed';
}

export type BackdropPresetId = 'obsidian-gold' | 'emerald-nocturne' | 'penthouse-dusk';
export type BackdropIntensity = 'subtle' | 'balanced' | 'cinematic';

export interface AppSettings {
  aboutText: string;
  readReceiptsEnabled: boolean;
  typingIndicatorsEnabled: boolean;
  disappearingMessages: 'off' | '24h' | '7d' | '90d';
  defaultVideoQuality: '720p' | '480p' | '360p';
  lowDataCalls: boolean;
  autoDownloadMedia: boolean;
  backdropPreset: BackdropPresetId;
  backdropIntensity: BackdropIntensity;
  backdropMotion: boolean;
  navbarTheme: StatusTheme;
}

export type StatusTheme = 'navy' | 'champagne' | 'orange-light' | 'bronze';
export type StatusAudience = 'all-contacts' | 'close-circle' | 'selected-groups';

export interface StatusReaction {
  label: string;
  count: number;
  reactedByMe?: boolean;
}

export interface StatusUpdate {
  id: string;
  authorId: string;
  conversationId?: string;
  authorName: string;
  authorRole?: string;
  authorInitials: string;
  text: string;
  captionTag?: string;
  theme: StatusTheme;
  audience: StatusAudience;
  createdAt: string;
  expiresInLabel: string;
  expiresAtMs?: number;
  viewedByMe: boolean;
  viewerNames: string[];
  reactions: StatusReaction[];
  encryptionVersion?: 1 | 2;
  encryptionState?: 'encrypted' | 'legacy' | 'unavailable';
}

export interface CommunitySubGroup {
  id: string;
  conversationId?: string;
  name: string;
  description: string;
  participantCount: number;
  senderKeyEpoch: number;
  joined: boolean;
}

export interface CommunityAnnouncement {
  id: string;
  authorName: string;
  text: string;
  timestamp: string;
}

export interface Community {
  id: string;
  name: string;
  initials: string;
  category: string;
  description: string;
  memberCount: number;
  adminName: string;
  subGroups: CommunitySubGroup[];
  announcements: CommunityAnnouncement[];
}

