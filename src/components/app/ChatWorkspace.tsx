import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArrowLeft,
  Ban,
  Bell,
  BellOff,
  ChevronDown,
  ChevronUp,
  Check,
  CheckCheck,
  Clock,
  Code2,
  Copy,
  Download,
  Eraser,
  EyeOff,
  FileText,
  Forward,
  Image as ImageIcon,
  Lock,
  Mail,
  MoreHorizontal,
  MessageSquarePlus,
  Mic,
  Paperclip,
  Pencil,
  Pin,
  MoreVertical,
  PhoneOutgoing,
  Reply,
  Search,
  Send,
  ShieldCheck,
  ShoppingBag,
  Square,
  Star,
  Trash2,
  UserPlus,
  Users,
  Video,
  X,
} from 'lucide-react';
import { AkuAiEmblem } from './AkuAiEmblem';
import type { JoinBarcodeMode } from './JoinBarcodeModal';
import type { ContactModalView } from './WhatsAppContactModal';
import type { UnsavedPeerInfo } from '../../hooks/useFirebaseHandrawina';
import type {
  AccountProfile,
  BusinessProduct,
  ChatMessage,
  Conversation,
  ConversationKind,
  EncryptedMediaAttachment,
} from '../../types/handrawina';
import {
  MAX_CHAT_ATTACHMENT_SIZE_BYTES,
  MAX_CHAT_ATTACHMENT_SIZE_MIB,
} from '../../types/handrawina';
import type {
  PhoneDirectoryRecord,
  SavedContactRecord,
  UserDirectoryProfile,
} from '../../utils/phoneAuthAndContacts';
import type {
  UserDirectoryCursor,
  UserDirectoryPage,
  FirestoreConversationPreference,
  EncryptedAttachmentDownloadSink,
} from '../../services/handrawinaFirestore';
import { computeSafetyNumber } from '../../crypto/e2eeEngine';

const AkuAiWorkspace = lazy(() =>
  import('./AkuAiWorkspace').then((module) => ({ default: module.AkuAiWorkspace }))
);
const WhatsAppContactModal = lazy(() =>
  import('./WhatsAppContactModal').then((module) => ({ default: module.WhatsAppContactModal }))
);
import {
  filterConversations,
  formatDuration,
  formatFileSize,
  formatIdr,
  getTotalUnreadCount,
  type ChatFilterKind,
} from '../../utils/handrawinaState';

const MAX_VOICE_DURATION_SECONDS = 120;
const MAX_STARRED_MESSAGES_PER_CONVERSATION = 500;
const MAX_HIDDEN_MESSAGES_PER_CONVERSATION = 2000;
const MAX_PINNED_MESSAGES_PER_CONVERSATION = 3;
const MAX_CHAT_ATTACHMENT_FILES_PER_BATCH = 10;
const MAX_CHAT_ATTACHMENT_BATCH_SIZE_BYTES = MAX_CHAT_ATTACHMENT_SIZE_BYTES + 16;
const STALE_ATTACHMENT_UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const STREAM_TO_FILE_DOWNLOAD_THRESHOLD_BYTES = 32 * 1024 * 1024;
const AUTO_PREVIEW_IMAGE_SIZE_LIMIT_BYTES = 2 * 1024 * 1024;
const AUTO_PREVIEW_IMAGES_PER_CONVERSATION = 5;
const CHAT_MESSAGE_RENDER_BATCH_SIZE = 120;
const CHAT_MESSAGE_RENDER_WINDOW_SIZE = CHAT_MESSAGE_RENDER_BATCH_SIZE * 2;
const MAX_AUTOMATIC_MESSAGE_JUMP_PAGES = 20;
const VOICE_RECORDING_BITRATE = 32_000;
const PREVIEWABLE_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'];
const PREVIEWABLE_VIDEO_MIME_TYPES = ['video/mp4', 'video/webm'];
const FAVORITES_STORAGE_KEY = 'handrawina:conversation-favorites:v1';
const ARCHIVED_STORAGE_KEY = 'handrawina:archived-conversations:v1';
let activeVoiceNoteAudio: HTMLAudioElement | null = null;

function isStaleAttachmentUpload(message: ChatMessage, nowMs = Date.now()): boolean {
  const lastActivityAt = message.updatedAtMs ?? message.createdAtMs ?? 0;
  return (
    message.attachmentUploadState === 'uploading' &&
    lastActivityAt > 0 &&
    nowMs - lastActivityAt >= STALE_ATTACHMENT_UPLOAD_TIMEOUT_MS
  );
}

type FailedAttachmentRetry = {
  file: File;
  messageId: string;
  conversationId: string;
  replyTo?: NonNullable<ChatMessage['replyTo']>;
};

type SaveFileWritable = EncryptedAttachmentDownloadSink;
type BrowserWritableFile = {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
};
type SaveFileHandle = { createWritable: () => Promise<BrowserWritableFile> };
type SaveFilePicker = (options: { suggestedName: string }) => Promise<SaveFileHandle>;

interface ChatWorkspaceProps {
  account: AccountProfile;
  localFingerprint: string;
  conversations: Conversation[];
  messagesByConv: Record<string, ChatMessage[]>;
  activeConvId: string;
  onSelectConversation: (id: string) => void;
  onMarkConversationRead: (id: string) => void;
  onSendMessage: (params: {
    conversationId: string;
    plaintext: string;
    clientMessageId?: string;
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
    product?: ChatMessage['product'];
    replyTo?: NonNullable<ChatMessage['replyTo']>;
  }) => Promise<void>;
  onDownloadAttachment: (params: {
    conversationId: string;
    messageId: string;
    senderUid: string;
    attachment: EncryptedMediaAttachment;
    onProgress?: (progress: { downloadedBytes: number; totalBytes: number }) => void;
    signal?: AbortSignal;
  }) => Promise<Blob>;
  onDownloadAttachmentToSink?: (params: {
    conversationId: string;
    messageId: string;
    senderUid: string;
    attachment: EncryptedMediaAttachment;
    onProgress?: (progress: { downloadedBytes: number; totalBytes: number }) => void;
    signal?: AbortSignal;
    sink: EncryptedAttachmentDownloadSink;
  }) => Promise<void>;
  onDeleteMessageForEveryone?: (message: ChatMessage) => Promise<void>;
  onEditMessage?: (message: ChatMessage, plaintext: string) => Promise<void>;
  onCreateConversation: (params: {
    name: string;
    kind: ConversationKind;
    participantCount?: number;
    memberUids?: string[];
  }) => Promise<void>;
  onManageGroupMember: (conversationId: string, memberUid: string, action: 'add' | 'remove' | 'leave') => Promise<void>;
  onUpdateGroupName: (conversationId: string, name: string) => Promise<void>;
  onSetGroupAdmin: (conversationId: string, memberUid: string, action: 'promote' | 'demote') => Promise<void>;
  onTransferGroupOwnership: (conversationId: string, newOwnerUid: string) => Promise<void>;
  onTypingChange: (conversationId: string, isTyping: boolean) => void;
  typingByConv: Record<string, string | null>;
  mutedConversationIds: string[];
  onSetConversationMuted: (conversationId: string, muted: boolean) => Promise<void>;
  conversationPreferences: Record<string, FirestoreConversationPreference>;
  conversationPreferencesLoaded: boolean;
  onLoadMessagesForSearch: () => Promise<void>;
  hasMoreMessages: boolean;
  loadingOlderMessages: boolean;
  onLoadOlderMessages: (conversationId: string) => Promise<string | null>;
  onSetConversationPreference: (
    conversationId: string,
    preference: FirestoreConversationPreference
  ) => Promise<void>;
  onSetConversationPinnedMessages: (conversationId: string, messageIds: string[]) => Promise<void>;
  onStartCall: (conversation: Conversation, mode: 'audio' | 'video') => void;
  onOpenJoinBarcode: (mode: JoinBarcodeMode) => void;
  onOpenBackdropSettings: () => void;
  businessProducts: BusinessProduct[];
  autoDownloadMedia: boolean;
  contacts?: SavedContactRecord[];
  blockedUserIds: string[];
  onSetUserBlocked: (blockedUid: string, blocked: boolean) => Promise<void>;
  directoryVisible: boolean;
  onSearchUserDirectory: (
    searchText: string,
    cursor?: UserDirectoryCursor | null
  ) => Promise<UserDirectoryPage>;
  onAddDirectoryContact: (
    profile: UserDirectoryProfile
  ) => Promise<{ ok: boolean; message: string }>;
  onSetDirectoryVisibility: (visible: boolean) => Promise<void>;
  unsavedPeer?: UnsavedPeerInfo | null;
  onLookupPhone: (
    phoneInput: string,
    countryCode?: string
  ) => Promise<
    | { ok: true; found: true; entry: PhoneDirectoryRecord }
    | { ok: true; found: false; normalizedFormatted: string; phoneKey: string }
    | { ok: false; error: string }
  >;
  onSaveContactAndChat?: (params: {
    peer: PhoneDirectoryRecord;
    contactName: string;
  }) => Promise<{ ok: boolean; conversationId?: string; message: string }>;
  onOpenChatWithContact?: (
    contact: SavedContactRecord
  ) => Promise<{ ok: boolean; conversationId?: string; message: string }>;
  onSaveUnsavedPeer?: (
    conversationId: string,
    contactName: string
  ) => Promise<{ ok: boolean; message: string }>;
  onDeleteContact?: (contactUid: string) => Promise<void>;
  onGetContactKeyFingerprint: (contactUid: string) => Promise<string>;
  onRefreshContactKey: (contactUid: string, expectedFingerprint: string) => Promise<void>;
  akuAiOpen: boolean;
  akuAiInitialPrompt: string | null;
  onOpenAkuAi: (initialPrompt?: string) => void;
  onCloseAkuAi: () => void;
  onConsumeAkuAiPrompt: () => void;
}

function getAvatarTone(conv: Conversation): string {
  if (conv.kind === 'group') {
    return 'bg-gradient-to-br from-[#102A54] to-[#071329] text-sky-200 border-sky-300/35';
  }
  if (conv.kind === 'business') {
    return 'bg-gradient-to-br from-[#3A2B14] to-[#161109] text-amber-200 border-amber-300/35';
  }
  return 'bg-gradient-to-br from-[#3B2318] to-[#140C0A] text-[#FFEDD5] border-[#FDBA74]/30';
}

function EncryptedVoiceNote({
  message,
  onDownloadAttachment,
}: {
  message: ChatMessage;
  onDownloadAttachment: ChatWorkspaceProps['onDownloadAttachment'];
}) {
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingProgressPercent, setLoadingProgressPercent] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playbackRate, setPlaybackRate] = useState<1 | 1.5 | 2>(1);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !audioUrl) return;

    const stopOtherVoiceNote = () => {
      if (activeVoiceNoteAudio && activeVoiceNoteAudio !== audio) {
        activeVoiceNoteAudio.pause();
      }
      activeVoiceNoteAudio = audio;
    };
    const releaseActiveVoiceNote = () => {
      if (activeVoiceNoteAudio === audio) activeVoiceNoteAudio = null;
    };
    audio.addEventListener('play', stopOtherVoiceNote);
    audio.addEventListener('pause', releaseActiveVoiceNote);
    audio.addEventListener('ended', releaseActiveVoiceNote);
    return () => {
      audio.pause();
      audio.removeEventListener('play', stopOtherVoiceNote);
      audio.removeEventListener('pause', releaseActiveVoiceNote);
      audio.removeEventListener('ended', releaseActiveVoiceNote);
      releaseActiveVoiceNote();
    };
  }, [audioUrl]);

  const loadAudio = async () => {
    const attachment = message.mediaAttachment;
    if (!attachment || loading || audioUrl) return;
    if (message.attachmentUploadState === 'uploading') {
      setError('Pesan suara masih diunggah pengirim. Coba lagi sebentar.');
      return;
    }
    if (message.attachmentUploadState === 'failed') {
      setError('Pengiriman pesan suara gagal. Minta pengirim mencoba mengirim ulang.');
      return;
    }
    setError(null);
    setLoading(true);
    setLoadingProgressPercent(0);
    try {
      const blob = await onDownloadAttachment({
        conversationId: message.conversationId,
        messageId: message.id,
        senderUid: message.senderId,
        attachment,
        onProgress: ({ downloadedBytes, totalBytes }) => {
          if (!mountedRef.current) return;
          setLoadingProgressPercent(
            totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 100
          );
        },
      });
      if (!mountedRef.current) return;
      if (!blob.type.startsWith('audio/')) {
        throw new Error('Format pesan suara ini tidak didukung.');
      }
      setAudioUrl(URL.createObjectURL(blob));
    } catch (loadError) {
      console.error('Failed to load encrypted voice message:', loadError);
      if (mountedRef.current) {
        setError(loadError instanceof Error ? loadError.message : 'Pesan suara gagal dimuat.');
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
        setLoadingProgressPercent(null);
      }
    }
  };

  const cyclePlaybackRate = () => {
    const nextRate: 1 | 1.5 | 2 = playbackRate === 1 ? 1.5 : playbackRate === 1.5 ? 2 : 1;
    setPlaybackRate(nextRate);
    if (audioRef.current) audioRef.current.playbackRate = nextRate;
  };

  return (
    <div className="min-w-[220px] py-1">
      {audioUrl ? (
        <div className="flex items-center gap-2">
          <audio ref={audioRef} controls preload="none" src={audioUrl} className="max-w-full min-w-0 flex-1">
            Browser ini tidak mendukung pemutaran pesan suara.
          </audio>
          <button
            type="button"
            onClick={cyclePlaybackRate}
            aria-label={`Kecepatan pemutaran ${playbackRate} kali. Ubah ke ${playbackRate === 1 ? '1,5' : playbackRate === 1.5 ? '2' : '1'} kali`}
            title="Ubah kecepatan pemutaran pesan suara"
            className="shrink-0 rounded-md border border-amber-200/20 bg-white/5 px-2 py-1 text-xs font-semibold tabular-nums text-amber-100 hover:bg-white/10"
          >
            {playbackRate}×
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => void loadAudio()}
          disabled={loading || message.attachmentUploadState === 'uploading' || message.attachmentUploadState === 'failed'}
          className="inline-flex items-center gap-2 rounded-lg bg-white/10 px-3 py-2 text-sm text-amber-100 hover:bg-white/15 disabled:opacity-50"
        >
          <Mic className="h-4 w-4" aria-hidden="true" />
          {loading
            ? `Mendekripsi suara ${loadingProgressPercent ?? 0}%`
            : message.attachmentUploadState === 'uploading'
              ? 'Menunggu unggahan...'
              : message.attachmentUploadState === 'failed'
                ? 'Unggahan gagal'
              : 'Muat pesan suara'}
        </button>
      )}
      <div className="mt-1 text-[11px] text-slate-300">
        {formatDuration(message.voiceDurationSec ?? 0)} · terenkripsi
      </div>
      {error && <p role="alert" className="mt-1 text-xs text-red-300">{error}</p>}
    </div>
  );
}

export function ChatWorkspace({
  account,
  localFingerprint,
  conversations,
  messagesByConv,
  activeConvId,
  onSelectConversation,
  onMarkConversationRead,
  onSendMessage,
  onDownloadAttachment,
  onDownloadAttachmentToSink,
  onDeleteMessageForEveryone,
  onEditMessage,
  onCreateConversation,
  onManageGroupMember,
  onUpdateGroupName,
  onSetGroupAdmin,
  onTransferGroupOwnership,
  onTypingChange,
  typingByConv,
  mutedConversationIds,
  onSetConversationMuted,
  conversationPreferences,
  conversationPreferencesLoaded,
  onLoadMessagesForSearch,
  hasMoreMessages,
  loadingOlderMessages,
  onLoadOlderMessages,
  onSetConversationPreference,
  onSetConversationPinnedMessages,
  onStartCall,
  onOpenJoinBarcode,
  onOpenBackdropSettings,
  businessProducts,
  autoDownloadMedia,
  contacts = [],
  blockedUserIds,
  onSetUserBlocked,
  directoryVisible,
  onSearchUserDirectory,
  onAddDirectoryContact,
  onSetDirectoryVisibility,
  unsavedPeer = null,
  onLookupPhone,
  onSaveContactAndChat,
  onOpenChatWithContact,
  onSaveUnsavedPeer,
  onDeleteContact,
  onGetContactKeyFingerprint,
  onRefreshContactKey,
  akuAiOpen,
  akuAiInitialPrompt,
  onOpenAkuAi,
  onCloseAkuAi,
  onConsumeAkuAiPrompt,
}: ChatWorkspaceProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const [searchSessionId, setSearchSessionId] = useState(0);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [filterKind, setFilterKind] = useState<ChatFilterKind>('all');
  const [mobileShowThread, setMobileShowThread] = useState(false);
  const [conversationActionMenu, setConversationActionMenu] = useState<{
    conversationId: string;
    top: number;
    left: number;
  } | null>(null);
  const conversationActionMenuRef = useRef<HTMLDivElement | null>(null);
  const conversationLongPressTimerRef = useRef<number | null>(null);
  const conversationLongPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressConversationClickRef = useRef(false);
  const suppressConversationClickTimerRef = useRef<number | null>(null);
  const chatSearchInputRef = useRef<HTMLInputElement | null>(null);
  const migratedPreferencesAccountsRef = useRef(new Set<string>());
  const [pendingSearchTarget, setPendingSearchTarget] = useState<{
    conversationId: string;
    messageId: string;
  } | null>(null);
  const [searchHitId, setSearchHitId] = useState<string | null>(null);
  const [replyJumpedMessageId, setReplyJumpedMessageId] = useState<string | null>(null);

  const [draftText, setDraftText] = useState('');
  const draftTextRef = useRef(draftText);
  draftTextRef.current = draftText;
  const draftConversationIdRef = useRef(activeConvId);
  const draftsByConversationRef = useRef(new Map<string, string>());
  const pendingTextMessageIdsRef = useRef(new Map<string, string>());
  const preEditDraftsRef = useRef(new Map<string, string>());
  const editingConversationIdRef = useRef<string | null>(null);
  const saveDraftForConversation = (conversationId: string, value: string) => {
    if (value.length > 0) draftsByConversationRef.current.set(conversationId, value);
    else draftsByConversationRef.current.delete(conversationId);
  };
  const setActiveDraftText = (value: string) => {
    draftTextRef.current = value;
    if (activeConvId) saveDraftForConversation(activeConvId, value);
    setDraftText(value);
  };
  const [sending, setSending] = useState(false);
  const [documentIsVisible, setDocumentIsVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState === 'visible'
  );
  const [isMobileViewport, setIsMobileViewport] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches
  );
  const [sendingAttachment, setSendingAttachment] = useState<{
    name: string;
    sizeBytes: number;
    index: number;
    total: number;
    conversationId: string;
    phase: 'preparing' | 'reading' | 'encrypting' | 'uploading' | 'complete';
    progressPercent: number | null;
  } | null>(null);
  const [failedAttachmentRetries, setFailedAttachmentRetries] = useState<FailedAttachmentRetry[]>([]);
  const [isDraggingAttachment, setIsDraggingAttachment] = useState(false);
  const [newMessagesWhileReading, setNewMessagesWhileReading] = useState(0);
  const [replyingTo, setReplyingTo] = useState<ChatMessage | null>(null);
  const [messageActionMenuId, setMessageActionMenuId] = useState<string | null>(null);
  const [messageActionMenuPosition, setMessageActionMenuPosition] = useState({ top: 8, left: 8 });
  const messageActionMenuRef = useRef<HTMLDivElement | null>(null);
  const messageActionMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [forwardingMessage, setForwardingMessage] = useState<ChatMessage | null>(null);
  const [forwardingConversationIds, setForwardingConversationIds] = useState<string[]>([]);
  const [forwarding, setForwarding] = useState(false);
  const [forwardingError, setForwardingError] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{
    messageId: string;
    label: string;
  } | null>(null);
  const [downloadingAttachmentId, setDownloadingAttachmentId] = useState<string | null>(null);
  const [downloadProgressPercent, setDownloadProgressPercent] = useState<number | null>(null);
  const downloadAbortControllerRef = useRef<AbortController | null>(null);
  const [mediaPreview, setMediaPreview] = useState<{
    objectUrl: string;
    fileName: string;
    mediaKind: 'image' | 'video';
  } | null>(null);
  const [autoDownloadedPreviewUrls, setAutoDownloadedPreviewUrls] = useState<Record<string, string>>({});
  const autoDownloadedPreviewUrlsRef = useRef(new Map<string, string>());
  const autoDownloadedPreviewBlobsRef = useRef(new Map<string, Blob>());
  const autoPreviewAttemptedByConversationRef = useRef(new Map<string, Set<string>>());
  const autoPreviewConversationIdRef = useRef<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [chatActionError, setChatActionError] = useState<string | null>(null);
  const [conversationActionBusyId, setConversationActionBusyId] = useState<string | null>(null);
  const [changingMute, setChangingMute] = useState(false);
  const [changingBlock, setChangingBlock] = useState(false);
  const [inspectedMsgId, setInspectedMsgId] = useState<string | null>(null);
  const [showSharedMedia, setShowSharedMedia] = useState(false);
  const [sharedMediaFilter, setSharedMediaFilter] = useState<'media' | 'documents' | 'voice'>('media');
  const [showStarredMessages, setShowStarredMessages] = useState(false);
  const [starSavingMessageId, setStarSavingMessageId] = useState<string | null>(null);
  const [deletingMessageId, setDeletingMessageId] = useState<string | null>(null);
  const [hidingMessageId, setHidingMessageId] = useState<string | null>(null);
  const [pinSavingMessageId, setPinSavingMessageId] = useState<string | null>(null);
  const [editingMessage, setEditingMessage] = useState<ChatMessage | null>(null);
  const [messageWindow, setMessageWindow] = useState<{
    conversationId: string;
    firstMessageId: string;
  } | null>(null);
  const [pendingMessageJumpId, setPendingMessageJumpId] = useState<string | null>(null);

  // Voice recording state
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [voiceSec, setVoiceSec] = useState(0);

  // Product picker popover (for business chats)
  const [showProductPicker, setShowProductPicker] = useState(false);

  // Safety Number verification modal
  const [showSafetyModal, setShowSafetyModal] = useState(false);
  const [safetyNumber, setSafetyNumber] = useState<string>('');

  // WhatsApp-style Contacts / New Chat / New Group modal
  const [showNewModal, setShowNewModal] = useState(false);
  const [newModalView, setNewModalView] = useState<ContactModalView>('list');
  const [showGroupInfo, setShowGroupInfo] = useState(false);
  const [selectedGroupContactUid, setSelectedGroupContactUid] = useState('');
  const [groupMemberBusyUid, setGroupMemberBusyUid] = useState<string | null>(null);
  const [groupNameDraft, setGroupNameDraft] = useState('');
  const [groupNameBusy, setGroupNameBusy] = useState(false);
  const [selectedNewOwnerUid, setSelectedNewOwnerUid] = useState('');
  const [transferOwnerBusy, setTransferOwnerBusy] = useState(false);
  const [groupMemberError, setGroupMemberError] = useState<string | null>(null);

  // Inline quick-save banner state for unsaved senders
  const [unsavedNameDraft, setUnsavedNameDraft] = useState('');
  const [savingUnsaved, setSavingUnsaved] = useState(false);
  const [unsavedFeedback, setUnsavedFeedback] = useState<string | null>(null);
  const [unsavedDismissedFor, setUnsavedDismissedFor] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const retryAttachmentInputRef = useRef<HTMLInputElement | null>(null);
  const retryAttachmentMessageIdRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const messageFeedRef = useRef<HTMLDivElement | null>(null);
  const pendingOpenAtLatestConversationRef = useRef<string | null>(null);
  const isNearMessageFeedBottomRef = useRef(true);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const voiceChunksRef = useRef<Blob[]>([]);
  const voiceBytesRef = useRef(0);
  const voiceStartTimeRef = useRef(0);
  const voiceConversationIdRef = useRef<string | null>(null);
  const cancelVoiceRecordingRef = useRef(false);
  const componentMountedRef = useRef(true);

  useLayoutEffect(() => {
    if (!messageActionMenuId) return;
    const menu = messageActionMenuRef.current;
    const trigger = messageActionMenuTriggerRef.current;
    if (!menu || !trigger) return;

    const triggerRect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const edge = 8;
    const left = Math.max(
      edge,
      Math.min(triggerRect.right - menuRect.width, window.innerWidth - menuRect.width - edge)
    );
    let top = triggerRect.bottom + edge;
    if (top + menuRect.height > window.innerHeight - edge) {
      top = triggerRect.top - menuRect.height - edge;
    }
    top = Math.max(edge, Math.min(top, window.innerHeight - menuRect.height - edge));
    setMessageActionMenuPosition({ top, left });
    menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [messageActionMenuId]);

  useEffect(() => {
    if (!messageActionMenuId) return;
    const closeIfOutside = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (messageActionMenuRef.current?.contains(target) ||
          messageActionMenuTriggerRef.current?.contains(target))
      ) {
        return;
      }
      setMessageActionMenuId(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMessageActionMenuId(null);
        messageActionMenuTriggerRef.current?.focus();
      }
    };
    const closeOnScroll = () => setMessageActionMenuId(null);
    document.addEventListener('pointerdown', closeIfOutside);
    document.addEventListener('keydown', closeOnEscape);
    window.addEventListener('scroll', closeOnScroll, true);
    window.addEventListener('resize', closeOnScroll);
    return () => {
      document.removeEventListener('pointerdown', closeIfOutside);
      document.removeEventListener('keydown', closeOnEscape);
      window.removeEventListener('scroll', closeOnScroll, true);
      window.removeEventListener('resize', closeOnScroll);
    };
  }, [messageActionMenuId]);

  useEffect(() => {
    setMessageActionMenuId(null);
  }, [activeConvId]);

  useEffect(() => {
    if (!conversationActionMenu) return;
    const closeIfOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && conversationActionMenuRef.current?.contains(event.target)) {
        return;
      }
      setConversationActionMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setConversationActionMenu(null);
    };
    const closeOnScroll = () => setConversationActionMenu(null);
    document.addEventListener('pointerdown', closeIfOutside);
    document.addEventListener('keydown', closeOnEscape);
    window.addEventListener('scroll', closeOnScroll, true);
    window.addEventListener('resize', closeOnScroll);
    return () => {
      document.removeEventListener('pointerdown', closeIfOutside);
      document.removeEventListener('keydown', closeOnEscape);
      window.removeEventListener('scroll', closeOnScroll, true);
      window.removeEventListener('resize', closeOnScroll);
    };
  }, [conversationActionMenu]);

  useLayoutEffect(() => {
    if (!conversationActionMenu) return;
    conversationActionMenuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [conversationActionMenu?.conversationId]);

  useEffect(() => () => {
    if (conversationLongPressTimerRef.current !== null) {
      window.clearTimeout(conversationLongPressTimerRef.current);
    }
    if (suppressConversationClickTimerRef.current !== null) {
      window.clearTimeout(suppressConversationClickTimerRef.current);
    }
  }, []);

  useEffect(() => {
    if (searchSessionId === 0) return;
    let cancelled = false;
    const timeoutId = window.setTimeout(() => {
      if (searchQueryRef.current.trim().length < 2) return;
      setSearchLoading(true);
      setSearchError(null);
      void onLoadMessagesForSearch()
        .catch((error: unknown) => {
          if (cancelled) return;
          console.error('Failed to load encrypted messages for local search:', error);
          setSearchError(
            error instanceof Error ? error.message : 'Pesan dari sebagian obrolan gagal dimuat.'
          );
        })
        .finally(() => {
          if (!cancelled) setSearchLoading(false);
        });
    }, 350);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [searchSessionId, onLoadMessagesForSearch]);

  useEffect(() => {
    const objectUrl = mediaPreview?.objectUrl;
    return () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [mediaPreview?.objectUrl]);

  const conversationsWithFavorites = useMemo(
    () =>
      conversations.map((conversation) => ({
        ...conversation,
        pinned: conversationPreferences[conversation.id]?.pinned ?? Boolean(conversation.pinned),
        archived: conversationPreferences[conversation.id]?.archived ?? Boolean(conversation.archived),
        unreadCount:
          conversationPreferences[conversation.id]?.markedUnread && conversation.unreadCount === 0
            ? 1
            : conversation.unreadCount,
      })),
    [conversations, conversationPreferences]
  );

  useEffect(() => {
    const accountId = account.accountId;
    if (
      !conversationPreferencesLoaded ||
      !accountId ||
      migratedPreferencesAccountsRef.current.has(accountId)
    ) return;
    migratedPreferencesAccountsRef.current.add(accountId);

    const readLegacyAccountIds = (storageKey: string): string[] => {
      try {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
        const accountIds = (parsed as Record<string, unknown>)[accountId];
        return Array.isArray(accountIds)
          ? accountIds.filter((id): id is string => typeof id === 'string')
          : [];
      } catch {
        return [];
      }
    };

    const legacyPinned = new Set(readLegacyAccountIds(FAVORITES_STORAGE_KEY));
    const legacyArchived = new Set(readLegacyAccountIds(ARCHIVED_STORAGE_KEY));
    const legacyConversationIds = new Set([...legacyPinned, ...legacyArchived]);

    void (async () => {
      try {
        await Promise.all(
          [...legacyConversationIds]
            .filter((conversationId) => !conversationPreferences[conversationId])
            .map((conversationId) =>
              onSetConversationPreference(conversationId, {
                pinned: legacyPinned.has(conversationId),
                archived: legacyArchived.has(conversationId),
                markedUnread: false,
                starredMessageIds: [],
                hiddenMessageIds: [],
              })
            )
        );

        for (const storageKey of [FAVORITES_STORAGE_KEY, ARCHIVED_STORAGE_KEY]) {
          const parsed: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? '{}');
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          const remaining = { ...(parsed as Record<string, unknown>) };
          delete remaining[accountId];
          if (Object.keys(remaining).length > 0) {
            window.localStorage.setItem(storageKey, JSON.stringify(remaining));
          } else {
            window.localStorage.removeItem(storageKey);
          }
        }
      } catch (error) {
        migratedPreferencesAccountsRef.current.delete(accountId);
        setChatActionError(
          error instanceof Error
            ? `Preferensi favorit/arsip lama belum tersinkron: ${error.message}`
            : 'Preferensi favorit/arsip lama belum tersinkron.'
        );
      }
    })();
  }, [account.accountId, conversationPreferences, conversationPreferencesLoaded, onSetConversationPreference]);

  const handleToggleFavorite = async (conversationId: string) => {
    const conversation = conversationsWithFavorites.find((item) => item.id === conversationId);
    if (!conversation) return;
    setChatActionError(null);
    try {
      await onSetConversationPreference(conversationId, {
        pinned: !conversation.pinned,
        archived: conversation.archived,
        markedUnread: conversationPreferences[conversationId]?.markedUnread ?? false,
        starredMessageIds: conversationPreferences[conversationId]?.starredMessageIds ?? [],
        hiddenMessageIds: conversationPreferences[conversationId]?.hiddenMessageIds ?? [],
      });
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Favorit obrolan gagal disimpan.');
    }
  };

  const handleToggleMessageStar = async (message: ChatMessage) => {
    if (!activeConv || starSavingMessageId) return;
    const currentPreference = conversationPreferences[activeConv.id];
    const currentIds = currentPreference?.starredMessageIds ?? [];
    const isStarred = currentIds.includes(message.id);
    if (!isStarred && currentIds.length >= MAX_STARRED_MESSAGES_PER_CONVERSATION) {
      setChatActionError(`Per obrolan, kamu bisa membintangi hingga ${MAX_STARRED_MESSAGES_PER_CONVERSATION} pesan.`);
      return;
    }

    const nextIds = isStarred
      ? currentIds.filter((messageId) => messageId !== message.id)
      : [...currentIds, message.id];
    setChatActionError(null);
    setStarSavingMessageId(message.id);
    try {
      await onSetConversationPreference(activeConv.id, {
        pinned: activeConv.pinned ?? false,
        archived: activeConv.archived ?? false,
        markedUnread: currentPreference?.markedUnread ?? false,
        starredMessageIds: nextIds,
        hiddenMessageIds: currentPreference?.hiddenMessageIds ?? [],
      });
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Perubahan pesan berbintang gagal disimpan.');
    } finally {
      setStarSavingMessageId(null);
    }
  };

  const handleDeleteMessageForEveryone = async (message: ChatMessage) => {
    if (!onDeleteMessageForEveryone || deletingMessageId) return;
    const confirmed = window.confirm(
      'Hapus pesan ini untuk semua orang? Pesan dan lampiran terenkripsinya akan dihapus dari obrolan.'
    );
    if (!confirmed) return;
    setChatActionError(null);
    setDeletingMessageId(message.id);
    try {
      await onDeleteMessageForEveryone(message);
      setFailedAttachmentRetries((current) =>
        current.filter((item) => item.messageId !== message.id)
      );
    } catch (error) {
      setChatActionError(
        error instanceof Error ? error.message : 'Pesan gagal dihapus untuk semua orang.'
      );
    } finally {
      setDeletingMessageId(null);
    }
  };

  const handleHideMessageForMe = async (message: ChatMessage) => {
    if (!activeConv || hidingMessageId) return;
    const currentPreference = conversationPreferences[activeConv.id];
    const currentHiddenIds = currentPreference?.hiddenMessageIds ?? [];
    if (currentHiddenIds.includes(message.id)) return;
    if (currentHiddenIds.length >= MAX_HIDDEN_MESSAGES_PER_CONVERSATION) {
      setChatActionError(
        `Kamu sudah mencapai batas ${MAX_HIDDEN_MESSAGES_PER_CONVERSATION} pesan tersembunyi pada obrolan ini.`
      );
      return;
    }
    const confirmed = window.confirm(
      'Sembunyikan pesan ini hanya dari obrolan akunmu? Pesan tetap terlihat oleh peserta lain.'
    );
    if (!confirmed) return;

    setChatActionError(null);
    setHidingMessageId(message.id);
    try {
      await onSetConversationPreference(activeConv.id, {
        pinned: activeConv.pinned ?? false,
        archived: activeConv.archived ?? false,
        markedUnread: currentPreference?.markedUnread ?? false,
        starredMessageIds: (currentPreference?.starredMessageIds ?? []).filter(
          (messageId) => messageId !== message.id
        ),
        hiddenMessageIds: [...currentHiddenIds, message.id],
      });
    } catch (error) {
      setChatActionError(
        error instanceof Error ? error.message : 'Pesan gagal disembunyikan dari obrolanmu.'
      );
    } finally {
      setHidingMessageId(null);
    }
  };

  const handleTogglePinnedMessage = async (message: ChatMessage) => {
    if (!activeConv || pinSavingMessageId) return;
    const currentIds = activeConv.pinnedMessageIds ?? [];
    const isPinned = currentIds.includes(message.id);
    if (!isPinned && currentIds.length >= MAX_PINNED_MESSAGES_PER_CONVERSATION) {
      setChatActionError(
        `Obrolan hanya dapat menyematkan maksimal ${MAX_PINNED_MESSAGES_PER_CONVERSATION} pesan.`
      );
      return;
    }
    const nextIds = isPinned
      ? currentIds.filter((messageId) => messageId !== message.id)
      : [...currentIds, message.id];
    setChatActionError(null);
    setPinSavingMessageId(message.id);
    try {
      await onSetConversationPinnedMessages(activeConv.id, nextIds);
    } catch (error) {
      setChatActionError(
        error instanceof Error ? error.message : 'Perubahan pesan disematkan gagal disimpan.'
      );
    } finally {
      setPinSavingMessageId(null);
    }
  };

  const handleStartEditingMessage = (message: ChatMessage) => {
    if (activeConvId) {
      preEditDraftsRef.current.set(activeConvId, draftTextRef.current);
      editingConversationIdRef.current = activeConvId;
    }
    setEditingMessage(message);
    setActiveDraftText(message.plaintext);
    setReplyingTo(null);
    setChatActionError(null);
  };

  const handleCancelEditingMessage = () => {
    const previousDraft = activeConvId
      ? preEditDraftsRef.current.get(activeConvId) ?? ''
      : '';
    if (activeConvId) preEditDraftsRef.current.delete(activeConvId);
    editingConversationIdRef.current = null;
    setEditingMessage(null);
    setActiveDraftText(previousDraft);
  };

  const handleToggleArchive = async (conversationId: string) => {
    const conversation = conversationsWithFavorites.find((item) => item.id === conversationId);
    if (!conversation) return;
    setChatActionError(null);
    try {
      await onSetConversationPreference(conversationId, {
        pinned: conversation.pinned,
        archived: !conversation.archived,
        markedUnread: conversationPreferences[conversationId]?.markedUnread ?? false,
        starredMessageIds: conversationPreferences[conversationId]?.starredMessageIds ?? [],
        hiddenMessageIds: conversationPreferences[conversationId]?.hiddenMessageIds ?? [],
      });
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Arsip obrolan gagal disimpan.');
    }
  };

  const handleToggleConversationMute = async () => {
    if (!activeConv || changingMute) return;
    setChangingMute(true);
    setChatActionError(null);
    try {
      await onSetConversationMuted(
        activeConv.id,
        !mutedConversationIds.includes(activeConv.id)
      );
    } catch (error) {
      setChatActionError(
        error instanceof Error ? error.message : 'Pengaturan notifikasi obrolan gagal disimpan.'
      );
    } finally {
      setChangingMute(false);
    }
  };

  const handleToggleActivePeerBlock = async () => {
    if (!activePeerUid || changingBlock) return;
    setChangingBlock(true);
    setChatActionError(null);
    try {
      await onSetUserBlocked(activePeerUid, !activePeerBlocked);
      setChatActionError(activePeerBlocked
        ? 'Kontak sudah dibuka blokirnya.'
        : 'Kontak diblokir. Pesan dan panggilan baru dari kedua arah ditolak.');
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Pengaturan blokir gagal disimpan.');
    } finally {
      setChangingBlock(false);
    }
  };

  const handleMarkConversationUnread = async () => {
    if (!activeConv) return;
    setChatActionError(null);
    try {
      await onSetConversationPreference(activeConv.id, {
        pinned: activeConv.pinned,
        archived: activeConv.archived,
        markedUnread: true,
        starredMessageIds: conversationPreferences[activeConv.id]?.starredMessageIds ?? [],
        hiddenMessageIds: conversationPreferences[activeConv.id]?.hiddenMessageIds ?? [],
      });
      setMobileShowThread(false);
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Obrolan gagal ditandai belum dibaca.');
    }
  };

  const handleClearConversation = async (conversationId: string) => {
    if (!window.confirm(
      'Bersihkan riwayat obrolan ini dari akunmu? Pesan lama akan disembunyikan di perangkat tertaut akunmu, tetapi tidak dihapus untuk peserta lain.'
    )) return;
    const conversation = conversationsWithFavorites.find((item) => item.id === conversationId);
    if (!conversation || conversationActionBusyId) return;
    const current = conversationPreferences[conversationId];
    setConversationActionBusyId(conversationId);
    setChatActionError(null);
    try {
      await onSetConversationPreference(conversationId, {
        pinned: conversation.pinned,
        archived: conversation.archived,
        markedUnread: false,
        starredMessageIds: [],
        hiddenMessageIds: [],
        clearedAtMs: Date.now(),
        deletedAtMs: current?.deletedAtMs ?? 0,
      });
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Riwayat obrolan gagal dibersihkan.');
    } finally {
      setConversationActionBusyId(null);
    }
  };

  const handleDeleteConversation = async (conversationId: string) => {
    if (!window.confirm(
      'Hapus obrolan ini dari daftar akunmu? Pesan tidak dihapus dari akun peserta lain. Obrolan akan muncul lagi jika ada pesan baru.'
    )) return;
    const conversation = conversationsWithFavorites.find((item) => item.id === conversationId);
    if (!conversation || conversationActionBusyId) return;
    const current = conversationPreferences[conversationId];
    setConversationActionBusyId(conversationId);
    setChatActionError(null);
    try {
      await onSetConversationPreference(conversationId, {
        pinned: false,
        archived: false,
        markedUnread: false,
        starredMessageIds: current?.starredMessageIds ?? [],
        hiddenMessageIds: current?.hiddenMessageIds ?? [],
        clearedAtMs: current?.clearedAtMs ?? 0,
        deletedAtMs: Date.now(),
      });
      if (activeConvId === conversationId) {
        setMobileShowThread(false);
        onSelectConversation('');
      }
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Obrolan gagal dihapus dari daftar.');
    } finally {
      setConversationActionBusyId(null);
    }
  };

  const handleCopyMessage = async (message: ChatMessage) => {
    const textToCopy =
      message.plaintext.trim() || message.mediaLabel || message.mediaAttachment?.fileName || '';
    if (!textToCopy) return;

    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopyFeedback({ messageId: message.id, label: 'Tersalin' });
    } catch {
      setCopyFeedback({ messageId: message.id, label: 'Gagal menyalin' });
    }

    window.setTimeout(() => {
      setCopyFeedback((current) => (current?.messageId === message.id ? null : current));
    }, 1800);
  };

  const handleToggleForwardConversation = (conversationId: string) => {
    setForwardingConversationIds((current) => current.includes(conversationId)
      ? current.filter((id) => id !== conversationId)
      : [...current, conversationId]);
    setForwardingError(null);
  };

  const handleForwardMessage = async () => {
    if (
      !forwardingMessage ||
      (!forwardingMessage.plaintext.trim() && !forwardingMessage.mediaAttachment) ||
      forwarding ||
      forwardingConversationIds.length === 0
    ) return;
    if (forwardingMessage.attachmentUploadState === 'uploading' || forwardingMessage.attachmentUploadState === 'failed') {
      setForwardingError(forwardingMessage.attachmentUploadState === 'uploading'
        ? 'Lampiran masih diunggah. Tunggu sampai unggahan selesai sebelum meneruskan.'
        : 'Lampiran gagal dikirim dan tidak dapat diteruskan.');
      return;
    }
    setForwarding(true);
    setForwardingError(null);
    let forwardedCount = 0;
    let attachmentFile: File | null = null;
    try {
      const forwardedText = forwardingMessage.plaintext.trim()
        ? `Diteruskan:\n${forwardingMessage.plaintext}`
        : '';
      if (forwardingMessage.mediaAttachment) {
        const attachment = forwardingMessage.mediaAttachment;
        const blob = await onDownloadAttachment({
          conversationId: forwardingMessage.conversationId,
          messageId: forwardingMessage.id,
          senderUid: forwardingMessage.senderId,
          attachment,
        });
        attachmentFile = new File([blob], attachment.fileName, {
          type: attachment.contentType,
        });
      }

      for (const conversationId of forwardingConversationIds) {
        const destination = conversationsWithFavorites.find((item) => item.id === conversationId);
        if (!destination) {
          setForwardingConversationIds((current) => current.filter((id) => id !== conversationId));
          throw new Error('Salah satu obrolan tujuan sudah tidak tersedia. Pilih kembali obrolan yang masih ada.');
        }

        if (attachmentFile && forwardingMessage.mediaAttachment) {
          const attachment = forwardingMessage.mediaAttachment;
          await onSendMessage({
            conversationId: destination.id,
            plaintext: forwardedText,
            kind: forwardingMessage.kind === 'voice' ? 'voice' : 'media',
            voiceDurationSec: forwardingMessage.voiceDurationSec,
            mediaLabel: attachment.fileName,
            mediaSizeKb: Math.max(1, Math.round(attachment.sizeBytes / 1024)),
            attachment: attachmentFile,
          });
        } else {
          await onSendMessage({
            conversationId: destination.id,
            plaintext: forwardedText,
            kind: 'text',
          });
        }
        forwardedCount += 1;
        setForwardingConversationIds((current) => current.filter((id) => id !== conversationId));
      }

      setForwardingMessage(null);
      setForwardingConversationIds([]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Terjadi kesalahan.';
      setForwardingError(forwardedCount > 0
        ? `${forwardedCount} obrolan berhasil menerima pesan. Pengiriman berikutnya gagal: ${reason} Pilih obrolan yang tersisa untuk melanjutkan.`
        : `Pesan gagal diteruskan: ${reason}`);
    } finally {
      setForwarding(false);
    }
  };

  const filteredConversations = useMemo(
    () => {
      const query = searchQuery.trim().toLocaleLowerCase();
      const matchingFilter = filterConversations(conversationsWithFavorites, {
        query: '',
        filter: filterKind,
      });
      const searchMatches = !query
        ? matchingFilter
        : matchingFilter.filter((conversation) => {
            const matchesNameOrLabel = filterConversations([conversation], {
              query,
              filter: 'all',
            }).length > 0;
            if (matchesNameOrLabel) return true;

            const preference = conversationPreferences[conversation.id];
            const clearedAtMs = preference?.clearedAtMs ?? 0;
            const hiddenIds = new Set(preference?.hiddenMessageIds ?? []);
            return (messagesByConv[conversation.id] ?? []).some((message) =>
              (message.createdAtMs ?? 0) > clearedAtMs &&
              !hiddenIds.has(message.id) &&
              `${message.plaintext} ${message.mediaLabel ?? ''}`
                .toLocaleLowerCase()
                .includes(query)
            );
          });

      return searchMatches.sort(
        (left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned))
      );
    },
    [conversationsWithFavorites, searchQuery, filterKind, messagesByConv, conversationPreferences]
  );

  const totalUnread = useMemo(() => getTotalUnreadCount(conversations), [conversations]);

  const activeConv =
    conversationsWithFavorites.find((c) => c.id === activeConvId) ??
    conversationsWithFavorites[0] ??
    null;
  const isGroupCreator = activeConv?.kind === 'group' && activeConv.creatorUid === account.accountId;
  const isGroupAdmin = activeConv?.kind === 'group' && (
    isGroupCreator || activeConv.adminUids?.includes(account.accountId) === true
  );
  const autoPreviewActiveConversationIdRef = useRef<string | null>(null);
  autoPreviewActiveConversationIdRef.current = activeConv?.id ?? null;
  const autoPreviewEnabledRef = useRef(autoDownloadMedia);
  autoPreviewEnabledRef.current = autoDownloadMedia;
  const activePeerUid = activeConv?.kind === 'direct'
    ? activeConv.participantIds?.find((participantUid) => participantUid !== account.accountId) ?? ''
    : '';
  const activePeerBlocked = Boolean(activePeerUid && blockedUserIds.includes(activePeerUid));
  const hiddenMessageIdSet = useMemo(
    () => new Set(activeConv ? conversationPreferences[activeConv.id]?.hiddenMessageIds ?? [] : []),
    [activeConv?.id, conversationPreferences]
  );
  const activeMessages = (activeConv ? messagesByConv[activeConv.id] ?? [] : []).filter(
    (message) =>
      !hiddenMessageIdSet.has(message.id) &&
      (message.createdAtMs ?? 0) > (activeConv ? conversationPreferences[activeConv.id]?.clearedAtMs ?? 0 : 0)
  );
  const messageThreadIsVisible = !isMobileViewport || mobileShowThread;
  const hasPendingAttachmentUploads = activeMessages.some(
    (message) => message.attachmentUploadState === 'uploading'
  );
  const [uploadClockMs, setUploadClockMs] = useState(() => Date.now());
  useEffect(() => {
    if (!hasPendingAttachmentUploads) return;
    const timer = window.setInterval(() => setUploadClockMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [hasPendingAttachmentUploads]);
  const anchoredMessageIndex = messageWindow?.conversationId === activeConv?.id
    ? activeMessages.findIndex((message) => message.id === messageWindow.firstMessageId)
    : -1;
  const visibleMessageStartIndex = anchoredMessageIndex >= 0
    ? anchoredMessageIndex
    : Math.max(0, activeMessages.length - CHAT_MESSAGE_RENDER_BATCH_SIZE);
  const visibleMessageEndIndex = Math.min(
    activeMessages.length,
    visibleMessageStartIndex + CHAT_MESSAGE_RENDER_WINDOW_SIZE
  );
  const visibleMessages = activeMessages.slice(visibleMessageStartIndex, visibleMessageEndIndex);
  const hasNewerLoadedMessages = visibleMessageEndIndex < activeMessages.length;
  const activeMessagesRef = useRef(activeMessages);
  activeMessagesRef.current = activeMessages;
  const activeConversationIdRef = useRef(activeConv?.id ?? null);
  activeConversationIdRef.current = activeConv?.id ?? null;
  const hasMoreMessagesRef = useRef(hasMoreMessages);
  hasMoreMessagesRef.current = hasMoreMessages;
  const autoPreviewMessageSignature = activeMessages
    .map((message) => `${message.id}:${message.attachmentUploadState ?? ''}:${message.mediaAttachment?.sizeBytes ?? ''}:${message.mediaAttachment?.contentType ?? ''}`)
    .join('|');

  useEffect(() => {
    if (autoPreviewConversationIdRef.current !== activeConv?.id) {
      for (const objectUrl of autoDownloadedPreviewUrlsRef.current.values()) {
        URL.revokeObjectURL(objectUrl);
      }
      autoDownloadedPreviewUrlsRef.current.clear();
      autoDownloadedPreviewBlobsRef.current.clear();
      setAutoDownloadedPreviewUrls({});
      autoPreviewConversationIdRef.current = activeConv?.id ?? null;
    }
  }, [activeConv?.id]);

  useEffect(() => {
    if (!autoDownloadMedia || !activeConv) {
      if (!autoDownloadMedia) {
        for (const objectUrl of autoDownloadedPreviewUrlsRef.current.values()) {
          URL.revokeObjectURL(objectUrl);
        }
        autoDownloadedPreviewUrlsRef.current.clear();
        autoDownloadedPreviewBlobsRef.current.clear();
        setAutoDownloadedPreviewUrls({});
      }
      return;
    }

    const attemptedIds = autoPreviewAttemptedByConversationRef.current.get(activeConv.id) ?? new Set<string>();
    autoPreviewAttemptedByConversationRef.current.set(activeConv.id, attemptedIds);
    const remainingPreviewSlots = AUTO_PREVIEW_IMAGES_PER_CONVERSATION - attemptedIds.size;
    if (remainingPreviewSlots <= 0) return;

    const eligibleMessages = activeMessages
      .filter((message) => {
        const attachment = message.mediaAttachment;
        return Boolean(
          !message.deletedForEveryone &&
          message.kind === 'media' &&
          message.attachmentUploadState !== 'uploading' &&
          message.attachmentUploadState !== 'failed' &&
          attachment &&
          attachment.sizeBytes <= AUTO_PREVIEW_IMAGE_SIZE_LIMIT_BYTES &&
          PREVIEWABLE_IMAGE_MIME_TYPES.includes(attachment.contentType.toLowerCase())
        );
      })
      .slice(-AUTO_PREVIEW_IMAGES_PER_CONVERSATION)
      .filter((message) => !attemptedIds.has(message.id))
      .slice(0, remainingPreviewSlots);
    if (eligibleMessages.length === 0) return;

    const controller = new AbortController();
    void (async () => {
      for (const message of eligibleMessages) {
        const attachment = message.mediaAttachment;
        if (!attachment || controller.signal.aborted) break;
        if (attemptedIds.has(message.id)) continue;
        if (attemptedIds.size >= AUTO_PREVIEW_IMAGES_PER_CONVERSATION) break;
        attemptedIds.add(message.id);
        try {
          const blob = await onDownloadAttachment({
            conversationId: activeConv.id,
            messageId: message.id,
            senderUid: message.senderId,
            attachment,
            signal: controller.signal,
          });
          if (controller.signal.aborted || autoPreviewActiveConversationIdRef.current !== activeConv.id) {
            attemptedIds.delete(message.id);
            continue;
          }
          if (!blob.type.toLowerCase().startsWith('image/')) continue;
          const objectUrl = URL.createObjectURL(blob);
          autoDownloadedPreviewUrlsRef.current.set(message.id, objectUrl);
          autoDownloadedPreviewBlobsRef.current.set(message.id, blob);
          setAutoDownloadedPreviewUrls((current) => ({ ...current, [message.id]: objectUrl }));
        } catch (error) {
          if (controller.signal.aborted || autoPreviewActiveConversationIdRef.current !== activeConv.id) {
            attemptedIds.delete(message.id);
          } else {
            console.warn('Automatic encrypted photo preview failed:', error);
          }
        }
      }
    })();

    return () => {
      if (
        autoPreviewActiveConversationIdRef.current !== activeConv.id ||
        !autoPreviewEnabledRef.current
      ) {
        controller.abort();
      }
    };
  }, [activeConv?.id, autoPreviewMessageSignature, autoDownloadMedia, onDownloadAttachment]);

  useEffect(
    () => () => {
      for (const objectUrl of autoDownloadedPreviewUrlsRef.current.values()) {
        URL.revokeObjectURL(objectUrl);
      }
      autoDownloadedPreviewUrlsRef.current.clear();
      autoDownloadedPreviewBlobsRef.current.clear();
    },
    []
  );
  const pinnedMessageIds = activeConv?.pinnedMessageIds ?? [];
  const pinnedMessages = useMemo(
    () =>
      pinnedMessageIds
        .map((messageId) => activeMessages.find((message) => message.id === messageId))
        .filter((message): message is ChatMessage => Boolean(message && !message.deletedForEveryone)),
    [pinnedMessageIds, activeMessages]
  );
  const starredMessageIds = activeConv
    ? conversationPreferences[activeConv.id]?.starredMessageIds ?? []
    : [];
  const starredMessageIdSet = useMemo(() => new Set(starredMessageIds), [starredMessageIds]);
  const starredMessages = useMemo(
    () =>
      activeMessages.filter(
        (message) => !message.deletedForEveryone && starredMessageIdSet.has(message.id)
      ),
    [activeMessages, starredMessageIdSet]
  );
  const sharedAttachments = useMemo(
    () =>
      activeMessages.filter(
        (message) =>
          Boolean(message.mediaAttachment) &&
          !message.deletedForEveryone &&
          (!message.expiresAtMs || message.expiresAtMs > Date.now())
      ),
    [activeMessages]
  );
  const sharedMediaCounts = useMemo(() => {
    const isPreviewable = (message: ChatMessage) => {
      const contentType = message.mediaAttachment?.contentType.toLowerCase() ?? '';
      return (
        PREVIEWABLE_IMAGE_MIME_TYPES.includes(contentType) ||
        PREVIEWABLE_VIDEO_MIME_TYPES.includes(contentType)
      );
    };
    return {
      media: sharedAttachments.filter(isPreviewable).length,
      documents: sharedAttachments.filter((message) => message.kind !== 'voice' && !isPreviewable(message)).length,
      voice: sharedAttachments.filter((message) => message.kind === 'voice').length,
    };
  }, [sharedAttachments]);
  const filteredSharedAttachments = useMemo(
    () =>
      sharedAttachments
        .filter((message) => {
          const contentType = message.mediaAttachment?.contentType.toLowerCase() ?? '';
          const isPreviewable =
            PREVIEWABLE_IMAGE_MIME_TYPES.includes(contentType) ||
            PREVIEWABLE_VIDEO_MIME_TYPES.includes(contentType);
          if (sharedMediaFilter === 'voice') return message.kind === 'voice';
          if (sharedMediaFilter === 'media') return isPreviewable;
          return message.kind !== 'voice' && !isPreviewable;
        })
        .slice()
        .reverse(),
    [sharedAttachments, sharedMediaFilter]
  );
  useEffect(() => {
    const updateDocumentVisibility = () => {
      setDocumentIsVisible(document.visibilityState === 'visible');
    };
    const mobileQuery = window.matchMedia('(max-width: 767px)');
    const updateViewportSize = () => setIsMobileViewport(mobileQuery.matches);
    document.addEventListener('visibilitychange', updateDocumentVisibility);
    mobileQuery.addEventListener('change', updateViewportSize);
    updateDocumentVisibility();
    updateViewportSize();
    return () => {
      document.removeEventListener('visibilitychange', updateDocumentVisibility);
      mobileQuery.removeEventListener('change', updateViewportSize);
    };
  }, []);
  useEffect(() => {
    if (!activeConv || !documentIsVisible || (isMobileViewport && !mobileShowThread)) return;
    onMarkConversationRead(activeConv.id);
  }, [
    activeConv?.id,
    activeMessages,
    documentIsVisible,
    isMobileViewport,
    mobileShowThread,
    onMarkConversationRead,
  ]);
  useLayoutEffect(() => {
    const previousConversationId = draftConversationIdRef.current;
    if (previousConversationId && previousConversationId !== activeConvId) {
      if (editingConversationIdRef.current === previousConversationId) {
        saveDraftForConversation(
          previousConversationId,
          preEditDraftsRef.current.get(previousConversationId) ?? ''
        );
        preEditDraftsRef.current.delete(previousConversationId);
        editingConversationIdRef.current = null;
      } else {
        saveDraftForConversation(previousConversationId, draftTextRef.current);
      }
    }
    const nextDraft = activeConvId
      ? draftsByConversationRef.current.get(activeConvId) ?? ''
      : '';
    draftConversationIdRef.current = activeConvId;
    draftTextRef.current = nextDraft;
    setDraftText(nextDraft);
    setShowSharedMedia(false);
    setShowStarredMessages(false);
    setSharedMediaFilter('media');
    setReplyJumpedMessageId(null);
    if (editingMessage) {
      setEditingMessage(null);
    }
  }, [activeConvId]);
  useEffect(() => {
    if (!replyJumpedMessageId) return;
    const timeoutId = window.setTimeout(() => setReplyJumpedMessageId(null), 2200);
    return () => window.clearTimeout(timeoutId);
  }, [replyJumpedMessageId]);
  const previousFeedSnapshotRef = useRef({
    conversationId: activeConvId,
    lastMessageId: activeMessages.at(-1)?.id ?? null,
  });
  const latestOpenedConversationRef = useRef<string | null>(null);
  const activeSearchMatches = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase();
    if (!query) return [];
    return activeMessages.filter(
      (message) =>
        !message.deletedForEveryone &&
        `${message.plaintext} ${message.mediaLabel ?? ''}`
          .toLocaleLowerCase()
          .includes(query)
    );
  }, [activeMessages, searchQuery]);
  const activeSearchMatchIndex = activeSearchMatches.findIndex(
    (message) => message.id === searchHitId
  );

  const scrollToSearchMatch = (index: number) => {
    if (activeSearchMatches.length === 0) return;
    const wrappedIndex = (index + activeSearchMatches.length) % activeSearchMatches.length;
    const match = activeSearchMatches[wrappedIndex];
    setSearchHitId(match.id);
    const messageIndex = activeMessages.findIndex((message) => message.id === match.id);
    if (messageIndex < visibleMessageStartIndex || messageIndex >= visibleMessageEndIndex) {
      const firstVisibleIndex = Math.max(
        0,
        Math.min(messageIndex - 30, activeMessages.length - CHAT_MESSAGE_RENDER_WINDOW_SIZE)
      );
      const firstVisibleMessage = activeMessages[firstVisibleIndex];
      if (firstVisibleMessage && activeConv) {
        setMessageWindow({ conversationId: activeConv.id, firstMessageId: firstVisibleMessage.id });
        setPendingMessageJumpId(match.id);
      }
      return;
    }
    const target = Array.from(
      document.querySelectorAll<HTMLElement>('[data-message-id]')
    ).find((element) => element.dataset.messageId === match.id);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  useEffect(() => {
    const previous = previousFeedSnapshotRef.current;
    const conversationChanged = previous.conversationId !== activeConvId;
    if (!messageThreadIsVisible) {
      latestOpenedConversationRef.current = null;
      pendingOpenAtLatestConversationRef.current = null;
      previousFeedSnapshotRef.current = {
        conversationId: activeConvId,
        lastMessageId: activeMessages.at(-1)?.id ?? null,
      };
      return;
    }
    const openingConversationAtLatest = Boolean(
      activeConvId && latestOpenedConversationRef.current !== activeConvId
    );
    const previousTailIndex = previous.lastMessageId
      ? activeMessages.findIndex((message) => message.id === previous.lastMessageId)
      : -1;
    const addedMessages = conversationChanged || previousTailIndex < 0
      ? []
      : activeMessages.slice(previousTailIndex + 1);
    previousFeedSnapshotRef.current = {
      conversationId: activeConvId,
      lastMessageId: activeMessages.at(-1)?.id ?? null,
    };

    if (openingConversationAtLatest) {
      if (activeMessages.length === 0 || !activeConv) return;
      latestOpenedConversationRef.current = activeConv.id;
      const latestWindowStart = Math.max(
        0,
        activeMessages.length - CHAT_MESSAGE_RENDER_WINDOW_SIZE
      );
      const latestWindowFirstMessage = activeMessages[latestWindowStart];
      if (latestWindowFirstMessage) {
        setMessageWindow({
          conversationId: activeConv.id,
          firstMessageId: latestWindowFirstMessage.id,
        });
      }
      pendingOpenAtLatestConversationRef.current = activeConv.id;
      isNearMessageFeedBottomRef.current = true;
      setNewMessagesWhileReading(0);
      return;
    }

    const hasOwnMessage = addedMessages.some(
      (message) => message.senderId === 'self' || message.senderId === account.accountId
    );
    const newIncomingCount = addedMessages.filter(
      (message) =>
        message.senderId !== 'self' &&
        message.senderId !== account.accountId &&
        message.senderId !== 'system'
    ).length;

    if (!conversationChanged && hasNewerLoadedMessages && !hasOwnMessage) {
      if (newIncomingCount > 0) {
        setNewMessagesWhileReading((count) => count + newIncomingCount);
      }
      return;
    }

    if (conversationChanged || isNearMessageFeedBottomRef.current || hasOwnMessage) {
      if (hasOwnMessage && hasNewerLoadedMessages && activeConv) {
        const latestWindowStart = Math.max(
          0,
          activeMessages.length - CHAT_MESSAGE_RENDER_WINDOW_SIZE
        );
        const latestWindowFirstMessage = activeMessages[latestWindowStart];
        if (latestWindowFirstMessage) {
          setMessageWindow({
            conversationId: activeConv.id,
            firstMessageId: latestWindowFirstMessage.id,
          });
        }
      }
      isNearMessageFeedBottomRef.current = true;
      setNewMessagesWhileReading(0);
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
      return;
    }

    if (newIncomingCount > 0) {
      setNewMessagesWhileReading((count) => count + newIncomingCount);
    }
  }, [
    activeMessages.length,
    activeMessages.at(-1)?.id,
    activeConv?.id,
    activeConvId,
    isMobileViewport,
    messageThreadIsVisible,
    mobileShowThread,
    account.accountId,
  ]);

  useLayoutEffect(() => {
    const conversationId = pendingOpenAtLatestConversationRef.current;
    if (!conversationId || conversationId !== activeConvId || activeMessages.length === 0) return;
    const feed = messageFeedRef.current;
    if (!feed) return;
    feed.scrollTop = feed.scrollHeight;
    pendingOpenAtLatestConversationRef.current = null;
  }, [
    activeConvId,
    activeMessages.length,
    messageWindow,
    visibleMessageStartIndex,
    visibleMessageEndIndex,
  ]);

  useEffect(() => {
    if (
      !pendingSearchTarget ||
      activeConvId !== pendingSearchTarget.conversationId ||
      !activeMessages.some((message) => message.id === pendingSearchTarget.messageId)
    ) {
      return;
    }

    const targetIndex = activeMessages.findIndex((message) => message.id === pendingSearchTarget.messageId);
    if (targetIndex < visibleMessageStartIndex || targetIndex >= visibleMessageEndIndex) {
      const firstVisibleIndex = Math.max(
        0,
        Math.min(targetIndex - 30, activeMessages.length - CHAT_MESSAGE_RENDER_WINDOW_SIZE)
      );
      const firstMessage = activeMessages[firstVisibleIndex];
      if (firstMessage) {
        setMessageWindow({ conversationId: pendingSearchTarget.conversationId, firstMessageId: firstMessage.id });
      }
      return;
    }

    const target = Array.from(
      document.querySelectorAll<HTMLElement>('[data-message-id]')
    ).find((element) => element.dataset.messageId === pendingSearchTarget.messageId);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setSearchHitId(pendingSearchTarget.messageId);
    setPendingSearchTarget(null);
  }, [pendingSearchTarget, activeConvId, activeMessages, visibleMessageStartIndex, visibleMessageEndIndex]);

  useEffect(() => {
    if (!recordingVoice) {
      setVoiceSec(0);
      return;
    }
    const timer = window.setInterval(() => {
      setVoiceSec((seconds) => Math.min(seconds + 1, MAX_VOICE_DURATION_SECONDS));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [recordingVoice]);

  useEffect(() => {
    if (
      recordingVoice &&
      voiceSec >= MAX_VOICE_DURATION_SECONDS &&
      mediaRecorderRef.current?.state === 'recording'
    ) {
      mediaRecorderRef.current.stop();
    }
  }, [recordingVoice, voiceSec]);

  useEffect(() => {
    componentMountedRef.current = true;
    return () => {
      componentMountedRef.current = false;
      cancelVoiceRecordingRef.current = true;
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  useEffect(() => {
    if (!showSafetyModal || !activeConv) return;
    let mounted = true;
    computeSafetyNumber(localFingerprint, activeConv.peerPublicKeyFingerprint).then((num) => {
      if (mounted) setSafetyNumber(num);
    });
    return () => {
      mounted = false;
    };
  }, [showSafetyModal, activeConv, localFingerprint]);

  useEffect(() => {
    setUnsavedNameDraft(unsavedPeer?.peerProfileName ?? '');
    setUnsavedFeedback(null);
  }, [activeConv?.id, unsavedPeer?.peerUid, unsavedPeer?.peerProfileName]);

  const handleOpenContactModal = (view: ContactModalView = 'list') => {
    setNewModalView(view);
    setShowNewModal(true);
  };

  const handleSelectConv = (id: string) => {
    onCloseAkuAi();
    if (id !== activeConvId) setReplyingTo(null);
    onSelectConversation(id);
    setMobileShowThread(true);
    setShowProductPicker(false);
    setInspectedMsgId(null);
  };

  const openConversationContextMenu = (conversationId: string, x: number, y: number) => {
    const menuWidth = 248;
    const menuHeight = 260;
    const edge = 8;
    let left = x + 6;
    if (left + menuWidth > window.innerWidth - edge) left = x - menuWidth - 6;
    left = Math.max(edge, Math.min(left, window.innerWidth - menuWidth - edge));
    let top = y + 6;
    if (top + menuHeight > window.innerHeight - edge) top = y - menuHeight - 6;
    top = Math.max(edge, Math.min(top, window.innerHeight - menuHeight - edge));
    setConversationActionMenu({ conversationId, top, left });
  };

  const clearConversationLongPress = () => {
    if (conversationLongPressTimerRef.current !== null) {
      window.clearTimeout(conversationLongPressTimerRef.current);
      conversationLongPressTimerRef.current = null;
    }
    conversationLongPressStartRef.current = null;
  };

  const startConversationLongPress = (
    conversationId: string,
    pointer: { pointerType: string; clientX: number; clientY: number }
  ) => {
    if (pointer.pointerType !== 'touch') return;
    clearConversationLongPress();
    suppressConversationClickRef.current = false;
    if (suppressConversationClickTimerRef.current !== null) {
      window.clearTimeout(suppressConversationClickTimerRef.current);
      suppressConversationClickTimerRef.current = null;
    }
    conversationLongPressStartRef.current = { x: pointer.clientX, y: pointer.clientY };
    conversationLongPressTimerRef.current = window.setTimeout(() => {
      conversationLongPressTimerRef.current = null;
      suppressConversationClickRef.current = true;
      suppressConversationClickTimerRef.current = window.setTimeout(() => {
        suppressConversationClickRef.current = false;
        suppressConversationClickTimerRef.current = null;
      }, 1200);
      openConversationContextMenu(conversationId, pointer.clientX, pointer.clientY);
    }, 550);
  };

  const moveConversationLongPress = (pointer: { clientX: number; clientY: number }) => {
    const start = conversationLongPressStartRef.current;
    if (!start) return;
    if (Math.hypot(pointer.clientX - start.x, pointer.clientY - start.y) > 12) {
      clearConversationLongPress();
    }
  };

  const markConversationUnreadById = async (conversationId: string) => {
    const conversation = conversationsWithFavorites.find((item) => item.id === conversationId);
    if (!conversation) return;
    setChatActionError(null);
    try {
      await onSetConversationPreference(conversationId, {
        pinned: conversation.pinned,
        archived: conversation.archived,
        markedUnread: true,
        starredMessageIds: conversationPreferences[conversationId]?.starredMessageIds ?? [],
        hiddenMessageIds: conversationPreferences[conversationId]?.hiddenMessageIds ?? [],
      });
      if (conversationId === activeConvId) setMobileShowThread(false);
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Obrolan gagal ditandai belum dibaca.');
    }
  };

  const toggleConversationMuteById = async (conversationId: string) => {
    if (changingMute) return;
    setChangingMute(true);
    setChatActionError(null);
    try {
      await onSetConversationMuted(
        conversationId,
        !mutedConversationIds.includes(conversationId)
      );
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Pengaturan notifikasi obrolan gagal disimpan.');
    } finally {
      setChangingMute(false);
    }
  };

  const toggleConversationBlockById = async (peerUid: string) => {
    if (!peerUid || changingBlock) return;
    setChangingBlock(true);
    setChatActionError(null);
    try {
      await onSetUserBlocked(peerUid, !blockedUserIds.includes(peerUid));
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Pengaturan blokir gagal disimpan.');
    } finally {
      setChangingBlock(false);
    }
  };

  const handleSubmitText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeConv || !draftText.trim() || sending) return;
    if (activePeerBlocked && !editingMessage) {
      setChatActionError('Kontak ini diblokir. Buka blokir dulu untuk mengirim pesan.');
      return;
    }
    const sendingConversationId = activeConv.id;
    const isEditing = Boolean(editingMessage);
    const content = draftText.trim();
    setSending(true);
    try {
      setChatActionError(null);
      if (editingMessage) {
        if (!onEditMessage) throw new Error('Fitur edit pesan tidak tersedia pada sesi ini.');
        await onEditMessage(editingMessage, content);
        setEditingMessage(null);
        preEditDraftsRef.current.delete(sendingConversationId);
        editingConversationIdRef.current = null;
      } else {
        onTypingChange(activeConv.id, false);
        const pendingKey = JSON.stringify([
          sendingConversationId,
          content,
          replyingTo?.id ?? '',
        ]);
        const previousMessageId = pendingTextMessageIdsRef.current.get(pendingKey);
        const clientMessageId = previousMessageId ??
          `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
        if (!previousMessageId && pendingTextMessageIdsRef.current.size >= 50) {
          const oldestPendingKey = pendingTextMessageIdsRef.current.keys().next().value;
          if (oldestPendingKey) pendingTextMessageIdsRef.current.delete(oldestPendingKey);
        }
        if (!previousMessageId) pendingTextMessageIdsRef.current.set(pendingKey, clientMessageId);
        await onSendMessage({
          conversationId: activeConv.id,
          plaintext: content,
          clientMessageId,
          retryExistingClientMessage: Boolean(previousMessageId),
          kind: 'text',
          ...(replyingTo
            ? {
                replyTo: {
                  messageId: replyingTo.id,
                  senderName: replyingTo.senderName,
                  excerpt:
                    replyingTo.plaintext ||
                    replyingTo.mediaLabel ||
                    replyingTo.mediaAttachment?.fileName ||
                    'Pesan',
                },
              }
            : {}),
        });
        pendingTextMessageIdsRef.current.delete(pendingKey);
        setReplyingTo(null);
      }
      if (activeConvId === sendingConversationId) {
        setActiveDraftText('');
      } else if (!isEditing) {
        draftsByConversationRef.current.delete(sendingConversationId);
      }
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Pesan gagal disimpan.');
    } finally {
      setSending(false);
    }
  };

  const handleStartVoiceRecording = async () => {
    if (!activeConv || recordingVoice || sending) return;
    if (activePeerBlocked) {
      setChatActionError('Kontak ini diblokir. Buka blokir dulu untuk mengirim pesan suara.');
      return;
    }
    setAttachmentError(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setAttachmentError('Browser ini tidak mendukung perekaman suara.');
      return;
    }

    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!componentMountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      mediaStreamRef.current = stream;
      const supportedMimeType = [
        'audio/webm;codecs=opus',
        'audio/ogg;codecs=opus',
        'audio/mp4',
      ].find((mimeType) => MediaRecorder.isTypeSupported(mimeType));
      const recorder = new MediaRecorder(stream, {
        ...(supportedMimeType ? { mimeType: supportedMimeType } : {}),
        audioBitsPerSecond: VOICE_RECORDING_BITRATE,
      });
      voiceChunksRef.current = [];
      voiceBytesRef.current = 0;
      voiceStartTimeRef.current = Date.now();
      voiceConversationIdRef.current = activeConv.id;
      cancelVoiceRecordingRef.current = false;
      mediaRecorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size === 0) return;
        if (voiceBytesRef.current + event.data.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
          cancelVoiceRecordingRef.current = true;
          if (componentMountedRef.current) {
            setAttachmentError(`Rekaman mencapai batas lampiran ${MAX_CHAT_ATTACHMENT_SIZE_MIB} MiB dan dihentikan.`);
          }
          if (recorder.state === 'recording') recorder.stop();
          return;
        }
        voiceBytesRef.current += event.data.size;
        voiceChunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        cancelVoiceRecordingRef.current = true;
        if (componentMountedRef.current) {
          setAttachmentError('Perekaman suara terhenti karena kesalahan.');
        }
        if (recorder.state !== 'inactive') recorder.stop();
      };
      recorder.onstop = () => {
        const chunks = voiceChunksRef.current;
        const canceled = cancelVoiceRecordingRef.current;
        const conversationId = voiceConversationIdRef.current;
        const duration = Math.max(
          1,
          Math.min(
            MAX_VOICE_DURATION_SECONDS,
            Math.round((Date.now() - voiceStartTimeRef.current) / 1000)
          )
        );
        voiceChunksRef.current = [];
        voiceBytesRef.current = 0;
        voiceConversationIdRef.current = null;
        mediaRecorderRef.current = null;
        mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
        mediaStreamRef.current = null;
        cancelVoiceRecordingRef.current = false;
        if (componentMountedRef.current) setRecordingVoice(false);
        if (canceled) return;

        const recorded = new Blob(chunks, {
          type: recorder.mimeType || chunks[0]?.type || 'audio/webm',
        });
        if (!recorded.size || !conversationId) {
          setAttachmentError('Rekaman suara kosong atau tidak dapat diproses.');
          return;
        }
        if (recorded.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
          setAttachmentError(`Rekaman melebihi batas lampiran ${MAX_CHAT_ATTACHMENT_SIZE_MIB} MiB.`);
          return;
        }

        const mimeType = recorded.type.split(';', 1)[0] || 'audio/webm';
        const extension =
          mimeType === 'audio/ogg' ? 'ogg' : mimeType === 'audio/mp4' ? 'm4a' : 'webm';
        const file = new File([recorded], `voice-${Date.now()}.${extension}`, {
          type: mimeType,
        });
        setSending(true);
        setSendingAttachment({
          name: file.name,
          sizeBytes: file.size,
          index: 1,
          total: 1,
          conversationId,
          phase: 'preparing',
          progressPercent: null,
        });
        void onSendMessage({
          conversationId,
          plaintext: '',
          kind: 'voice',
          voiceDurationSec: duration,
          attachment: file,
          onAttachmentProgress: (phase, progress) => {
            if (componentMountedRef.current) {
              setSendingAttachment((current) => current ? {
                ...current,
                phase,
                progressPercent: progress && progress.totalBytes > 0
                  ? Math.min(100, Math.round((progress.uploadedBytes / progress.totalBytes) * 100))
                  : null,
              } : current);
            }
          },
          ...(replyingTo
            ? {
                replyTo: {
                  messageId: replyingTo.id,
                  senderName: replyingTo.senderName,
                  excerpt:
                    replyingTo.plaintext ||
                    replyingTo.mediaLabel ||
                    replyingTo.mediaAttachment?.fileName ||
                    'Pesan',
                },
              }
            : {}),
        })
          .then(() => {
            if (componentMountedRef.current) setReplyingTo(null);
          })
          .catch((error: unknown) => {
            console.error('Failed to send encrypted voice message:', error);
            if (componentMountedRef.current) {
              setAttachmentError(
                error instanceof Error ? error.message : 'Pesan suara gagal dikirim.'
              );
            }
          })
          .finally(() => {
            if (componentMountedRef.current) {
              setSending(false);
              setSendingAttachment(null);
            }
          });
      };
      recorder.start(250);
      setVoiceSec(0);
      setRecordingVoice(true);
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
      mediaRecorderRef.current = null;
      if (!componentMountedRef.current) return;
      console.error('Failed to start voice recording:', error);
      setAttachmentError(
        error instanceof Error ? error.message : 'Tidak dapat memulai perekaman suara.'
      );
    }
  };

  const handleStopAndSendVoice = () => {
    const recorder = mediaRecorderRef.current;
    if (recorder?.state === 'recording') recorder.stop();
  };

  const handleCancelVoiceRecording = () => {
    cancelVoiceRecordingRef.current = true;
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
      return;
    }
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
    mediaRecorderRef.current = null;
    voiceChunksRef.current = [];
    voiceBytesRef.current = 0;
    voiceConversationIdRef.current = null;
    cancelVoiceRecordingRef.current = false;
    setRecordingVoice(false);
  };

  const handleAttachFiles = async (files: File[]) => {
    if (!files.length || !activeConv) return;
    if (sending) {
      setAttachmentError('Tunggu pengiriman lampiran yang sedang berjalan selesai dulu.');
      return;
    }
    if (activePeerBlocked) {
      setChatActionError('Kontak ini diblokir. Buka blokir dulu untuk mengirim lampiran.');
      return;
    }

    if (files.length > MAX_CHAT_ATTACHMENT_FILES_PER_BATCH) {
      setAttachmentError(`Pilih maksimal ${MAX_CHAT_ATTACHMENT_FILES_PER_BATCH} berkas sekaligus.`);
      return;
    }
    const oversizedFile = files.find((file) => file.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES);
    if (oversizedFile) {
      setAttachmentError(`"${oversizedFile.name}" melebihi batas ${MAX_CHAT_ATTACHMENT_SIZE_MIB} MiB per berkas.`);
      return;
    }
    const batchSize = files.reduce((total, file) => total + file.size, 0);
    if (batchSize > MAX_CHAT_ATTACHMENT_BATCH_SIZE_BYTES) {
      setAttachmentError(`Total pilihan melebihi batas ${MAX_CHAT_ATTACHMENT_SIZE_MIB} MiB per pengiriman. Pilih lebih sedikit berkas.`);
      return;
    }

    const conversationId = activeConv.id;
    const replyTo = replyingTo
      ? {
          messageId: replyingTo.id,
          senderName: replyingTo.senderName,
          excerpt:
            replyingTo.plaintext ||
            replyingTo.mediaLabel ||
            replyingTo.mediaAttachment?.fileName ||
            'Pesan',
        }
      : undefined;
    setAttachmentError(null);
    setSending(true);
    let sentCount = 0;
    const failedItems: FailedAttachmentRetry[] = [];
    try {
      for (const [index, file] of files.entries()) {
        const clientMessageId = `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
        setSendingAttachment({
          name: file.name,
          sizeBytes: file.size,
          index: index + 1,
          total: files.length,
          conversationId,
          phase: 'preparing',
          progressPercent: null,
        });
        try {
          await onSendMessage({
            conversationId,
            plaintext: '',
            clientMessageId,
            kind: 'media',
            mediaLabel: file.name,
            mediaSizeKb: Math.max(1, Math.round(file.size / 1024)),
            attachment: file,
            onAttachmentProgress: (phase, progress) => {
              setSendingAttachment((current) =>
                current?.conversationId === conversationId && current.index === index + 1
                  ? {
                      ...current,
                      phase,
                      progressPercent: progress && progress.totalBytes > 0
                        ? Math.min(100, Math.round((progress.uploadedBytes / progress.totalBytes) * 100))
                        : null,
                    }
                  : current
              );
            },
            ...(replyTo ? { replyTo } : {}),
          });
          sentCount += 1;
        } catch (error) {
          console.error('Failed to send encrypted chat attachment:', error);
          failedItems.push({
            file,
            messageId: clientMessageId,
            conversationId,
            ...(replyTo ? { replyTo } : {}),
          });
        }
      }
      if (sentCount > 0) setReplyingTo(null);
      if (failedItems.length) {
        setFailedAttachmentRetries((current) => [...current, ...failedItems]);
        setAttachmentError(
          `Berhasil mengirim ${sentCount} dari ${files.length} berkas. ${failedItems.length} berkas gagal dan bisa dicoba lagi.`
        );
      }
    } finally {
      setSending(false);
      setSendingAttachment(null);
    }
  };

  const handleAttachFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    void handleAttachFiles(files);
  };

  const handleRequestAttachmentRetry = (message: ChatMessage) => {
    if (
      sending ||
      message.senderId !== account.accountId ||
      (message.attachmentUploadState !== 'failed' && !isStaleAttachmentUpload(message)) ||
      !message.mediaAttachment
    ) {
      return;
    }
    retryAttachmentMessageIdRef.current = message.id;
    if (retryAttachmentInputRef.current) {
      retryAttachmentInputRef.current.value = '';
      retryAttachmentInputRef.current.accept = message.kind === 'voice' ? 'audio/*' : '';
    }
    retryAttachmentInputRef.current?.click();
  };

  const handleRetryAttachmentFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0] ?? null;
    const messageId = retryAttachmentMessageIdRef.current;
    event.currentTarget.value = '';
    retryAttachmentMessageIdRef.current = null;
    if (!file || !messageId || !activeConv) return;
    const message = activeMessages.find((item) => item.id === messageId);
    if (!message || message.conversationId !== activeConv.id) {
      setAttachmentError('Pesan gagal tidak lagi tersedia di obrolan ini.');
      return;
    }
    if (
      message.senderId !== account.accountId ||
      (message.attachmentUploadState !== 'failed' && !isStaleAttachmentUpload(message))
    ) return;
    if (message.expiresAtMs && message.expiresAtMs <= Date.now()) {
      setAttachmentError('Masa berlaku pesan sudah habis; lampiran tidak dapat dikirim ulang.');
      return;
    }
    if (message.kind === 'voice' && !file.type.toLowerCase().startsWith('audio/')) {
      setAttachmentError('Pilih berkas audio untuk mencoba ulang pesan suara.');
      return;
    }
    if (file.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
      setAttachmentError(`Berkas melebihi batas ${MAX_CHAT_ATTACHMENT_SIZE_MIB} MiB.`);
      return;
    }
    if (activePeerBlocked) {
      setChatActionError('Kontak ini diblokir. Buka blokir dulu untuk mengirim lampiran.');
      return;
    }

    setSending(true);
    setAttachmentError(null);
    setSendingAttachment({
      name: file.name,
      sizeBytes: file.size,
      index: 1,
      total: 1,
      conversationId: activeConv.id,
      phase: 'preparing',
      progressPercent: null,
    });
    void onSendMessage({
      conversationId: activeConv.id,
      plaintext: message.plaintext,
      clientMessageId: message.id,
      kind: message.kind === 'voice' ? 'voice' : 'media',
      voiceDurationSec: message.voiceDurationSec,
      mediaLabel: file.name,
      mediaSizeKb: Math.max(1, Math.round(file.size / 1024)),
      attachment: file,
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      onAttachmentProgress: (phase, progress) => {
        setSendingAttachment((current) =>
          current?.conversationId === activeConv.id && current.index === 1
            ? {
                ...current,
                phase,
                progressPercent: progress && progress.totalBytes > 0
                  ? Math.min(100, Math.round((progress.uploadedBytes / progress.totalBytes) * 100))
                  : null,
              }
            : current
        );
      },
    }).then(() => {
      setFailedAttachmentRetries((current) => current.filter((item) => item.messageId !== message.id));
    }).catch((error: unknown) => {
      console.error('Failed to retry encrypted chat attachment from message:', error);
      setFailedAttachmentRetries((current) => current.some((item) => item.messageId === message.id)
        ? current
        : [...current, {
            file,
            messageId: message.id,
            conversationId: message.conversationId,
            ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          }]);
      setAttachmentError(error instanceof Error ? error.message : 'Lampiran gagal dikirim ulang.');
    }).finally(() => {
      setSending(false);
      setSendingAttachment(null);
    });
  };

  const handleThreadDragOver = (event: React.DragEvent<HTMLElement>) => {
    if (!Array.from(event.dataTransfer.types).includes('Files')) return;
    event.preventDefault();
    if (akuAiOpen) {
      event.dataTransfer.dropEffect = 'none';
      return;
    }
    event.dataTransfer.dropEffect = !activeConv || sending || activePeerBlocked ? 'none' : 'copy';
    setIsDraggingAttachment(Boolean(activeConv));
  };

  const handleThreadDragLeave = (event: React.DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsDraggingAttachment(false);
    }
  };

  const handleThreadDrop = (event: React.DragEvent<HTMLElement>) => {
    if (!Array.from(event.dataTransfer.types).includes('Files')) return;
    event.preventDefault();
    setIsDraggingAttachment(false);
    if (akuAiOpen || !activeConv) return;
    void handleAttachFiles(Array.from(event.dataTransfer.files));
  };

  const handleRetryFailedAttachments = async () => {
    if (!activeConv || sending) return;
    const retryItems = failedAttachmentRetries.filter((item) => item.conversationId === activeConv.id);
    if (retryItems.length === 0) return;

    setSending(true);
    setAttachmentError(null);
    const failedAgain: FailedAttachmentRetry[] = [];
    const retryIds = new Set(retryItems.map((item) => item.messageId));
    let succeeded = 0;
    try {
      for (const [index, item] of retryItems.entries()) {
        setSendingAttachment({
          name: item.file.name,
          sizeBytes: item.file.size,
          index: index + 1,
          total: retryItems.length,
          conversationId: item.conversationId,
          phase: 'preparing',
          progressPercent: null,
        });
        try {
          await onSendMessage({
            conversationId: item.conversationId,
            plaintext: '',
            clientMessageId: item.messageId,
            kind: 'media',
            mediaLabel: item.file.name,
            mediaSizeKb: Math.max(1, Math.round(item.file.size / 1024)),
            attachment: item.file,
            ...(item.replyTo ? { replyTo: item.replyTo } : {}),
            onAttachmentProgress: (phase, progress) => {
              setSendingAttachment((current) =>
                current?.conversationId === item.conversationId && current.index === index + 1
                  ? {
                      ...current,
                      phase,
                      progressPercent: progress && progress.totalBytes > 0
                        ? Math.min(100, Math.round((progress.uploadedBytes / progress.totalBytes) * 100))
                        : null,
                    }
                  : current
              );
            },
          });
          succeeded += 1;
        } catch (error) {
          console.error('Failed to retry encrypted chat attachment:', error);
          failedAgain.push(item);
        }
      }

      setFailedAttachmentRetries((current) => [
        ...current.filter((item) => !retryIds.has(item.messageId)),
        ...failedAgain,
      ]);
      setAttachmentError(failedAgain.length > 0
        ? `${succeeded} berkas berhasil dicoba lagi; ${failedAgain.length} masih gagal.`
        : `${succeeded} berkas berhasil dikirim.`);
    } finally {
      setSending(false);
      setSendingAttachment(null);
    }
  };

  const handleDownloadAttachment = async (message: ChatMessage) => {
    if (!activeConv || !message.mediaAttachment || downloadingAttachmentId) return;
    if (message.attachmentUploadState === 'uploading') {
      setAttachmentError('Lampiran masih diunggah pengirim. Coba unduh lagi sebentar.');
      return;
    }
    if (message.attachmentUploadState === 'failed') {
      setAttachmentError('Pengiriman lampiran gagal. Minta pengirim mencoba mengirim ulang.');
      return;
    }
    setAttachmentError(null);
    let fileSink: SaveFileWritable | null = null;
    const pickerWindow = window as Window & { showSaveFilePicker?: SaveFilePicker };
    if (
      onDownloadAttachmentToSink &&
      message.mediaAttachment.chunkedEncryptionVersion === 1 &&
      message.mediaAttachment.sizeBytes >= STREAM_TO_FILE_DOWNLOAD_THRESHOLD_BYTES &&
      pickerWindow.showSaveFilePicker
    ) {
      try {
        const fileHandle = await pickerWindow.showSaveFilePicker({
          suggestedName: message.mediaAttachment.fileName,
        });
        const writableFile = await fileHandle.createWritable();
        fileSink = {
          write: (chunk) => writableFile.write(chunk),
          close: () => writableFile.close(),
          abort: (reason) => writableFile.abort(reason),
        };
      } catch (error) {
        if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError') {
          return;
        }
        setAttachmentError(error instanceof Error ? error.message : 'Tidak dapat menyiapkan berkas untuk diunduh.');
        return;
      }
    }
    setDownloadingAttachmentId(message.id);
    setDownloadProgressPercent(0);
    const controller = new AbortController();
    downloadAbortControllerRef.current = controller;
    try {
      const onProgress = ({ downloadedBytes, totalBytes }: { downloadedBytes: number; totalBytes: number }) => {
        setDownloadProgressPercent(
          totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 100
        );
      };
      if (fileSink && onDownloadAttachmentToSink) {
        await onDownloadAttachmentToSink({
          conversationId: activeConv.id,
          messageId: message.id,
          senderUid: message.senderId,
          attachment: message.mediaAttachment,
          sink: fileSink,
          onProgress,
          signal: controller.signal,
        });
        return;
      }
      const blob = await onDownloadAttachment({
        conversationId: activeConv.id,
        messageId: message.id,
        senderUid: message.senderId,
        attachment: message.mediaAttachment,
        onProgress,
        signal: controller.signal,
      });
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = message.mediaAttachment.fileName;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (error) {
      console.error('Failed to download encrypted chat attachment:', error);
      if (!(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')) {
        setAttachmentError(
          error instanceof Error ? error.message : 'Lampiran gagal diunduh.'
        );
      }
    } finally {
      if (downloadAbortControllerRef.current === controller) {
        downloadAbortControllerRef.current = null;
      }
      setDownloadingAttachmentId(null);
      setDownloadProgressPercent(null);
    }
  };

  const handlePreviewAttachment = async (message: ChatMessage) => {
    if (!message.mediaAttachment || downloadingAttachmentId) return;
    if (message.attachmentUploadState === 'uploading') {
      setAttachmentError('Lampiran masih diunggah pengirim. Coba buka lagi sebentar.');
      return;
    }
    if (message.attachmentUploadState === 'failed') {
      setAttachmentError('Pengiriman lampiran gagal. Minta pengirim mencoba mengirim ulang.');
      return;
    }
    const contentType = message.mediaAttachment.contentType.toLowerCase();
    const mediaKind = PREVIEWABLE_IMAGE_MIME_TYPES.includes(contentType)
      ? 'image'
      : PREVIEWABLE_VIDEO_MIME_TYPES.includes(contentType)
        ? 'video'
        : null;
    if (!mediaKind) return;
    setAttachmentError(null);
    setDownloadingAttachmentId(message.id);
    setDownloadProgressPercent(0);
    const controller = new AbortController();
    downloadAbortControllerRef.current = controller;
    try {
      const blob = await onDownloadAttachment({
        conversationId: message.conversationId,
        messageId: message.id,
        senderUid: message.senderId,
        attachment: message.mediaAttachment,
          signal: controller.signal,
        onProgress: ({ downloadedBytes, totalBytes }) => {
          setDownloadProgressPercent(
            totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 100
          );
        },
      });
      if (mediaKind === 'image' ? !blob.type.startsWith('image/') : !blob.type.startsWith('video/')) {
        throw new Error('Format media ini belum bisa dipratinjau. Coba unduh berkasnya.');
      }
      setMediaPreview({
        objectUrl: URL.createObjectURL(blob),
        fileName: message.mediaAttachment.fileName,
        mediaKind,
      });
    } catch (error) {
      console.error('Failed to preview encrypted chat media:', error);
      if (!(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')) {
        setAttachmentError(error instanceof Error ? error.message : 'Media gagal dibuka.');
      }
    } finally {
      if (downloadAbortControllerRef.current === controller) {
        downloadAbortControllerRef.current = null;
      }
      setDownloadingAttachmentId(null);
      setDownloadProgressPercent(null);
    }
  };

  const handleJumpToMessage = async (messageId: string) => {
    setShowSharedMedia(false);
    setShowStarredMessages(false);
    const conversationId = activeConv?.id;
    if (!conversationId) return;
    let conversationMessages = activeMessagesRef.current;
    let messageIndex = conversationMessages.findIndex((message) => message.id === messageId);
    let loadedPages = 0;

    try {
      while (
        messageIndex < 0 &&
        hasMoreMessagesRef.current &&
        loadedPages < MAX_AUTOMATIC_MESSAGE_JUMP_PAGES
      ) {
        await onLoadOlderMessages(conversationId);
        loadedPages += 1;
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        if (activeConversationIdRef.current !== conversationId) return;
        conversationMessages = activeMessagesRef.current;
        messageIndex = conversationMessages.findIndex((message) => message.id === messageId);
      }
    } catch (error) {
      setChatActionError(error instanceof Error ? error.message : 'Riwayat pesan gagal dimuat.');
      return;
    }

    if (messageIndex < 0) {
      setChatActionError(hasMoreMessagesRef.current
        ? 'Pesan ini lebih lama dari bagian riwayat yang dimuat. Muat beberapa pesan lama lalu coba lagi.'
        : 'Pesan asal tidak ditemukan di obrolan ini.');
      return;
    }
    const currentVisibleStart = messageWindow?.conversationId === conversationId
      ? conversationMessages.findIndex((message) => message.id === messageWindow.firstMessageId)
      : -1;
    const visibleStart = currentVisibleStart >= 0
      ? currentVisibleStart
      : Math.max(0, conversationMessages.length - CHAT_MESSAGE_RENDER_BATCH_SIZE);
    const visibleEnd = Math.min(
      conversationMessages.length,
      visibleStart + CHAT_MESSAGE_RENDER_WINDOW_SIZE
    );
    if (messageIndex < visibleStart || messageIndex >= visibleEnd) {
      const firstVisibleIndex = Math.max(
        0,
        Math.min(messageIndex - 30, conversationMessages.length - CHAT_MESSAGE_RENDER_WINDOW_SIZE)
      );
      const firstMessage = conversationMessages[firstVisibleIndex];
      if (firstMessage) {
        setMessageWindow({ conversationId, firstMessageId: firstMessage.id });
      }
    }
    setPendingMessageJumpId(messageId);
  };

  useEffect(() => {
    if (!pendingMessageJumpId) return;
    const messageIndex = activeMessages.findIndex((message) => message.id === pendingMessageJumpId);
    if (messageIndex < 0) {
      setChatActionError('Pesan asal tidak ditemukan di obrolan ini.');
      setPendingMessageJumpId(null);
      return;
    }
    if (messageIndex < visibleMessageStartIndex || messageIndex >= visibleMessageEndIndex) return;
    window.requestAnimationFrame(() => {
      const target = Array.from(
        document.querySelectorAll<HTMLElement>('[data-message-id]')
      ).find((element) => element.dataset.messageId === pendingMessageJumpId);
      if (!target) {
        return;
      }
      setChatActionError(null);
      setReplyJumpedMessageId(pendingMessageJumpId);
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setPendingMessageJumpId(null);
    });
  }, [pendingMessageJumpId, activeMessages, visibleMessageStartIndex, visibleMessageEndIndex]);

  const handleSendProductCard = async (prod: BusinessProduct) => {
    if (!activeConv) return;
    setShowProductPicker(false);
    await onSendMessage({
      conversationId: activeConv.id,
      plaintext: `Katalog Produk: ${prod.title} (${formatIdr(prod.priceIdr)})`,
      kind: 'product',
      product: {
        productId: prod.id,
        sku: prod.sku,
        title: prod.title,
        priceIdr: prod.priceIdr,
        description: prod.description,
      },
      ...(replyingTo
        ? {
            replyTo: {
              messageId: replyingTo.id,
              senderName: replyingTo.senderName,
              excerpt:
                replyingTo.plaintext ||
                replyingTo.mediaLabel ||
                replyingTo.mediaAttachment?.fileName ||
                'Pesan',
            },
          }
        : {}),
    });
    setReplyingTo(null);
  };

  const handleSaveUnsavedBanner = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeConv || !unsavedPeer || !onSaveUnsavedPeer || savingUnsaved) return;
    setSavingUnsaved(true);
    setUnsavedFeedback(null);
    try {
      const targetName = unsavedNameDraft.trim() || unsavedPeer.peerProfileName;
      const res = await onSaveUnsavedPeer(activeConv.id, targetName);
      if (!res.ok) {
        setUnsavedFeedback(res.message);
      }
    } finally {
      setSavingUnsaved(false);
    }
  };

  const filterChips: { id: ChatFilterKind; label: string }[] = [
    { id: 'all', label: 'Semua' },
    {
      id: 'unread',
      label: totalUnread > 0 ? `Belum dibaca ${totalUnread}` : 'Belum dibaca',
    },
    { id: 'favorite', label: 'Favorit' },
    { id: 'group', label: 'Grup' },
    { id: 'archived', label: 'Diarsipkan' },
  ];
  const contextMenuConversation = conversationsWithFavorites.find(
    (conversation) => conversation.id === conversationActionMenu?.conversationId
  ) ?? null;
  const contextMenuPeerUid = contextMenuConversation?.kind === 'direct'
    ? contextMenuConversation.participantIds?.find((participantUid) => participantUid !== account.accountId) ?? ''
    : '';

  return (
    <div className="flex-1 flex min-h-0 bg-[#071329]/30 overflow-hidden">
      {/* LEFT PANE: 4-Color Luxury Workspace Over Cinematic Backdrop */}
      <aside
        aria-label="Daftar percakapan"
        className={`${
          mobileShowThread || akuAiOpen ? 'hidden lg:flex' : 'flex'
        } relative flex-col w-full lg:w-[368px] xl:w-[396px] shrink-0 border-r border-[#FDBA74]/18 bg-[#071329]/80 backdrop-blur-md min-h-0`}
      >
        {/* Familiar chat-list heading, new-chat action, and conversation search */}
        <div className="px-3.5 pt-3.5 pb-2.5 space-y-3 shrink-0">
          <div className="flex items-center justify-between gap-3 px-1">
            <h1 className="text-xl font-display font-bold text-stone-50">Obrolan</h1>
            <button
              type="button"
              onClick={() => handleOpenContactModal('list')}
              aria-label="Obrolan baru"
              title="Buat obrolan atau grup baru"
              data-testid="fab-new-chat"
              className="w-10 h-10 rounded-full bg-gradient-to-br from-[#FFEDD5] via-[#FDBA74] to-[#FB923C] hover:brightness-105 text-[#071329] flex items-center justify-center shadow-[0_6px_18px_rgba(251,146,60,0.28)] transition-all active:scale-95 cursor-pointer shrink-0"
            >
              <MessageSquarePlus className="w-5 h-5" strokeWidth={2.2} aria-hidden="true" />
            </button>
          </div>

          <div className="relative flex items-center">
            <Search
              className="w-[18px] h-[18px] text-slate-400 absolute left-4 pointer-events-none"
              aria-hidden="true"
            />
            <label htmlFor="chat-search-input" className="sr-only">
              Cari nama obrolan, grup, atau isi pesan; isi pesan dicari di perangkat ini
            </label>
            <input
              id="chat-search-input"
              ref={chatSearchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => {
                const nextQuery = e.target.value;
                if (searchQuery.trim().length < 2 && nextQuery.trim().length >= 2) {
                  setSearchSessionId((current) => current + 1);
                  setSearchError(null);
                }
                if (nextQuery.trim().length < 2) setSearchLoading(false);
                setSearchQuery(nextQuery);
                setSearchError(null);
                setPendingSearchTarget(null);
                setSearchHitId(null);
              }}
              placeholder="Cari obrolan atau pesan"
              className="w-full pl-11 pr-11 py-2.5 text-sm bg-[#0B1D3A]/90 border border-amber-200/18 rounded-full text-stone-100 placeholder:text-slate-400 focus:outline-none focus:bg-[#102A54] focus:border-[#FDBA74]/60 transition-colors"
            />
            {searchQuery.trim().length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSearchLoading(false);
                  setSearchError(null);
                }}
                aria-label="Hapus pencarian"
                className="absolute right-3 p-1 text-slate-400 hover:text-white rounded-full transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          {(searchLoading || searchError) && searchQuery.trim().length >= 2 && (
            <p
              role={searchError ? 'alert' : 'status'}
              aria-live="polite"
              className={`-mt-2 px-3 text-[11px] ${searchError ? 'text-red-300' : 'text-slate-400'}`}
            >
              {searchError ?? 'Memuat dan mencari pesan terenkripsi di semua obrolan…'}
            </p>
          )}

          {/* Filter Chips: Semua, Belum dibaca N, Favorit, Grup */}
          <div
            role="tablist"
            aria-label="Filter percakapan"
            className="flex items-center gap-2 overflow-x-auto pb-0.5"
          >
            {filterChips.map((chip) => {
              const active = filterKind === chip.id;
              return (
                <button
                  key={chip.id}
                  role="tab"
                  type="button"
                  aria-selected={active}
                  onClick={() => setFilterKind(chip.id)}
                  className={`px-3.5 py-1.5 text-xs rounded-full border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'bg-[#3A2B14]/95 text-[#FDBA74] border-[#FDBA74]/45 font-semibold'
                      : 'bg-[#0B1D3A]/85 text-slate-300 border-amber-200/15 hover:text-stone-50 hover:bg-[#102A54]'
                  }`}
                >
                  {chip.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Conversation List */}
        <div
          className="flex-1 overflow-y-auto pb-24"
          data-testid="conversation-list"
        >
          {filteredConversations.length === 0 ? (
            <div className="p-8 text-center space-y-2.5">
              {searchLoading ? (
                <>
                  <p className="text-sm font-medium text-stone-100">Sedang mencari pesan…</p>
                  <p className="text-xs text-slate-400">
                    Isi pesan diproses di perangkat ini dan tidak dikirim sebagai teks pencarian.
                  </p>
                </>
              ) : conversations.length === 0 ? (
                <>
                  <p className="text-sm font-medium text-stone-100">Belum ada obrolan</p>
                  <p className="text-xs text-slate-400">
                    Mulai percakapan dengan kontak Handrawina atau buat grup baru.
                  </p>
                  <button
                    type="button"
                    onClick={() => handleOpenContactModal('list')}
                    className="mt-1 px-3.5 py-2 text-xs font-semibold text-[#071329] bg-gradient-to-r from-[#FFEDD5] via-[#FDBA74] to-[#FB923C] rounded-full hover:brightness-105 cursor-pointer"
                  >
                    Obrolan Baru
                  </button>
                </>
              ) : (
                <>
                  <p className="text-sm font-medium text-stone-100">Tidak ada obrolan yang cocok</p>
                  <p className="text-xs text-slate-400">
                    Coba kata kunci lain atau atur ulang filter untuk melihat seluruh obrolan.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setFilterKind('all');
                    }}
                    className="mt-1 px-3.5 py-2 text-xs font-medium text-[#FDBA74] border border-[#FDBA74]/40 bg-[#3A2B14]/85 rounded-full hover:bg-[#3A2B14] cursor-pointer"
                  >
                    Reset Filter
                  </button>
                </>
              )}
            </div>
          ) : (
            filteredConversations.map((conv) => {
              const convMsgs = messagesByConv[conv.id] ?? [];
              const lastMsg = convMsgs[convMsgs.length - 1];
              const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
              const matchingMessage = normalizedQuery
                ? convMsgs.find((message) =>
                    `${message.plaintext} ${message.mediaLabel ?? ''}`
                      .toLocaleLowerCase()
                      .includes(normalizedQuery)
                  )
                : null;
              const isSelected = activeConv?.id === conv.id;
              const hasUnread = conv.unreadCount > 0;
              const previewText = matchingMessage
                ? `Cocok: ${matchingMessage.plaintext || matchingMessage.mediaLabel || 'Lampiran'}`
                : lastMsg
                ? conv.kind === 'group' && lastMsg.senderId !== 'system'
                  ? `~ ${lastMsg.senderName}: ${lastMsg.plaintext}`
                  : lastMsg.plaintext
                : conv.lastMessagePreview || conv.handle;

              return (
                <button
                  key={conv.id}
                  type="button"
                  onClick={(event) => {
                    if (suppressConversationClickRef.current) {
                      suppressConversationClickRef.current = false;
                      if (suppressConversationClickTimerRef.current !== null) {
                        window.clearTimeout(suppressConversationClickTimerRef.current);
                        suppressConversationClickTimerRef.current = null;
                      }
                      event.preventDefault();
                      return;
                    }
                    if (matchingMessage) {
                      setPendingSearchTarget({
                        conversationId: conv.id,
                        messageId: matchingMessage.id,
                      });
                    }
                    handleSelectConv(conv.id);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    clearConversationLongPress();
                    openConversationContextMenu(conv.id, event.clientX, event.clientY);
                  }}
                  onPointerDown={(event) => startConversationLongPress(conv.id, event)}
                  onPointerMove={moveConversationLongPress}
                  onPointerUp={clearConversationLongPress}
                  onPointerCancel={clearConversationLongPress}
                  className={`w-full select-none text-left px-3.5 py-3 flex items-center gap-3.5 transition-colors cursor-pointer min-h-[72px] ${
                    isSelected
                      ? 'bg-[#102A54]/75'
                      : 'bg-transparent hover:bg-[#0B1D3A]/60'
                  }`}
                >
                  {/* Circular Avatar */}
                  <div className="relative shrink-0">
                    <div
                      className={`w-12 h-12 rounded-full flex items-center justify-center text-sm font-display font-bold border ${getAvatarTone(
                        conv
                      )}`}
                    >
                      {conv.initials}
                    </div>
                    {conv.online && conv.kind === 'direct' && (
                      <span
                        className="w-3 h-3 rounded-full bg-[#FB923C] border-2 border-[#071329] absolute bottom-0 right-0"
                        aria-hidden="true"
                      />
                    )}
                  </div>

                  {/* Conversation Info */}
                  <div className="min-w-0 flex-1 border-b border-amber-200/10 pb-3 -mb-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[15px] font-semibold text-stone-100 truncate">
                        {conv.name}
                      </span>
                      <span
                        className={`text-[11px] font-mono tabular-nums shrink-0 ${
                          hasUnread ? 'text-[#FDBA74] font-semibold' : 'text-slate-400'
                        }`}
                      >
                        {lastMsg?.timestamp ?? conv.lastActiveText}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 mt-1">
                      <div className="flex items-center gap-1.5 min-w-0 text-[13px] text-slate-300/80">
                        {lastMsg?.kind === 'voice' && (
                          <Mic className="w-3.5 h-3.5 text-[#FDBA74] shrink-0" aria-hidden="true" />
                        )}
                        {lastMsg?.kind === 'media' && (
                          <ImageIcon className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                        )}
                        <p className="truncate">{previewText}</p>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {mutedConversationIds.includes(conv.id) && (
                          <BellOff
                            className="w-3.5 h-3.5 text-slate-400"
                            aria-label="Notifikasi obrolan disenyapkan"
                          />
                        )}
                        {conv.pinned && (
                          <Star
                            className="w-3.5 h-3.5 text-amber-300/85 fill-amber-300/40"
                            aria-label="Obrolan favorit"
                          />
                        )}
                        {hasUnread && (
                          <span className="min-w-[22px] h-[22px] px-1.5 rounded-full bg-gradient-to-r from-[#FFEDD5] via-[#FDBA74] to-[#FB923C] text-[#071329] text-[11px] font-bold flex items-center justify-center tabular-nums">
                            {conv.unreadCount}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>

        {conversationActionMenu && contextMenuConversation && createPortal(
          <div
            ref={conversationActionMenuRef}
            role="menu"
            aria-label={`Aksi obrolan ${contextMenuConversation.name}`}
            className="fixed z-[100] max-h-[70vh] w-60 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl border border-white/10 bg-[#17191c] p-1.5 text-sm text-stone-100 shadow-2xl"
            style={{ top: conversationActionMenu.top, left: conversationActionMenu.left }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => { setConversationActionMenu(null); void markConversationUnreadById(contextMenuConversation.id); }}
              className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none"
            >
              <Mail className="h-4 w-4 shrink-0" aria-hidden="true" /> Tandai belum dibaca
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => { setConversationActionMenu(null); void handleToggleArchive(contextMenuConversation.id); }}
              className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none"
            >
              <Archive className="h-4 w-4 shrink-0" aria-hidden="true" />
              {contextMenuConversation.archived ? 'Keluarkan dari arsip' : 'Arsipkan obrolan'}
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={changingMute}
              onClick={() => { setConversationActionMenu(null); void toggleConversationMuteById(contextMenuConversation.id); }}
              className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none disabled:opacity-50"
            >
              {mutedConversationIds.includes(contextMenuConversation.id)
                ? <Bell className="h-4 w-4 shrink-0" aria-hidden="true" />
                : <BellOff className="h-4 w-4 shrink-0" aria-hidden="true" />}
              {mutedConversationIds.includes(contextMenuConversation.id) ? 'Nyalakan notifikasi' : 'Senyapkan obrolan'}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => { setConversationActionMenu(null); void handleToggleFavorite(contextMenuConversation.id); }}
              className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none"
            >
              <Star className={`h-4 w-4 shrink-0 ${contextMenuConversation.pinned ? 'fill-amber-300 text-amber-300' : ''}`} aria-hidden="true" />
              {contextMenuConversation.pinned ? 'Hapus dari favorit' : 'Tambahkan ke favorit'}
            </button>
            {contextMenuConversation.kind === 'direct' && contextMenuPeerUid && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  disabled={changingBlock}
                  onClick={() => { setConversationActionMenu(null); void toggleConversationBlockById(contextMenuPeerUid); }}
                  className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-red-100 hover:bg-red-950/50 focus:bg-red-950/50 focus:outline-none disabled:opacity-50"
                >
                  <Ban className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {blockedUserIds.includes(contextMenuPeerUid) ? 'Buka blokir kontak' : 'Blokir kontak'}
                </button>
              </>
            )}
            <div className="my-1 border-t border-white/10" />
            <button
              type="button"
              role="menuitem"
              disabled={conversationActionBusyId === contextMenuConversation.id}
              onClick={() => { setConversationActionMenu(null); void handleClearConversation(contextMenuConversation.id); }}
              className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none disabled:opacity-50"
            >
              <Eraser className="h-4 w-4 shrink-0" aria-hidden="true" /> Bersihkan chat
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={conversationActionBusyId === contextMenuConversation.id}
              onClick={() => { setConversationActionMenu(null); void handleDeleteConversation(contextMenuConversation.id); }}
              className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-red-200 hover:bg-red-950/50 focus:bg-red-950/50 focus:outline-none disabled:opacity-50"
            >
              <Trash2 className="h-4 w-4 shrink-0" aria-hidden="true" /> Hapus chat
            </button>
          </div>,
          document.body
        )}

        {/* Keep Aku AI available as a separate assistant action */}
        <div className="absolute right-4 bottom-4 z-20 flex flex-col items-center">
          <button
            type="button"
            onClick={() => onOpenAkuAi()}
            aria-label="Buka Aku AI"
            title="Tanya Aku AI"
            data-testid="fab-aku-ai"
            className={`w-12 h-12 rounded-2xl bg-[#0B1D3A]/95 hover:bg-[#102A54] border flex items-center justify-center shadow-[0_8px_24px_rgba(0,0,0,0.45)] transition-all active:scale-95 cursor-pointer ${
              akuAiOpen ? 'border-[#FDBA74] ring-2 ring-[#FDBA74]/40' : 'border-amber-300/35'
            }`}
          >
            <AkuAiEmblem size="md" />
          </button>

        </div>
      </aside>

      {/* RIGHT PANE: Aku AI Workspace OR Active E2EE Thread */}
      <section
        aria-label={akuAiOpen ? 'Ruang asisten Aku AI' : 'Ruang percakapan aktif'}
        onDragOver={handleThreadDragOver}
        onDragLeave={handleThreadDragLeave}
        onDrop={handleThreadDrop}
        className={`relative ${
          mobileShowThread || akuAiOpen ? 'flex' : 'hidden lg:flex'
        } flex-1 flex-col min-w-0 min-h-0 bg-[#071329]/24`}
      >
        {isDraggingAttachment && !akuAiOpen && activeConv && (
          <div role="status" className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-[#FDBA74] bg-[#071329]/90 text-center shadow-2xl">
            <div className="px-6 py-8">
              <Paperclip className="mx-auto mb-3 h-8 w-8 text-[#FDBA74]" aria-hidden="true" />
              <p className="text-base font-semibold text-stone-100">
                {sending
                  ? 'Tunggu pengiriman yang sedang berjalan'
                  : activePeerBlocked
                    ? 'Buka blokir kontak untuk mengirim lampiran'
                    : 'Lepaskan berkas untuk mengirim'}
              </p>
              <p className="mt-1 text-sm text-slate-300">
                Lampiran akan dienkripsi untuk obrolan ini.
              </p>
            </div>
          </div>
        )}
        {akuAiOpen ? (
          <Suspense fallback={<div className="flex-1" role="status">Membuka Aku AI…</div>}>
          <AkuAiWorkspace
            userName={account.displayName}
            activeConversationName={activeConv?.name}
            initialPrompt={akuAiInitialPrompt}
            onConsumeInitialPrompt={onConsumeAkuAiPrompt}
            onClose={onCloseAkuAi}
            onCopyToChat={
              activeConv
                ? (text) => {
                    setActiveDraftText(text);
                    onCloseAkuAi();
                    setMobileShowThread(true);
                  }
                : undefined
            }
          />
          </Suspense>
        ) : !activeConv ? (
          <div className="flex-1 flex items-center justify-center p-8 text-center">
            <div className="max-w-sm p-6 rounded-2xl bg-[#0B1D3A]/88 backdrop-blur-md border border-[#FDBA74]/25 space-y-3.5 shadow-xl">
              <p className="text-base font-display font-bold text-white">
                Mulai Obrolan dengan Nomor Telepon
              </p>
              <p className="text-sm text-slate-300 leading-relaxed">
                Tambahkan nomor telepon teman yang terdaftar di Handrawina untuk langsung membuka ruang obrolan real-time terenkripsi ECDH P-256 + AES-256-GCM.
              </p>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => handleOpenContactModal('new-contact')}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-[#071329] bg-gradient-to-r from-[#FFEDD5] via-[#FDBA74] to-[#FB923C] hover:brightness-105 rounded-xl cursor-pointer transition-all"
                >
                  <UserPlus className="w-3.5 h-3.5" aria-hidden="true" />
                  Tambah Kontak Baru (Nomor HP)
                </button>
                <button
                  type="button"
                  onClick={() => onOpenJoinBarcode('invite')}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 text-xs font-medium text-amber-100 bg-[#102A54]/90 hover:bg-[#173668] border border-amber-200/20 rounded-xl cursor-pointer transition-colors"
                >
                  Tampilkan / Pindai QR (Opsional)
                </button>
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* Thread Header */}
            <header className="relative z-50 isolate px-4 sm:px-5 py-3 bg-[#0B1D3A]/95 backdrop-blur-md border-b border-[#FDBA74]/18 flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => setMobileShowThread(false)}
                  aria-label="Kembali ke daftar obrolan"
                  className="lg:hidden p-2 -ml-2 text-stone-200 hover:bg-white/10 rounded-full min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
                >
                  <ArrowLeft className="w-5 h-5" />
                </button>
                <div
                  className={`w-10 h-10 rounded-full shrink-0 flex items-center justify-center text-xs font-display font-bold border ${getAvatarTone(
                    activeConv
                  )}`}
                >
                  {activeConv.initials}
                </div>
                <div className="min-w-0">
                  <h2 className="text-sm sm:text-base font-semibold text-stone-100 truncate">
                    {activeConv.name}
                  </h2>
                  <p className="text-xs text-slate-300/80 truncate">
                    {typingByConv[activeConv.id]
                      ? `${typingByConv[activeConv.id]} sedang mengetik...`
                      : activeConv.handle}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleMarkConversationUnread()}
                  aria-label={`Tandai ${activeConv.name} belum dibaca`}
                  title="Tandai belum dibaca"
                  className="hidden"
                >
                  <Mail className="w-4 h-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleConversationMute()}
                  disabled={changingMute}
                  aria-label={
                    mutedConversationIds.includes(activeConv.id)
                      ? `Nyalakan notifikasi ${activeConv.name}`
                      : `Senyapkan notifikasi ${activeConv.name}`
                  }
                  title={
                    mutedConversationIds.includes(activeConv.id)
                      ? 'Nyalakan notifikasi obrolan'
                      : 'Senyapkan notifikasi obrolan'
                  }
                  className={`hidden ${
                    mutedConversationIds.includes(activeConv.id)
                      ? 'text-amber-300 bg-amber-400/14'
                      : 'text-slate-300 hover:text-amber-200 hover:bg-white/8'
                  }`}
                >
                  {mutedConversationIds.includes(activeConv.id) ? (
                    <BellOff className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <Bell className="w-4 h-4" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleFavorite(activeConv.id)}
                  aria-label={
                    activeConv.pinned
                      ? `Hapus ${activeConv.name} dari Favorit`
                      : `Tandai ${activeConv.name} sebagai Favorit`
                  }
                  className={`hidden ${
                    activeConv.pinned
                      ? 'text-amber-300 bg-amber-400/14'
                      : 'text-slate-300 hover:text-amber-200 hover:bg-white/8'
                  }`}
                >
                  <Star
                    className={`w-4 h-4 ${activeConv.pinned ? 'fill-amber-300' : ''}`}
                  />
                </button>

                {activeConv.kind === 'direct' && activePeerUid && (
                  <button
                    type="button"
                    onClick={() => void handleToggleActivePeerBlock()}
                    disabled={changingBlock}
                    aria-label={activePeerBlocked ? `Buka blokir ${activeConv.name}` : `Blokir ${activeConv.name}`}
                    title={activePeerBlocked ? 'Buka blokir kontak' : 'Blokir kontak'}
                    className="hidden"
                  >
                    <Ban className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => handleToggleArchive(activeConv.id)}
                  aria-label={
                    activeConv.archived
                      ? `Keluarkan ${activeConv.name} dari arsip`
                      : `Arsipkan ${activeConv.name}`
                  }
                  title={activeConv.archived ? 'Keluarkan dari arsip' : 'Arsipkan obrolan'}
                  className={`hidden ${
                    activeConv.archived
                      ? 'text-amber-300 bg-amber-400/14'
                      : 'text-slate-300 hover:text-amber-200 hover:bg-white/8'
                  }`}
                >
                  <Archive className="w-4 h-4" aria-hidden="true" />
                </button>

                <button
                  type="button"
                  onClick={() => setShowSafetyModal(true)}
                  aria-label={`Verifikasi nomor keamanan ${activeConv.name}`}
                  className="hidden"
                >
                  <ShieldCheck className="w-4 h-4" />
                </button>

                {activeConv.kind === 'direct' && (
                  <>
                    <button
                      type="button"
                      onClick={() => onStartCall(activeConv, 'audio')}
                      disabled={activePeerBlocked}
                      aria-label={`Mulai panggilan keluar dengan ${activeConv.name}`}
                      title={activePeerBlocked ? 'Buka blokir kontak untuk menelepon' : 'Panggilan suara'}
                      className="order-2 p-2 text-slate-300 hover:text-[#FDBA74] hover:bg-white/8 rounded-full transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <PhoneOutgoing className="w-4 h-4" aria-hidden="true" />
                    </button>

                    <button
                      type="button"
                      onClick={() => onStartCall(activeConv, 'video')}
                      disabled={activePeerBlocked}
                      aria-label={`Mulai panggilan video dengan ${activeConv.name}`}
                      title={activePeerBlocked ? 'Buka blokir kontak untuk menelepon' : 'Panggilan video'}
                      className="order-1 p-2 text-slate-300 hover:text-[#FDBA74] hover:bg-white/8 rounded-full transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Video className="w-4 h-4" />
                    </button>
                  </>
                )}

                {activeConv.kind === 'group' && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setGroupMemberError(null);
                        setGroupNameDraft(activeConv.name);
                        setSelectedNewOwnerUid('');
                        setShowGroupInfo(true);
                      }}
                      aria-label={`Info dan anggota grup ${activeConv.name}`}
                      title="Info dan anggota grup"
                      className="hidden"
                    >
                      <Users className="w-4 h-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onStartCall(activeConv, 'audio')}
                      aria-label={`Mulai panggilan suara grup ${activeConv.name}`}
                      title="Panggilan suara grup"
                      className="p-2 text-slate-300 hover:text-[#FDBA74] hover:bg-white/8 rounded-full transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
                    >
                      <PhoneOutgoing className="w-4 h-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onStartCall(activeConv, 'video')}
                      aria-label={`Mulai panggilan video grup ${activeConv.name}`}
                      title="Panggilan video grup"
                      className="p-2 text-slate-300 hover:text-[#FDBA74] hover:bg-white/8 rounded-full transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
                    >
                      <Video className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => {
                    if (window.matchMedia('(max-width: 1023px)').matches) setMobileShowThread(false);
                    window.setTimeout(() => chatSearchInputRef.current?.focus(), 0);
                  }}
                  aria-label="Cari obrolan"
                  title="Cari obrolan"
                  className="order-3 p-2 text-slate-300 hover:text-[#FDBA74] hover:bg-white/8 rounded-full transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
                >
                  <Search className="w-4 h-4" aria-hidden="true" />
                </button>

                <details className="relative z-[60] order-4">
                  <summary
                    aria-label="Aksi obrolan lainnya"
                    className="flex h-10 w-10 cursor-pointer list-none items-center justify-center rounded-full text-slate-300 hover:bg-white/10 hover:text-white [&::-webkit-details-marker]:hidden"
                  >
                    <MoreVertical className="h-5 w-5" aria-hidden="true" />
                  </summary>
                  <div className="absolute right-0 top-full z-[60] mt-2 max-h-[min(70dvh,calc(100dvh-5rem))] w-60 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-[#101827] p-1.5 text-sm text-slate-100 shadow-[0_20px_60px_rgba(0,0,0,0.75)] ring-1 ring-black/50">
                    <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); void handleMarkConversationUnread(); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10">
                      <Mail className="h-4 w-4" aria-hidden="true" /> Tandai belum dibaca
                    </button>
                    <button type="button" disabled={changingMute} onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); void handleToggleConversationMute(); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 disabled:opacity-50">
                      {mutedConversationIds.includes(activeConv.id) ? <BellOff className="h-4 w-4" aria-hidden="true" /> : <Bell className="h-4 w-4" aria-hidden="true" />}
                      {mutedConversationIds.includes(activeConv.id) ? 'Nyalakan notifikasi' : 'Senyapkan obrolan'}
                    </button>
                    <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); void handleToggleFavorite(activeConv.id); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10">
                      <Star className={`h-4 w-4 ${activeConv.pinned ? 'fill-amber-300 text-amber-300' : ''}`} aria-hidden="true" />
                      {activeConv.pinned ? 'Hapus dari favorit' : 'Tambahkan ke favorit'}
                    </button>
                    {activeConv.kind === 'direct' && activePeerUid && (
                      <button type="button" disabled={changingBlock} onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); void handleToggleActivePeerBlock(); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 disabled:opacity-50">
                        <Ban className="h-4 w-4" aria-hidden="true" /> {activePeerBlocked ? 'Buka blokir kontak' : 'Blokir kontak'}
                      </button>
                    )}
                    {activeConv.kind === 'group' && (
                      <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); setGroupMemberError(null); setGroupNameDraft(activeConv.name); setSelectedNewOwnerUid(''); setShowGroupInfo(true); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10">
                        <Users className="h-4 w-4" aria-hidden="true" /> Info dan anggota grup
                      </button>
                    )}
                    <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); handleToggleArchive(activeConv.id); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10">
                      <Archive className="h-4 w-4" aria-hidden="true" /> {activeConv.archived ? 'Keluarkan dari arsip' : 'Arsipkan obrolan'}
                    </button>
                    <div className="my-1 border-t border-white/10" />
                    <button type="button" disabled={conversationActionBusyId === activeConv.id} onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); void handleClearConversation(activeConv.id); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 disabled:opacity-50">
                      <Eraser className="h-4 w-4" aria-hidden="true" /> Bersihkan chat
                    </button>
                    <button type="button" disabled={conversationActionBusyId === activeConv.id} onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); void handleDeleteConversation(activeConv.id); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-red-200 hover:bg-red-950/50 disabled:opacity-50">
                      <Trash2 className="h-4 w-4" aria-hidden="true" /> Hapus chat
                    </button>
                    <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); setShowSafetyModal(true); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10">
                      <ShieldCheck className="h-4 w-4" aria-hidden="true" /> Verifikasi keamanan
                    </button>
                  </div>
                </details>
              </div>
            </header>

            {chatActionError && (
              <div role="alert" className="border-b border-red-400/20 bg-red-950/60 px-4 py-2 text-xs text-red-200">
                {chatActionError}
              </div>
            )}

            {activePeerBlocked && (
              <div role="status" className="border-b border-red-400/20 bg-red-950/55 px-4 py-2 text-xs text-red-100">
                Kontak diblokir. Pesan dan panggilan baru tidak tersedia sampai blokir dibuka.
              </div>
            )}

            {/* E2EE Status Strip */}
            <div className="px-4 sm:px-5 py-2 bg-[#071329]/68 border-b border-amber-200/10 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-300 shrink-0">
              <div className="flex min-w-0 items-start gap-1.5 sm:items-center">
                <Lock className="w-3 h-3 text-[#FDBA74] shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">
                  {activeConv.kind === 'group'
                    ? `ECDH-ES + AES-256-GCM per anggota · ${activeConv.participantCount.toLocaleString('id-ID')} peserta`
                    : activeConv.kind === 'business'
                    ? 'Pesan baru dienkripsi E2EE · Auto-Reply aktif'
                    : 'ECDH-ES + AES-256-GCM per penerima'}
                </span>
              </div>
              <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 text-[10px] sm:w-auto sm:justify-end sm:gap-3 sm:text-[11px]">
                <button
                  type="button"
                  onClick={() => setShowStarredMessages(true)}
                  aria-label={`Buka pesan berbintang${starredMessageIds.length ? `, ${starredMessageIds.length} pesan` : ''}`}
                  aria-expanded={showStarredMessages}
                  className="inline-flex items-center gap-1 text-amber-200 hover:text-[#FFEDD5] cursor-pointer whitespace-nowrap"
                >
                  <Star className="w-3 h-3" aria-hidden="true" />
                  Berbintang ({starredMessageIds.length})
                </button>
                <button
                  type="button"
                  onClick={() => setShowSharedMedia(true)}
                  aria-label={`Buka media dan dokumen yang dibagikan${sharedAttachments.length ? `, ${sharedAttachments.length} lampiran` : ''}`}
                  aria-expanded={showSharedMedia}
                  className="inline-flex items-center gap-1 text-amber-200 hover:text-[#FFEDD5] cursor-pointer whitespace-nowrap"
                >
                  <Paperclip className="w-3 h-3" aria-hidden="true" />
                  Media &amp; Dokumen ({sharedAttachments.length})
                </button>
                <button
                  type="button"
                  onClick={onOpenBackdropSettings}
                  className="inline-flex items-center gap-1 text-amber-300 hover:text-[#FFEDD5] underline-offset-2 hover:underline cursor-pointer whitespace-nowrap"
                >
                  <ImageIcon className="w-3 h-3" aria-hidden="true" />
                  Latar &amp; Navbar
                </button>
              </div>
            </div>

            {pinnedMessages.length > 0 && (
              <div
                data-testid="pinned-message-strip"
                className="shrink-0 border-b border-amber-200/15 bg-[#3A2B14]/45 px-4 sm:px-5 py-2"
              >
                <div className="flex items-center gap-2 text-[11px] text-amber-100">
                  <Pin className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden="true" />
                  <span className="shrink-0 font-semibold">Disematkan</span>
                  <div className="flex min-w-0 flex-1 gap-2 overflow-x-auto">
                    {pinnedMessages.map((message) => (
                      <button
                        key={message.id}
                        type="button"
                        onClick={() => handleJumpToMessage(message.id)}
                        className="max-w-64 shrink-0 truncate rounded-md border border-amber-200/15 bg-stone-950/50 px-2 py-1 text-left hover:bg-stone-900"
                        title={`${message.senderName}: ${message.plaintext || message.mediaAttachment?.fileName || 'Pesan'}`}
                      >
                        <span className="font-medium">{message.senderName}: </span>
                        {message.plaintext || message.mediaAttachment?.fileName || (message.kind === 'voice' ? 'Pesan suara' : 'Pesan')}
                      </button>
                    ))}
                  </div>
                  <span className="shrink-0 text-amber-200/70">
                    {pinnedMessageIds.length}/{MAX_PINNED_MESSAGES_PER_CONVERSATION}
                  </span>
                </div>
              </div>
            )}

            {/* WhatsApp-Style Unsaved Sender Quick-Save Banner */}
            {unsavedPeer &&
              onSaveUnsavedPeer &&
              unsavedDismissedFor !== activeConv.id && (
                <form
                  onSubmit={handleSaveUnsavedBanner}
                  data-testid="unsaved-contact-banner"
                  className="px-4 sm:px-5 py-2.5 bg-[#3A2B14]/85 border-b border-[#FDBA74]/30 flex flex-wrap items-center justify-between gap-2.5 shrink-0"
                >
                  <div className="flex items-center gap-2 min-w-0 text-xs text-amber-50">
                    <UserPlus className="w-4 h-4 text-[#FDBA74] shrink-0" aria-hidden="true" />
                    <span className="truncate">
                      Pengirim ini belum tersimpan di kontak Anda (
                      <span className="font-mono font-semibold text-[#FDBA74]">
                        {unsavedPeer.peerPhone}
                      </span>
                      )
                    </span>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <label htmlFor="unsaved-contact-name" className="sr-only">
                      Simpan nama kontak
                    </label>
                    <input
                      id="unsaved-contact-name"
                      type="text"
                      value={unsavedNameDraft}
                      onChange={(e) => setUnsavedNameDraft(e.target.value)}
                      placeholder={unsavedPeer.peerProfileName}
                      className="w-40 sm:w-44 px-2.5 py-1.5 text-xs bg-[#071329]/90 border border-[#FDBA74]/35 rounded-lg text-white placeholder:text-slate-400 focus:outline-none focus:border-[#FDBA74]"
                    />
                    <button
                      type="submit"
                      disabled={savingUnsaved}
                      className="px-3 py-1.5 text-xs font-semibold text-[#071329] bg-gradient-to-r from-[#FFEDD5] via-[#FDBA74] to-[#FB923C] hover:brightness-105 disabled:opacity-50 rounded-lg whitespace-nowrap cursor-pointer"
                    >
                      {savingUnsaved ? 'Menyimpan...' : 'Simpan ke Kontak'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setUnsavedDismissedFor(activeConv.id)}
                      aria-label="Tutup banner simpan kontak"
                      className="p-1 text-amber-200/75 hover:text-white rounded-full cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                  {unsavedFeedback && (
                    <p className="w-full text-[11px] text-red-300 font-medium">
                      {unsavedFeedback}
                    </p>
                  )}
                </form>
              )}

            {searchQuery.trim() && activeSearchMatches.length > 0 && (
              <div className="px-4 sm:px-5 py-2 bg-[#0B1D3A]/90 border-b border-amber-200/10 flex items-center justify-between gap-3 shrink-0">
                <p className="text-xs text-slate-300" aria-live="polite">
                  {activeSearchMatchIndex >= 0 ? activeSearchMatchIndex + 1 : 1} dari{' '}
                  {activeSearchMatches.length} pesan cocok di obrolan ini
                </p>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      scrollToSearchMatch(
                        (activeSearchMatchIndex >= 0 ? activeSearchMatchIndex : 0) - 1
                      )
                    }
                    aria-label="Pesan cocok sebelumnya"
                    className="p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-white/10 cursor-pointer"
                  >
                    <ChevronUp className="w-4 h-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      scrollToSearchMatch(
                        (activeSearchMatchIndex >= 0 ? activeSearchMatchIndex : 0) + 1
                      )
                    }
                    aria-label="Pesan cocok berikutnya"
                    className="p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-white/10 cursor-pointer"
                  >
                    <ChevronDown className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}

            {/* Message Feed */}
            <div className="relative flex-1 min-h-0">
              <div
                ref={messageFeedRef}
                onScroll={(event) => {
                  const feed = event.currentTarget;
                  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
                  isNearMessageFeedBottomRef.current = nearBottom;
                  if (nearBottom) setNewMessagesWhileReading(0);
                }}
                className="h-full overflow-y-auto px-4 sm:px-6 py-5 space-y-3"
                data-testid="message-feed"
              >
              {(visibleMessageStartIndex > 0 || hasMoreMessages) && activeConv && (
                <div className="flex justify-center pb-1">
                  <button
                    type="button"
                    disabled={loadingOlderMessages}
                    onClick={() => {
                      const firstMessage = activeMessages[
                        Math.max(0, visibleMessageStartIndex - CHAT_MESSAGE_RENDER_BATCH_SIZE)
                      ];
                      if (visibleMessageStartIndex > 0 && firstMessage) {
                        setMessageWindow({ conversationId: activeConv.id, firstMessageId: firstMessage.id });
                      } else if (hasMoreMessages) {
                        void onLoadOlderMessages(activeConv.id)
                          .then((firstLoadedMessageId) => {
                            if (firstLoadedMessageId) {
                              setMessageWindow({
                                conversationId: activeConv.id,
                                firstMessageId: firstLoadedMessageId,
                              });
                            }
                          })
                          .catch((error: unknown) => {
                            setChatActionError(
                              error instanceof Error
                                ? error.message
                                : 'Pesan sebelumnya gagal dimuat.'
                            );
                          });
                      }
                    }}
                    className="rounded-full border border-white/12 bg-white/5 px-4 py-2 text-xs text-slate-300 hover:bg-white/10 hover:text-white disabled:cursor-wait disabled:opacity-50"
                  >
                    {loadingOlderMessages
                      ? 'Memuat pesan sebelumnya…'
                      : visibleMessageStartIndex > 0
                        ? `Muat ${Math.min(CHAT_MESSAGE_RENDER_BATCH_SIZE, visibleMessageStartIndex)} pesan sebelumnya`
                        : 'Muat pesan sebelumnya'}
                  </button>
                </div>
              )}
              {visibleMessages.map((msg) => {
                if (msg.kind === 'system') {
                  return (
                    <div key={msg.id} data-message-id={msg.id} className="flex justify-center my-2">
                      <div className="max-w-xl text-center text-xs text-amber-100/90 bg-[#281E0F]/85 border border-amber-300/20 px-3.5 py-2 rounded-xl">
                        {msg.plaintext}
                      </div>
                    </div>
                  );
                }

                const isSelf = msg.senderId === 'self' || msg.senderId === account.accountId;
                const isStaleUpload = isStaleAttachmentUpload(msg, uploadClockMs);
                const isGroupMessage = activeConv.kind === 'group';
                const groupRecipientCount = Math.max(0, activeConv.participantCount - 1);
                const groupReadCount = msg.readByUids?.length ?? 0;
                const groupDeliveredCount = new Set([
                  ...(msg.deliveredByUids ?? []),
                  ...(msg.readByUids ?? []),
                ]).size;
                const groupReadComplete = msg.readByUids
                  ? groupReadCount >= groupRecipientCount
                  : msg.status === 'read';
                const groupDeliveredComplete = groupDeliveredCount >= groupRecipientCount;
                const canDeleteForEveryone = Boolean(
                  onDeleteMessageForEveryone &&
                    isSelf &&
                    msg.createdAtMs &&
                    Date.now() - msg.createdAtMs <= 48 * 60 * 60 * 1000
                );
                const canEditMessage = Boolean(
                  onEditMessage &&
                    isSelf &&
                    msg.kind === 'text' &&
                    msg.encryptionVersion === 2 &&
                    msg.createdAtMs &&
                    Date.now() - msg.createdAtMs <= 15 * 60 * 1000
                );
                const isStarred = starredMessageIdSet.has(msg.id);
                const isPinned = pinnedMessageIds.includes(msg.id);
                const isInspected = inspectedMsgId === msg.id;
                const isPreviewableImage = Boolean(
                  msg.mediaAttachment &&
                    PREVIEWABLE_IMAGE_MIME_TYPES.includes(msg.mediaAttachment.contentType.toLowerCase())
                );
                const isPreviewableVideo = Boolean(
                  msg.mediaAttachment &&
                    PREVIEWABLE_VIDEO_MIME_TYPES.includes(msg.mediaAttachment.contentType.toLowerCase())
                );

                return (
                  <div
                    key={msg.id}
                    data-message-id={msg.id}
                    className={`flex flex-col ${isSelf ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`relative min-w-0 max-w-[88%] sm:max-w-[70%] rounded-2xl px-3.5 sm:px-4 py-2.5 border shadow-lg ${searchHitId === msg.id || replyJumpedMessageId === msg.id ? 'ring-2 ring-[#FDBA74] ring-offset-2 ring-offset-[#071329]' : ''} ${
                        isSelf
                          ? 'bg-gradient-to-br from-[#3B2318]/94 to-[#291812]/94 text-stone-50 border-[#FDBA74]/28 rounded-tr-sm'
                          : 'bg-[#0B1D3A]/90 text-stone-100 border-sky-200/16 rounded-tl-sm'
                      }`}
                    >
                      {msg.replyTo && (
                        <button
                          type="button"
                          onClick={() => handleJumpToMessage(msg.replyTo!.messageId)}
                          aria-label={`Lompat ke pesan asal dari ${msg.replyTo.senderName}`}
                          className="mb-2 block w-full border-l-2 border-[#FDBA74]/75 py-0.5 pl-2.5 text-left hover:bg-white/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#FDBA74]"
                        >
                          <div className="text-[10px] font-semibold text-[#FDBA74] truncate">
                            {msg.replyTo.senderName}
                          </div>
                          <p className="text-[11px] text-slate-300/90 line-clamp-2 break-words">
                            {msg.replyTo.excerpt}
                          </p>
                        </button>
                      )}
                      {!isSelf && (
                        <div className="text-[11px] font-semibold text-[#FDBA74] mb-1">
                          {msg.senderName}
                        </div>
                      )}

                      {msg.encryptionState === 'legacy' && (
                        <div className="text-[10px] font-medium text-amber-200/75 mb-1">
                          Pesan lama · pra-E2EE
                        </div>
                      )}
                      {msg.encryptionState === 'unavailable' ? (
                        <p className="text-sm leading-relaxed text-amber-100/80">
                          Pesan terenkripsi ini tidak dapat dibuka di perangkat ini.
                        </p>
                      ) : msg.kind === 'product' && msg.product ? (
                        <div
                          className={`p-3 rounded-xl mb-1.5 border ${
                            isSelf
                              ? 'bg-[#140C0A]/55 border-[#FDBA74]/28 text-stone-50'
                              : 'bg-[#071329]/75 border-amber-200/18 text-stone-100'
                          }`}
                        >
                          <div className="text-[11px] font-mono text-amber-300">
                            Katalog · {msg.product.sku}
                          </div>
                          <div className="text-sm font-semibold mt-0.5">{msg.product.title}</div>
                          <div className="text-xs text-slate-300 mt-1">
                            {msg.product.description}
                          </div>
                          <div className="text-sm font-mono font-bold tabular-nums text-[#FDBA74] mt-2">
                            {formatIdr(msg.product.priceIdr)}
                          </div>
                        </div>
                      ) : msg.kind === 'voice' && msg.mediaAttachment ? (
                        <div className="space-y-2">
                          <EncryptedVoiceNote
                            message={msg}
                            onDownloadAttachment={onDownloadAttachment}
                          />
                          {msg.attachmentUploadState === 'failed' && (
                            <div className="flex flex-wrap items-center gap-2 text-xs text-red-300" role="status">
                              <span>Pengiriman pesan suara gagal.</span>
                              {isSelf && (
                                <button
                                  type="button"
                                  disabled={sending}
                                  onClick={() => handleRequestAttachmentRetry(msg)}
                                  className="rounded-md border border-red-300/25 px-2 py-1 text-red-100 hover:bg-red-300/10 disabled:opacity-50"
                                >
                                  Pilih audio dan coba lagi
                                </button>
                              )}
                            </div>
                          )}
                          {msg.plaintext.trim() && (
                            <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">
                              {msg.plaintext}
                            </p>
                          )}
                        </div>
                      ) : msg.kind === 'media' && msg.mediaAttachment ? (
                        <div className="space-y-2 py-1">
                          {autoDownloadedPreviewUrls[msg.id] && (
                            <button
                              type="button"
                              onClick={() => {
                                const blob = autoDownloadedPreviewBlobsRef.current.get(msg.id);
                                if (!blob) return;
                                setMediaPreview({
                                  objectUrl: URL.createObjectURL(blob),
                                  fileName: msg.mediaAttachment!.fileName,
                                  mediaKind: 'image',
                                });
                              }}
                              aria-label={`Buka pratinjau foto ${msg.mediaAttachment.fileName}`}
                              className="block max-w-full overflow-hidden rounded-xl border border-white/10"
                            >
                              <img
                                src={autoDownloadedPreviewUrls[msg.id]}
                                alt={`Pratinjau ${msg.mediaAttachment.fileName}`}
                                loading="lazy"
                                className="max-h-72 max-w-full object-contain"
                              />
                            </button>
                          )}
                          <div className="flex items-center gap-3">
                          {isPreviewableImage ? (
                            <ImageIcon className="w-4 h-4 shrink-0 text-[#FDBA74]" aria-hidden="true" />
                          ) : isPreviewableVideo ? (
                            <Video className="w-4 h-4 shrink-0 text-[#FDBA74]" aria-hidden="true" />
                          ) : (
                            <Paperclip className="w-4 h-4 shrink-0 text-[#FDBA74]" aria-hidden="true" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="text-sm break-all">{msg.mediaAttachment.fileName}</div>
                            <div className="text-[11px] text-slate-300">
                              {formatFileSize(msg.mediaAttachment.sizeBytes)} · terenkripsi
                            </div>
                            {msg.attachmentUploadState === 'uploading' && (
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-amber-200" role="status">
                                <span>
                                  {isStaleUpload
                                    ? isSelf
                                      ? 'Unggahan tampaknya terhenti.'
                                      : 'Unggahan pengirim tampaknya terhenti.'
                                    : 'Lampiran sedang diunggah pengirim.'}
                                </span>
                                {isStaleUpload && isSelf && (
                                  <button
                                    type="button"
                                    disabled={sending}
                                    onClick={() => handleRequestAttachmentRetry(msg)}
                                    className="rounded-md border border-amber-200/30 px-2 py-1 text-amber-50 hover:bg-amber-200/10 disabled:opacity-50"
                                  >
                                    Pilih ulang berkas
                                  </button>
                                )}
                                {isStaleUpload && !isSelf && <span>Minta pengirim mencoba lagi.</span>}
                              </div>
                            )}
                            {msg.attachmentUploadState === 'failed' && (
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-red-300" role="status">
                                <span>Pengiriman gagal.{!isSelf ? ' Minta pengirim mencoba lagi.' : ''}</span>
                                {isSelf && (
                                  <button
                                    type="button"
                                    disabled={sending}
                                    onClick={() => handleRequestAttachmentRetry(msg)}
                                    className="rounded-md border border-red-300/25 px-2 py-1 text-red-100 hover:bg-red-300/10 disabled:opacity-50"
                                  >
                                    Pilih berkas dan coba lagi
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                          {(isPreviewableImage || isPreviewableVideo) && (
                            <button
                              type="button"
                              onClick={() => void handlePreviewAttachment(msg)}
                              disabled={downloadingAttachmentId !== null || msg.attachmentUploadState === 'uploading' || msg.attachmentUploadState === 'failed'}
                              aria-label={`${isPreviewableImage ? 'Lihat foto' : 'Putar video'} ${msg.mediaAttachment.fileName}`}
                              className="inline-flex items-center gap-1 rounded-lg bg-[#FDBA74]/15 px-2.5 py-1.5 text-xs text-[#FFEDD5] hover:bg-[#FDBA74]/25 disabled:opacity-50"
                            >
                              {isPreviewableImage ? (
                                <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <Video className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              {msg.attachmentUploadState === 'uploading'
                                ? 'Menunggu...'
                                : msg.attachmentUploadState === 'failed'
                                ? 'Gagal'
                                : downloadingAttachmentId === msg.id
                                ? `Membuka ${downloadProgressPercent ?? 0}%`
                                : isPreviewableImage
                                  ? 'Lihat foto'
                                  : 'Putar video'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleDownloadAttachment(msg)}
                            disabled={downloadingAttachmentId !== null || msg.attachmentUploadState === 'uploading' || msg.attachmentUploadState === 'failed'}
                            aria-label={`Unduh ${msg.mediaAttachment.fileName}`}
                            className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1.5 text-xs text-amber-100 hover:bg-white/15 disabled:opacity-50"
                          >
                            <Download className="h-3.5 w-3.5" aria-hidden="true" />
                            {msg.attachmentUploadState === 'uploading'
                              ? 'Menunggu...'
                              : msg.attachmentUploadState === 'failed'
                                ? 'Gagal'
                              : downloadingAttachmentId === msg.id
                                ? `Mengunduh ${downloadProgressPercent ?? 0}%`
                                : 'Unduh'}
                          </button>
                          {downloadingAttachmentId === msg.id && (
                            <button
                              type="button"
                              onClick={() => downloadAbortControllerRef.current?.abort()}
                              className="rounded-lg bg-white/10 px-2.5 py-1.5 text-xs text-stone-300 hover:bg-white/15"
                            >
                              Batalkan
                            </button>
                          )}
                          </div>
                          {msg.plaintext.trim() && (
                            <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">
                              {msg.plaintext}
                            </p>
                          )}
                        </div>
                      ) : msg.kind === 'voice' ? (
                        <div className="flex items-center gap-3 py-1">
                          <Mic className="w-4 h-4 shrink-0 text-[#FDBA74]" aria-hidden="true" />
                          <div className="flex-1 min-w-[140px]">
                            <div className="flex items-center gap-0.5 h-4">
                              {[35, 70, 50, 90, 45, 80, 60, 100, 55, 75, 40, 65].map((h, i) => (
                                <span
                                  key={i}
                                  className="w-1 rounded-xs bg-[#FDBA74]/90"
                                  style={{ height: `${h}%` }}
                                />
                              ))}
                            </div>
                            <div className="text-[11px] font-mono tabular-nums mt-1 text-slate-300">
                              Pesan suara · {formatDuration(msg.voiceDurationSec ?? 12)}
                            </div>
                          </div>
                        </div>
                      ) : (
                        <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">
                          {msg.plaintext}
                        </p>
                      )}

                      <div className="mt-2 flex min-w-0 items-center justify-end gap-1.5 text-[10px] text-stone-300/80">
                        {isPinned && <Pin className="h-3 w-3 fill-amber-300 text-amber-300" aria-label="Pesan disematkan" />}
                        {isStarred && <Star className="h-3 w-3 fill-amber-300 text-amber-300" aria-label="Pesan berbintang" />}
                        {msg.edited && <span className="text-stone-400">diedit</span>}
                        <span className="font-mono tabular-nums">{msg.timestamp}</span>
                        {msg.expiresAtMs && (
                          <span
                            className="inline-flex items-center text-amber-200/85"
                            title={`Pesan dan lampiran ini akan dihapus otomatis pada ${new Date(msg.expiresAtMs).toLocaleString('id-ID')}`}
                            aria-label="Pesan sementara dengan timer penghapusan"
                          >
                            <Clock className="h-3 w-3" aria-hidden="true" />
                          </span>
                        )}
                        {isSelf && (
                          <span
                            aria-label={isGroupMessage
                              ? `Diterima ${groupDeliveredCount} dari ${groupRecipientCount} anggota, dibaca ${groupReadCount} dari ${groupRecipientCount}`
                              : `Status pesan: ${msg.status}`}
                            title={isGroupMessage
                              ? `Diterima ${groupDeliveredCount} dari ${groupRecipientCount} anggota · dibaca ${groupReadCount} dari ${groupRecipientCount}`
                              : undefined}
                            className="inline-flex shrink-0 items-center gap-0.5"
                          >
                            {(isGroupMessage ? groupReadComplete : msg.status === 'read') ? (
                              <CheckCheck className="h-3.5 w-3.5 text-[#FDBA74]" />
                            ) : (isGroupMessage ? groupDeliveredComplete : msg.status === 'delivered') ? (
                              <CheckCheck className="h-3.5 w-3.5 opacity-80" />
                            ) : (
                              <Check className="h-3.5 w-3.5 opacity-80" />
                            )}
                            {isGroupMessage && msg.deliveredByUids && (
                              <span className="text-[9px] text-stone-300">
                                {groupDeliveredCount}/{groupRecipientCount}
                              </span>
                            )}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={(event) => {
                            if (messageActionMenuId === msg.id) {
                              setMessageActionMenuId(null);
                              return;
                            }
                            messageActionMenuTriggerRef.current = event.currentTarget;
                            setMessageActionMenuPosition({ top: 8, left: 8 });
                            setMessageActionMenuId(msg.id);
                          }}
                          aria-label={`Aksi pesan dari ${msg.senderName}`}
                          aria-haspopup="menu"
                          aria-expanded={messageActionMenuId === msg.id}
                          className="ml-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-stone-300 hover:bg-white/10 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#FDBA74]"
                        >
                          <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </div>

                      {messageActionMenuId === msg.id && createPortal(
                        <div
                          ref={messageActionMenuRef}
                          role="menu"
                          aria-label="Aksi pesan"
                          className="fixed z-[100] max-h-[70vh] w-56 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl border border-white/10 bg-[#17191d] p-1.5 text-sm text-stone-100 shadow-2xl"
                          style={{ top: messageActionMenuPosition.top, left: messageActionMenuPosition.left }}
                        >
                          <button type="button" role="menuitem" onClick={() => { setMessageActionMenuId(null); setReplyingTo(msg); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10">
                            <Reply className="h-4 w-4" aria-hidden="true" /> Balas
                          </button>
                          {canEditMessage && (
                            <button type="button" role="menuitem" onClick={() => { setMessageActionMenuId(null); handleStartEditingMessage(msg); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10">
                              <Pencil className="h-4 w-4" aria-hidden="true" /> Edit
                            </button>
                          )}
                          <button type="button" role="menuitem" disabled={starSavingMessageId !== null} onClick={() => { setMessageActionMenuId(null); void handleToggleMessageStar(msg); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 disabled:opacity-50">
                            <Star className={`h-4 w-4 ${isStarred ? 'fill-amber-300 text-amber-300' : ''}`} aria-hidden="true" /> {isStarred ? 'Hapus dari berbintang' : 'Bintangi pesan'}
                          </button>
                          {!msg.deletedForEveryone && (
                            <button type="button" role="menuitem" disabled={pinSavingMessageId !== null} onClick={() => { setMessageActionMenuId(null); void handleTogglePinnedMessage(msg); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 disabled:opacity-50">
                              <Pin className={`h-4 w-4 ${isPinned ? 'fill-amber-300 text-amber-300' : ''}`} aria-hidden="true" /> {isPinned ? 'Lepas sematan' : pinSavingMessageId === msg.id ? 'Menyimpan sematan…' : 'Sematkan'}
                            </button>
                          )}
                          {(msg.plaintext.trim() || msg.mediaAttachment) && (
                            <button type="button" role="menuitem" disabled={msg.attachmentUploadState === 'uploading' || msg.attachmentUploadState === 'failed'} onClick={() => { setMessageActionMenuId(null); setForwardingError(null); setForwardingConversationIds([]); setForwardingMessage(msg); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40">
                              <Forward className="h-4 w-4" aria-hidden="true" /> Teruskan
                            </button>
                          )}
                          {(msg.plaintext.trim() || msg.mediaLabel || msg.mediaAttachment?.fileName) && (
                            <button type="button" role="menuitem" onClick={() => { setMessageActionMenuId(null); void handleCopyMessage(msg); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10">
                              {copyFeedback?.messageId === msg.id && copyFeedback.label === 'Tersalin' ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
                              {copyFeedback?.messageId === msg.id ? copyFeedback.label : 'Salin'}
                            </button>
                          )}
                          <div role="separator" className="my-1 border-t border-white/10" />
                          <button type="button" role="menuitem" disabled={hidingMessageId !== null} onClick={() => { setMessageActionMenuId(null); void handleHideMessageForMe(msg); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 disabled:opacity-50">
                            <EyeOff className="h-4 w-4" aria-hidden="true" /> {hidingMessageId === msg.id ? 'Menghapus…' : 'Hapus untuk saya'}
                          </button>
                          {canDeleteForEveryone && (
                            <button type="button" role="menuitem" disabled={deletingMessageId !== null} onClick={() => { setMessageActionMenuId(null); void handleDeleteMessageForEveryone(msg); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-red-200 hover:bg-red-500/10 disabled:opacity-50">
                              <Trash2 className="h-4 w-4" aria-hidden="true" /> {deletingMessageId === msg.id ? 'Menghapus…' : 'Hapus untuk semua'}
                            </button>
                          )}
                          {msg.envelope && (
                            <button type="button" role="menuitem" onClick={() => { setMessageActionMenuId(null); setInspectedMsgId(isInspected ? null : msg.id); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10">
                              <Code2 className="h-4 w-4" aria-hidden="true" /> {isInspected ? 'Tutup inspeksi E2EE' : 'Inspeksi E2EE'}
                            </button>
                          )}
                        </div>,
                        document.body
                      )}
                    </div>

                    {isInspected && msg.envelope && (
                      <div
                        className="mt-1.5 max-w-[86%] sm:max-w-[70%] p-3 bg-[#071329]/95 border border-[#FDBA74]/35 text-stone-100 rounded-xl text-[11px] font-mono space-y-1 overflow-x-auto"
                        data-testid="ciphertext-inspector"
                      >
                        <div className="text-[#FDBA74] font-semibold">
                          Amplop Ciphertext Zero-Knowledge ({msg.envelope.protocol})
                        </div>
                        <div>
                          Algoritma: {msg.envelope.algorithm} · Ratchet #{msg.envelope.ratchetStep}
                          {msg.envelope.senderKeyEpoch
                            ? ` · Epoch ${msg.envelope.senderKeyEpoch}`
                            : ''}
                        </div>
                        <div>IV (96-bit): {msg.envelope.ivBase64}</div>
                        <div className="break-all text-slate-300">
                          Ciphertext: {msg.envelope.ciphertextBase64}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              {hasNewerLoadedMessages && activeConv && (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      const nextStartIndex = Math.min(
                        visibleMessageStartIndex + CHAT_MESSAGE_RENDER_BATCH_SIZE,
                        Math.max(0, activeMessages.length - CHAT_MESSAGE_RENDER_WINDOW_SIZE)
                      );
                      const firstNewerMessage = activeMessages[nextStartIndex];
                      if (firstNewerMessage) {
                        setMessageWindow({
                          conversationId: activeConv.id,
                          firstMessageId: firstNewerMessage.id,
                        });
                      }
                    }}
                    className="rounded-full border border-white/12 bg-white/5 px-4 py-2 text-xs text-slate-300 hover:bg-white/10 hover:text-white"
                  >
                    Muat pesan lebih baru
                  </button>
                </div>
              )}
              <div ref={messagesEndRef} />
              </div>
              {newMessagesWhileReading > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    isNearMessageFeedBottomRef.current = true;
                    setNewMessagesWhileReading(0);
                    const latestWindowStart = Math.max(
                      0,
                      activeMessages.length - CHAT_MESSAGE_RENDER_WINDOW_SIZE
                    );
                    const latestWindowFirstMessage = activeMessages[latestWindowStart];
                    if (latestWindowFirstMessage && activeConv) {
                      setMessageWindow({
                        conversationId: activeConv.id,
                        firstMessageId: latestWindowFirstMessage.id,
                      });
                    }
                    window.requestAnimationFrame(() => {
                      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
                    });
                  }}
                  className="absolute bottom-3 left-1/2 z-20 -translate-x-1/2 rounded-full border border-[#FDBA74]/45 bg-[#0B1D3A] px-4 py-2 text-xs font-semibold text-[#FFEDD5] shadow-lg hover:bg-[#102A54]"
                  aria-label={`Tampilkan ${newMessagesWhileReading} pesan baru`}
                >
                  {newMessagesWhileReading} pesan baru ↓
                </button>
              )}
            </div>

            {/* Product Picker Popover for Business Chats */}
            {showProductPicker && activeConv.kind === 'business' && (
              <div className="px-4 py-3 bg-[#0B1D3A]/94 border-t border-[#FDBA74]/18 space-y-2 shrink-0">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-white">
                    Kirim Kartu Produk dari Katalog Bisnis
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowProductPicker(false)}
                    aria-label="Tutup pemilih katalog"
                    className="p-1 text-slate-400 hover:text-white cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {businessProducts
                    .filter((p) => p.active)
                    .map((prod) => (
                      <button
                        key={prod.id}
                        type="button"
                        onClick={() => handleSendProductCard(prod)}
                        className="text-left p-2.5 bg-[#102A54]/85 hover:bg-[#3A2B14]/90 border border-amber-200/15 hover:border-[#FDBA74]/45 rounded-xl transition-colors cursor-pointer"
                      >
                        <div className="text-xs font-semibold text-stone-100 truncate">
                          {prod.title}
                        </div>
                        <div className="text-[11px] font-mono text-[#FDBA74] mt-0.5 tabular-nums">
                          {formatIdr(prod.priceIdr)}
                        </div>
                      </button>
                    ))}
                </div>
              </div>
            )}

            {/* Composer Footer */}
            <footer className="px-4 py-3 bg-[#0B1D3A]/90 backdrop-blur-md border-t border-[#FDBA74]/18 shrink-0">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                onChange={handleAttachFile}
                disabled={sending}
                className="hidden"
                aria-label="Unggah berkas media terenkripsi"
              />
              <input
                ref={retryAttachmentInputRef}
                type="file"
                onChange={handleRetryAttachmentFileChange}
                disabled={sending}
                className="hidden"
                aria-label="Pilih ulang lampiran yang gagal dikirim"
              />
              {attachmentError && (
                <p role="alert" className="mb-2 text-xs text-red-300">
                  {attachmentError}
                </p>
              )}
              {activeConv && failedAttachmentRetries.some((item) => item.conversationId === activeConv.id) && (
                <button
                  type="button"
                  onClick={() => void handleRetryFailedAttachments()}
                  disabled={sending}
                  className="mb-2 rounded-lg border border-amber-200/30 px-3 py-1.5 text-xs font-medium text-amber-100 hover:bg-amber-200/10 disabled:opacity-50"
                >
                  Coba lagi {failedAttachmentRetries.filter((item) => item.conversationId === activeConv.id).length} berkas gagal
                </button>
              )}
              {sendingAttachment && activeConv.id === sendingAttachment.conversationId && (
                <div
                  role="status"
                  aria-live="polite"
                  className="mb-2 flex min-w-0 items-center gap-2 text-xs text-amber-100"
                >
                  <span
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-amber-200/30 border-t-amber-200"
                  />
                  <span className="truncate">
                    {({
                      preparing: 'Menyiapkan',
                      reading: 'Membaca',
                      encrypting: 'Mengenkripsi',
                      uploading: 'Mengirim',
                      complete: 'Selesai',
                    } as const)[sendingAttachment.phase]} berkas {sendingAttachment.index}/{sendingAttachment.total}: {sendingAttachment.name} (
                    {formatFileSize(sendingAttachment.sizeBytes)})
                    {sendingAttachment.phase === 'uploading' && sendingAttachment.progressPercent !== null
                      ? ` · ${sendingAttachment.progressPercent}%`
                      : '…'}
                  </span>
                </div>
              )}
              {sendingAttachment?.phase === 'uploading' && activeConv.id === sendingAttachment.conversationId && (
                <div
                  className="mb-2 h-1 overflow-hidden rounded-full bg-white/10"
                  role="progressbar"
                  aria-label={`Progres pengiriman ${sendingAttachment.name}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={sendingAttachment.progressPercent ?? 0}
                >
                  <div
                    className="h-full rounded-full bg-amber-300 transition-[width] duration-200"
                    style={{ width: `${sendingAttachment.progressPercent ?? 0}%` }}
                  />
                </div>
              )}
              {editingMessage && (
                <div className="mb-2 flex items-center gap-2 rounded-xl border border-amber-200/25 bg-[#102A54]/75 px-3 py-2">
                  <Pencil className="h-4 w-4 shrink-0 text-[#FDBA74]" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[11px] font-semibold text-[#FDBA74]">
                      Mengedit pesan
                    </p>
                    <p className="truncate text-xs text-slate-300">{editingMessage.plaintext}</p>
                  </div>
                  <button
                    type="button"
                    onClick={handleCancelEditingMessage}
                    aria-label="Batalkan edit pesan"
                    className="rounded-full p-1.5 text-slate-300 hover:bg-white/10 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}

              {replyingTo && (
                <div className="mb-2 flex items-center gap-2 rounded-xl border border-[#FDBA74]/25 bg-[#102A54]/75 px-3 py-2">
                  <Reply className="w-4 h-4 shrink-0 text-[#FDBA74]" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] font-semibold text-[#FDBA74] truncate">
                      Membalas {replyingTo.senderName}
                    </p>
                    <p className="text-xs text-slate-300 truncate">
                      {replyingTo.plaintext ||
                        replyingTo.mediaLabel ||
                        replyingTo.mediaAttachment?.fileName ||
                        'Pesan'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setReplyingTo(null)}
                    aria-label="Batalkan balasan"
                    className="p-1.5 rounded-full text-slate-300 hover:text-white hover:bg-white/10 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}

              {recordingVoice ? (
                <div className="flex items-center justify-between gap-3 px-4 py-2 bg-[#102A54]/92 border border-amber-200/20 rounded-full">
                  <div className="flex items-center gap-2 text-xs font-mono text-white tabular-nums">
                    <Mic className="w-4 h-4 text-red-400" aria-hidden="true" />
                    <span>
                      Merekam pesan suara... {formatDuration(voiceSec)} /{' '}
                      {formatDuration(MAX_VOICE_DURATION_SECONDS)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleCancelVoiceRecording}
                      className="px-3 py-1.5 text-xs font-medium text-stone-200 bg-white/10 rounded-full hover:bg-white/15 cursor-pointer"
                    >
                      Batal
                    </button>
                    <button
                      type="button"
                      onClick={handleStopAndSendVoice}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#071329] bg-gradient-to-r from-[#FFEDD5] via-[#FDBA74] to-[#FB923C] hover:brightness-105 rounded-full cursor-pointer"
                    >
                      <Square className="w-3 h-3" aria-hidden="true" />
                      Kirim Suara
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleSubmitText} className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={Boolean(editingMessage) || sending || activePeerBlocked}
                    aria-label="Lampirkan beberapa foto atau berkas terenkripsi"
                    title={`Maksimal ${MAX_CHAT_ATTACHMENT_SIZE_MIB} MiB per berkas dan per pengiriman; isi berkas dienkripsi sebelum disimpan`}
                    className="p-2 text-slate-300 hover:text-white hover:bg-white/10 disabled:opacity-40 rounded-full transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    <Paperclip className="w-4 h-4" />
                  </button>

                  {activeConv.kind === 'business' && (
                    <button
                      type="button"
                      onClick={() => setShowProductPicker((v) => !v)}
                      disabled={Boolean(editingMessage) || sending || activePeerBlocked}
                      aria-label="Lampirkan kartu produk bisnis"
                      className="p-2 text-slate-300 hover:text-white hover:bg-white/10 disabled:opacity-40 rounded-full transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center shrink-0 cursor-pointer"
                    >
                      <ShoppingBag className="w-4 h-4" />
                    </button>
                  )}

                  <label htmlFor="message-composer-input" className="sr-only">
                    Tulis pesan terenkripsi
                  </label>
                  <input
                    id="message-composer-input"
                    type="text"
                    value={draftText}
                    disabled={activePeerBlocked && !editingMessage}
                    onChange={(e) => {
                      setActiveDraftText(e.target.value);
                      onTypingChange(activeConv.id, e.target.value.length > 0);
                    }}
                    placeholder={
                      editingMessage
                        ? 'Edit pesan terenkripsi...'
                        : activeConv.kind === 'business'
                        ? 'Ketik "harga" atau "katalog" untuk uji Auto-Reply...'
                        : 'Ketik pesan terenkripsi...'
                    }
                    className="flex-1 min-w-0 px-4 py-2.5 text-sm bg-[#102A54]/92 border border-amber-200/20 rounded-full text-stone-100 placeholder:text-slate-400 focus:outline-none focus:border-[#FDBA74]/65 transition-colors"
                  />

                  <button
                    type="button"
                    onClick={() => void handleStartVoiceRecording()}
                    disabled={sending || Boolean(editingMessage) || activePeerBlocked}
                    aria-label="Rekam pesan suara"
                    className="p-2 text-slate-300 hover:text-white hover:bg-white/10 disabled:opacity-40 rounded-full transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    <Mic className="w-4 h-4" />
                  </button>

                  <button
                    type="submit"
                    disabled={!draftText.trim() || sending || activePeerBlocked}
                    aria-label={editingMessage ? 'Simpan perubahan pesan' : 'Kirim pesan'}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-[#071329] bg-gradient-to-r from-[#FFEDD5] via-[#FDBA74] to-[#FB923C] hover:brightness-105 disabled:opacity-40 rounded-full transition-all whitespace-nowrap shrink-0 cursor-pointer min-h-[40px]"
                  >
                    {editingMessage ? (
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <Send className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span className="hidden sm:inline">{editingMessage ? 'Simpan' : 'Kirim'}</span>
                  </button>
                </form>
              )}
            </footer>
          </>
        )}
      </section>

      {showStarredMessages && activeConv && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Pesan berbintang di obrolan ${activeConv.name}`}
          className="fixed inset-0 z-50 flex justify-end bg-black/65"
          onClick={() => setShowStarredMessages(false)}
        >
          <section
            className="flex h-full w-full max-w-xl flex-col border-l border-[#FDBA74]/25 bg-[#071329] text-stone-100 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-4 sm:px-6">
              <div className="min-w-0">
                <h2 className="truncate text-base font-semibold">Pesan Berbintang</h2>
                <p className="mt-0.5 truncate text-xs text-slate-400">{activeConv.name} · {starredMessageIds.length} pesan</p>
              </div>
              <button
                type="button"
                onClick={() => setShowStarredMessages(false)}
                aria-label="Tutup pesan berbintang"
                className="rounded-full p-2 text-slate-300 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </header>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-6">
              {starredMessages.length === 0 ? (
                <div className="flex min-h-48 flex-col items-center justify-center gap-2 text-center text-sm text-slate-400">
                  <Star className="h-6 w-6 text-amber-300" aria-hidden="true" />
                  <p>Belum ada pesan berbintang di obrolan ini.</p>
                  <p className="max-w-sm text-xs text-slate-500">Ketuk ikon bintang pada pesan untuk menyimpannya di daftar pribadi ini.</p>
                </div>
              ) : (
                starredMessages.map((message) => {
                  const excerpt = message.plaintext.trim() ||
                    message.mediaAttachment?.fileName ||
                    message.product?.title ||
                    (message.kind === 'voice' ? 'Pesan suara' : 'Lampiran');
                  return (
                    <article key={message.id} className="rounded-xl border border-white/10 bg-white/[0.035] p-3 sm:p-4">
                      <div className="flex items-start gap-3">
                        <Star className="mt-0.5 h-4 w-4 shrink-0 fill-amber-300 text-amber-300" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <p className="text-[11px] text-amber-200">{message.senderName} · {message.timestamp}</p>
                          <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-sm text-stone-100">{excerpt}</p>
                        </div>
                      </div>
                      <div className="mt-3 flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => void handleToggleMessageStar(message)}
                          disabled={starSavingMessageId !== null}
                          className="rounded-lg px-3 py-2 text-xs text-slate-300 hover:bg-white/8 hover:text-white disabled:opacity-50"
                        >
                          Hapus bintang
                        </button>
                        <button
                          type="button"
                          onClick={() => handleJumpToMessage(message.id)}
                          className="rounded-lg border border-[#FDBA74]/25 px-3 py-2 text-xs text-amber-100 hover:bg-[#FDBA74]/10"
                        >
                          Lihat pesan
                        </button>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>
        </div>
      )}

      {showSharedMedia && activeConv && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Media dan dokumen di obrolan ${activeConv.name}`}
          className="fixed inset-0 z-50 flex justify-end bg-black/65"
          onClick={() => setShowSharedMedia(false)}
        >
          <section
            className="flex h-full w-full max-w-xl flex-col border-l border-[#FDBA74]/25 bg-[#071329] text-stone-100 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-4 sm:px-6">
              <div className="min-w-0">
                <h2 className="truncate text-base font-semibold">Media &amp; Dokumen</h2>
                <p className="mt-0.5 truncate text-xs text-slate-400">
                  {activeConv.name} · {sharedAttachments.length} lampiran dari pesan yang dimuat
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSharedMedia(false)}
                aria-label="Tutup media dan dokumen"
                className="rounded-full p-2 text-slate-300 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </header>

            <div className="flex gap-2 overflow-x-auto border-b border-white/10 px-4 py-3 sm:px-6">
              {([
                ['media', 'Foto & Video', sharedMediaCounts.media],
                ['documents', 'Dokumen', sharedMediaCounts.documents],
                ['voice', 'Pesan Suara', sharedMediaCounts.voice],
              ] as const).map(([filter, label, count]) => (
                <button
                  key={filter}
                  type="button"
                  aria-pressed={sharedMediaFilter === filter}
                  onClick={() => setSharedMediaFilter(filter)}
                  className={`shrink-0 rounded-full border px-3 py-1.5 text-xs transition-colors ${
                    sharedMediaFilter === filter
                      ? 'border-[#FDBA74]/60 bg-[#FDBA74]/15 text-[#FFEDD5]'
                      : 'border-white/10 text-slate-300 hover:bg-white/5'
                  }`}
                >
                  {label} ({count})
                </button>
              ))}
            </div>

            {attachmentError && (
              <p role="alert" className="mx-4 mt-3 rounded-lg border border-red-400/25 bg-red-950/50 px-3 py-2 text-xs text-red-200 sm:mx-6">
                {attachmentError}
              </p>
            )}

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-6">
              {filteredSharedAttachments.length === 0 ? (
                <div className="flex min-h-48 flex-col items-center justify-center gap-2 text-center text-sm text-slate-400">
                  <Paperclip className="h-6 w-6 text-slate-500" aria-hidden="true" />
                  <p>
                    {hasMoreMessages
                      ? 'Lampiran lama mungkin ada di bagian riwayat yang belum dimuat.'
                      : `Belum ada ${sharedMediaFilter === 'media' ? 'foto atau video' : sharedMediaFilter === 'voice' ? 'pesan suara' : 'dokumen'} di obrolan ini.`}
                  </p>
                </div>
              ) : (
                filteredSharedAttachments.map((message) => {
                  const attachment = message.mediaAttachment;
                  if (!attachment) return null;
                  const contentType = attachment.contentType.toLowerCase();
                  const isImage = PREVIEWABLE_IMAGE_MIME_TYPES.includes(contentType);
                  const isVideo = PREVIEWABLE_VIDEO_MIME_TYPES.includes(contentType);
                  const sizeLabel = formatFileSize(attachment.sizeBytes);

                  return (
                    <article key={message.id} className="rounded-xl border border-white/10 bg-white/[0.035] p-3 sm:p-4">
                      <div className="flex items-start gap-3">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#FDBA74]/20 bg-[#FDBA74]/10 text-[#FDBA74]">
                          {message.kind === 'voice' ? (
                            <Mic className="h-4 w-4" aria-hidden="true" />
                          ) : isImage ? (
                            <ImageIcon className="h-4 w-4" aria-hidden="true" />
                          ) : isVideo ? (
                            <Video className="h-4 w-4" aria-hidden="true" />
                          ) : (
                            <FileText className="h-4 w-4" aria-hidden="true" />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="break-all text-sm font-medium text-stone-100">{attachment.fileName}</p>
                          <p className="mt-0.5 text-[11px] text-slate-400">
                            {message.senderName} · {message.timestamp} · {sizeLabel} · terenkripsi
                          </p>
                        </div>
                      </div>

                      {message.kind === 'voice' && (
                        <div className="mt-3 rounded-lg bg-black/20 px-3 py-2">
                          <EncryptedVoiceNote message={message} onDownloadAttachment={onDownloadAttachment} />
                        </div>
                      )}

                      <div className="mt-3 flex flex-wrap justify-end gap-2">
                        {(isImage || isVideo) && (
                          <button
                            type="button"
                            onClick={() => void handlePreviewAttachment(message)}
                            disabled={downloadingAttachmentId !== null}
                            className="rounded-lg border border-[#FDBA74]/25 px-3 py-2 text-xs text-amber-100 hover:bg-[#FDBA74]/10 disabled:opacity-50"
                          >
                            {downloadingAttachmentId === message.id
                              ? `Membuka ${downloadProgressPercent ?? 0}%`
                              : isImage ? 'Lihat foto' : 'Putar video'}
                          </button>
                        )}
                        {message.kind !== 'voice' && (
                          <button
                            type="button"
                            onClick={() => void handleDownloadAttachment(message)}
                            disabled={downloadingAttachmentId !== null}
                            className="rounded-lg border border-white/10 px-3 py-2 text-xs text-stone-200 hover:bg-white/8 disabled:opacity-50"
                          >
                            {downloadingAttachmentId === message.id
                              ? `Mengunduh ${downloadProgressPercent ?? 0}%`
                              : 'Unduh'}
                          </button>
                        )}
                        {downloadingAttachmentId === message.id && (
                          <button
                            type="button"
                            onClick={() => downloadAbortControllerRef.current?.abort()}
                            className="rounded-lg px-3 py-2 text-xs text-slate-300 hover:bg-white/8"
                          >
                            Batalkan
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleJumpToMessage(message.id)}
                          className="rounded-lg px-3 py-2 text-xs text-slate-300 hover:bg-white/8 hover:text-white"
                        >
                          Lihat di obrolan
                        </button>
                      </div>
                    </article>
                  );
                })
              )}
              {hasMoreMessages && activeConv && (
                <div className="flex flex-col items-center gap-2 pt-2">
                  <p className="text-center text-xs text-slate-400">
                    Muat pesan lama untuk mencari lampiran sebelumnya.
                  </p>
                  <button
                    type="button"
                    disabled={loadingOlderMessages}
                    onClick={() => {
                      setAttachmentError(null);
                      void onLoadOlderMessages(activeConv.id).catch((error: unknown) => {
                        setAttachmentError(
                          error instanceof Error
                            ? error.message
                            : 'Pesan sebelumnya gagal dimuat.'
                        );
                      });
                    }}
                    className="rounded-full border border-[#FDBA74]/30 bg-[#FDBA74]/10 px-4 py-2 text-xs text-amber-100 hover:bg-[#FDBA74]/15 disabled:cursor-wait disabled:opacity-50"
                  >
                    {loadingOlderMessages ? 'Memuat pesan lama…' : 'Muat pesan lebih lama'}
                  </button>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {mediaPreview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`${mediaPreview.mediaKind === 'image' ? 'Pratinjau foto' : 'Pemutar video'} ${mediaPreview.fileName}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-3 sm:p-6"
          onClick={() => setMediaPreview(null)}
        >
          <div
            className="flex max-h-full w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#071329] shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
              <p className="truncate text-sm font-medium text-stone-100">{mediaPreview.fileName}</p>
              <button
                type="button"
                onClick={() => setMediaPreview(null)}
                aria-label="Tutup pratinjau media"
                className="rounded-full p-2 text-slate-300 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 items-center justify-center bg-black/40 p-2">
              {mediaPreview.mediaKind === 'image' ? (
                <img
                  src={mediaPreview.objectUrl}
                  alt={mediaPreview.fileName}
                  className="max-h-[75vh] max-w-full rounded-lg object-contain"
                />
              ) : (
                <video
                  src={mediaPreview.objectUrl}
                  controls
                  autoPlay
                  playsInline
                  className="max-h-[75vh] max-w-full rounded-lg"
                >
                  Browser ini tidak dapat memutar video tersebut.
                </video>
              )}
            </div>
          </div>
        </div>
      )}

      {forwardingMessage && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Teruskan pesan ke obrolan lain"
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md max-h-[80vh] flex flex-col rounded-2xl border border-[#FDBA74]/25 bg-[#0B1D3A] p-5 text-stone-100 shadow-2xl">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold">Teruskan pesan</h2>
              <button
                type="button"
                onClick={() => setForwardingMessage(null)}
                disabled={forwarding}
                aria-label="Tutup pilihan obrolan"
                className="rounded-full p-1.5 text-slate-300 hover:bg-white/10 hover:text-white disabled:opacity-50 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <p className="mb-3 text-xs text-slate-300">
              Pilih satu atau beberapa tujuan. Pesan dan lampiran akan dienkripsi ulang untuk tiap obrolan tujuan.
            </p>
            <p className="mb-3 line-clamp-2 rounded-lg border border-amber-200/10 bg-black/20 px-3 py-2 text-xs text-stone-200">
              {forwardingMessage.plaintext ||
                forwardingMessage.mediaAttachment?.fileName ||
                'Pesan'}
            </p>
            {forwardingError && (
              <p role="alert" className="mb-3 text-xs text-red-300">
                {forwardingError}
              </p>
            )}
            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
              {conversationsWithFavorites.filter((conversation) => conversation.id !== forwardingMessage.conversationId)
                .map((conversation) => (
                  <button
                    key={conversation.id}
                    type="button"
                    onClick={() => handleToggleForwardConversation(conversation.id)}
                    disabled={forwarding}
                    aria-pressed={forwardingConversationIds.includes(conversation.id)}
                    className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-white/8 disabled:opacity-50 cursor-pointer ${forwardingConversationIds.includes(conversation.id) ? 'bg-amber-300/10 ring-1 ring-[#FDBA74]/50' : ''}`}
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[#FDBA74]/25 bg-[#3B2318] text-xs font-semibold text-[#FFEDD5]">
                      {conversation.initials}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{conversation.name}</span>
                      <span className="block truncate text-[11px] text-slate-400">
                        {conversation.kind === 'group' ? 'Grup' : conversation.handle}
                      </span>
                    </span>
                    {forwardingConversationIds.includes(conversation.id) && (
                      <Check className="h-4 w-4 shrink-0 text-[#FDBA74]" aria-hidden="true" />
                    )}
                  </button>
                ))}
              {conversationsWithFavorites.filter((conversation) => conversation.id !== forwardingMessage.conversationId).length === 0 && (
                <p className="py-5 text-center text-xs text-slate-400">
                  Belum ada obrolan lain untuk tujuan pesan.
                </p>
              )}
            </div>
            <div className="mt-4 flex items-center justify-between gap-3 border-t border-white/10 pt-3">
              <span className="text-xs text-slate-300">
                {forwarding ? 'Mengirim…' : `${forwardingConversationIds.length} tujuan dipilih`}
              </span>
              <button
                type="button"
                onClick={() => void handleForwardMessage()}
                disabled={forwarding || forwardingConversationIds.length === 0}
                className="inline-flex items-center gap-2 rounded-full bg-[#FDBA74] px-4 py-2 text-xs font-semibold text-[#071329] hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Forward className="h-3.5 w-3.5" aria-hidden="true" />
                {forwarding ? 'Mengirim…' : 'Teruskan'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showGroupInfo && activeConv?.kind === 'group' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Info grup ${activeConv.name}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <section className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-2xl border border-[#FDBA74]/25 bg-[#0B1D3A] text-stone-100 shadow-2xl">
            <header className="flex items-start justify-between gap-3 border-b border-white/10 p-5">
              <div className="min-w-0">
                <h2 className="truncate text-lg font-semibold">{activeConv.name}</h2>
                <p className="mt-1 text-xs text-slate-300">
                  {activeConv.participantIds?.length ?? activeConv.participantCount} dari 50 anggota
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGroupInfo(false)}
                aria-label="Tutup info grup"
                className="rounded-full p-2 text-slate-300 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </header>

            <div className="min-h-0 space-y-4 overflow-y-auto p-5">
              {groupMemberError && (
                <p role="alert" className="rounded-lg border border-red-400/30 bg-red-950/50 p-3 text-xs text-red-200">
                  {groupMemberError}
                </p>
              )}
              <div>
                <h3 className="mb-2 text-sm font-semibold">Anggota</h3>
                <ul className="space-y-2">
                  {(activeConv.participantIds ?? []).map((uid) => {
                    const contact = contacts.find((item) => item.contactUid === uid);
                    const isCreator = uid === activeConv.creatorUid;
                    const isAdmin = isCreator || activeConv.adminUids?.includes(uid) === true;
                    const isSelf = uid === account.accountId;
                    const displayName = isSelf
                      ? 'Anda'
                      : contact?.contactName || contact?.profileName || `Pengguna ${uid.slice(0, 8)}`;
                    return (
                      <li key={uid} className="flex items-center gap-3 rounded-xl border border-white/10 bg-black/15 p-3">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#3B2318] text-xs font-semibold text-[#FFEDD5]">
                          {contact?.initials || displayName.slice(0, 2).toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{displayName}</span>
                          <span className="block text-[11px] text-slate-400">
                            {isCreator ? 'Pembuat grup · Admin' : isAdmin ? 'Admin grup' : 'Anggota'}
                          </span>
                        </span>
                        {isGroupCreator && !isCreator && !isSelf && (
                          <button
                            type="button"
                            disabled={groupMemberBusyUid !== null}
                            onClick={() => {
                              const action = isAdmin ? 'demote' : 'promote';
                              const prompt = isAdmin
                                ? `Turunkan ${displayName} dari admin menjadi anggota?`
                                : `Jadikan ${displayName} admin grup?`;
                              if (!window.confirm(prompt)) return;
                              setGroupMemberError(null);
                              setGroupMemberBusyUid(uid);
                              void onSetGroupAdmin(activeConv.id, uid, action)
                                .catch((error: unknown) => setGroupMemberError(error instanceof Error ? error.message : 'Peran admin gagal diubah.'))
                                .finally(() => setGroupMemberBusyUid(null));
                            }}
                            className="rounded-lg px-3 py-2 text-xs font-medium text-amber-100 hover:bg-amber-300/10 disabled:opacity-50"
                          >
                            {groupMemberBusyUid === uid ? 'Memproses…' : isAdmin ? 'Turunkan' : 'Jadikan admin'}
                          </button>
                        )}
                        {isGroupAdmin && !isCreator && !isSelf && (!isAdmin || isGroupCreator) && (
                          <button
                            type="button"
                            disabled={groupMemberBusyUid !== null}
                            onClick={() => {
                              if (!window.confirm(`Keluarkan ${displayName} dari grup? Pesan baru tidak akan bisa mereka baca.`)) return;
                              setGroupMemberError(null);
                              setGroupMemberBusyUid(uid);
                              void onManageGroupMember(activeConv.id, uid, 'remove')
                                .catch((error: unknown) => setGroupMemberError(error instanceof Error ? error.message : 'Anggota gagal dikeluarkan.'))
                                .finally(() => setGroupMemberBusyUid(null));
                            }}
                            className="rounded-lg px-3 py-2 text-xs font-medium text-red-200 hover:bg-red-500/15 disabled:opacity-50"
                          >
                            {groupMemberBusyUid === uid ? 'Memproses…' : 'Keluarkan'}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>

              {isGroupAdmin && (
                <div className="space-y-4 border-t border-white/10 pt-4">
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      setGroupMemberError(null);
                      setGroupNameBusy(true);
                      void onUpdateGroupName(activeConv.id, groupNameDraft)
                        .catch((error: unknown) => setGroupMemberError(error instanceof Error ? error.message : 'Nama grup gagal diubah.'))
                        .finally(() => setGroupNameBusy(false));
                    }}
                    className="space-y-2"
                  >
                    <label htmlFor="group-name-edit" className="block text-sm font-semibold">Nama grup</label>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <input
                        id="group-name-edit"
                        value={groupNameDraft}
                        onChange={(event) => setGroupNameDraft(event.target.value)}
                        maxLength={80}
                        disabled={groupNameBusy}
                        className="min-h-11 min-w-0 flex-1 rounded-lg border border-white/15 bg-[#071329] px-3 text-sm text-white"
                      />
                      <button
                        type="submit"
                        disabled={groupNameBusy || !groupNameDraft.trim() || groupNameDraft.trim() === activeConv.name}
                        className="min-h-11 rounded-lg bg-white/10 px-4 text-sm font-medium text-white hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {groupNameBusy ? 'Menyimpan…' : 'Simpan nama'}
                      </button>
                    </div>
                  </form>
                  {isGroupCreator && <div className="border-t border-white/10 pt-4">
                    <h3 className="mb-2 text-sm font-semibold">Serahkan pengelolaan grup</h3>
                    <p className="mb-3 text-xs leading-relaxed text-slate-300">
                      Anggota yang dipilih akan menjadi pengelola baru. Setelah itu kamu bisa keluar dari grup.
                    </p>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <select
                        value={selectedNewOwnerUid}
                        onChange={(event) => setSelectedNewOwnerUid(event.target.value)}
                        disabled={transferOwnerBusy}
                        className="min-h-11 min-w-0 flex-1 rounded-lg border border-white/15 bg-[#071329] px-3 text-sm text-white"
                        aria-label="Pilih pengelola baru grup"
                      >
                        <option value="">Pilih anggota…</option>
                        {(activeConv.participantIds ?? []).filter((uid) => uid !== account.accountId).map((uid) => {
                          const contact = contacts.find((item) => item.contactUid === uid);
                          return (
                            <option key={uid} value={uid}>
                              {contact?.contactName || contact?.profileName || `Pengguna ${uid.slice(0, 8)}`}
                            </option>
                          );
                        })}
                      </select>
                      <button
                        type="button"
                        disabled={!selectedNewOwnerUid || transferOwnerBusy}
                        onClick={() => {
                          const newOwnerUid = selectedNewOwnerUid;
                          const newOwner = contacts.find((item) => item.contactUid === newOwnerUid);
                          const name = newOwner?.contactName || newOwner?.profileName || 'anggota terpilih';
                          if (!window.confirm(`Serahkan pengelolaan grup kepada ${name}? Kamu tidak lagi menjadi pengelola.`)) return;
                          setGroupMemberError(null);
                          setTransferOwnerBusy(true);
                          void onTransferGroupOwnership(activeConv.id, newOwnerUid)
                            .then(() => setSelectedNewOwnerUid(''))
                            .catch((error: unknown) => setGroupMemberError(error instanceof Error ? error.message : 'Pengelolaan grup gagal diserahkan.'))
                            .finally(() => setTransferOwnerBusy(false));
                        }}
                        className="min-h-11 rounded-lg border border-amber-200/25 bg-amber-300/10 px-4 text-sm font-medium text-amber-100 hover:bg-amber-300/15 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {transferOwnerBusy ? 'Menyerahkan…' : 'Jadikan pengelola'}
                      </button>
                    </div>
                  </div>}
                  <h3 className="mb-2 text-sm font-semibold">Tambah anggota</h3>
                  <p className="mb-3 text-xs leading-relaxed text-slate-300">
                    Pilih dari kontak tersimpan. Kontak baru hanya menerima pesan setelah mereka ditambahkan; riwayat lama tetap terlindungi E2EE.
                  </p>
                  {(activeConv.participantIds?.length ?? activeConv.participantCount) >= 50 ? (
                    <p className="rounded-lg bg-amber-300/10 p-3 text-xs text-amber-100">Grup sudah mencapai batas 50 anggota.</p>
                  ) : contacts.filter((item) => !(activeConv.participantIds ?? []).includes(item.contactUid)).length === 0 ? (
                    <p className="rounded-lg bg-white/5 p-3 text-xs text-slate-300">Tidak ada kontak tersimpan lain untuk ditambahkan.</p>
                  ) : (
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <select
                        value={selectedGroupContactUid}
                        onChange={(event) => setSelectedGroupContactUid(event.target.value)}
                        disabled={groupMemberBusyUid !== null}
                        className="min-h-11 min-w-0 flex-1 rounded-lg border border-white/15 bg-[#071329] px-3 text-sm text-white"
                        aria-label="Pilih kontak untuk ditambahkan ke grup"
                      >
                        <option value="">Pilih kontak…</option>
                        {contacts.filter((item) => !(activeConv.participantIds ?? []).includes(item.contactUid)).map((contact) => (
                          <option key={contact.contactUid} value={contact.contactUid}>
                            {contact.contactName || contact.profileName}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={!selectedGroupContactUid || groupMemberBusyUid !== null}
                        onClick={() => {
                          const uid = selectedGroupContactUid;
                          setGroupMemberError(null);
                          setGroupMemberBusyUid(uid);
                          void onManageGroupMember(activeConv.id, uid, 'add')
                            .then(() => setSelectedGroupContactUid(''))
                            .catch((error: unknown) => setGroupMemberError(error instanceof Error ? error.message : 'Kontak gagal ditambahkan.'))
                            .finally(() => setGroupMemberBusyUid(null));
                        }}
                        className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-[#FDBA74] px-4 text-sm font-semibold text-[#071329] hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <UserPlus className="h-4 w-4" aria-hidden="true" />
                        Tambahkan
                      </button>
                    </div>
                  )}
                </div>
              )}
              {account.accountId !== activeConv.creatorUid && (
                <button
                  type="button"
                  disabled={groupMemberBusyUid !== null}
                  onClick={() => {
                    if (!window.confirm(`Keluar dari grup ${activeConv.name}? Kamu tidak akan menerima pesan baru di grup ini.`)) return;
                    setGroupMemberError(null);
                    setGroupMemberBusyUid(account.accountId);
                    void onManageGroupMember(activeConv.id, account.accountId, 'leave')
                      .then(() => {
                        setShowGroupInfo(false);
                        const fallback = conversations.find((item) => item.id !== activeConv.id);
                        if (fallback) handleSelectConv(fallback.id);
                        else onSelectConversation('');
                      })
                      .catch((error: unknown) => setGroupMemberError(error instanceof Error ? error.message : 'Tidak bisa keluar dari grup.'))
                      .finally(() => setGroupMemberBusyUid(null));
                  }}
                  className="w-full rounded-xl border border-red-400/30 px-4 py-3 text-left text-sm font-semibold text-red-200 hover:bg-red-500/10 disabled:opacity-50"
                >
                  {groupMemberBusyUid === account.accountId ? 'Keluar…' : 'Keluar dari grup'}
                </button>
              )}
              <p className="text-[11px] leading-relaxed text-slate-400">
                Saat anggota dikeluarkan, pesan yang sudah pernah diterima mungkin masih tersimpan di perangkatnya. Pesan baru hanya dienkripsi untuk anggota yang masih ada di grup.
              </p>
            </div>
          </section>
        </div>
      )}

      {/* Safety Number Verification Modal */}
      {showSafetyModal && activeConv && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Verifikasi Nomor Keamanan E2EE"
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
        >
          <div className="bg-[#0B1D3A]/96 backdrop-blur-md border border-[#FDBA74]/25 rounded-2xl max-w-md w-full p-6 space-y-4 text-stone-100 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-display font-bold text-white">
                  Verifikasi Nomor Keamanan
                </h3>
                <p className="text-xs text-slate-300 mt-1">
                  Bandingkan 60 digit sidik jari kriptografi SHA-256 ini dengan perangkat milik{' '}
                  <strong className="text-[#FDBA74]">{activeConv.name}</strong>.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSafetyModal(false)}
                aria-label="Tutup modal nomor keamanan"
                className="p-1.5 text-slate-400 hover:text-white rounded-full cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div
              className="p-4 bg-[#071329] border border-[#FDBA74]/25 rounded-xl font-mono text-sm tracking-wider text-center text-[#FDBA74] leading-loose tabular-nums"
              data-testid="safety-number-value"
            >
              {safetyNumber || 'Menghitung sidik jari SHA-256...'}
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">
              Bandingkan kode ini secara langsung di kedua perangkat. Kode yang cocok membantu memastikan kunci identitas lawan bicara sama.
            </p>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowSafetyModal(false)}
                className="px-4 py-2 text-xs font-semibold text-[#071329] bg-gradient-to-r from-[#FFEDD5] via-[#FDBA74] to-[#FB923C] hover:brightness-105 rounded-full cursor-pointer"
              >
                Selesai Verifikasi
              </button>
            </div>
          </div>
        </div>
      )}

      {/* WhatsApp-Style Contacts, Add Friend by Phone & New Group Modal */}
      {showNewModal && (
        <Suspense
          fallback={
            <div
              role="status"
              aria-live="polite"
              className="fixed inset-0 z-[80] grid place-items-center bg-black/70 p-4 text-sm text-stone-100"
            >
              Memuat kontakâ€¦
            </div>
          }
        >
          <WhatsAppContactModal
            open
            initialView={newModalView}
            currentUserPhone={account.phoneNumber}
            currentUserUid={account.accountId}
            contacts={contacts}
            directoryVisible={directoryVisible}
            onSearchUserDirectory={onSearchUserDirectory}
            onAddDirectoryContact={onAddDirectoryContact}
            onSetDirectoryVisibility={onSetDirectoryVisibility}
            onClose={() => setShowNewModal(false)}
            onOpenQrOptional={() => {
              setShowNewModal(false);
              onOpenJoinBarcode('invite');
            }}
            onLookupPhone={onLookupPhone}
            onSaveContactAndChat={onSaveContactAndChat}
            onOpenChatWithContact={onOpenChatWithContact}
            onDeleteContact={onDeleteContact}
            onGetContactKeyFingerprint={onGetContactKeyFingerprint}
            onRefreshContactKey={onRefreshContactKey}
            onCreateConversation={async (params) => {
              await onCreateConversation(params);
              setMobileShowThread(true);
            }}
            onSelectConversation={(conversationId) => {
              handleSelectConv(conversationId);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
