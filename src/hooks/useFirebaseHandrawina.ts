import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import type { DocumentData, QueryDocumentSnapshot } from 'firebase/firestore';
import {
  auth,
  registerWithPhoneAndPin,
  signInWithGooglePopup,
  signInWithPhoneAndPin,
  signOutHandrawina,
  testFirestoreConnection,
} from '../firebase';
import type {
  AccountProfile,
  AppSettings,
  CallRecord,
  ChatMessage,
  Conversation,
  ConversationKind,
  EncryptedMediaAttachment,
  PairedDevice,
  StatusAudience,
  StatusTheme,
  StatusUpdate,
} from '../types/handrawina';
import { DEFAULT_APP_SETTINGS } from '../utils/settingsAndDialer';
import {
  resolvePeerPerspective,
  type FirestoreConversationRecord,
} from '../utils/multiUserChat';
import {
  extractPhoneFromAuthEmail,
  normalizePhoneForAuth,
  resolveWhatsAppConversationMeta,
  type PhoneDirectoryRecord,
  type SavedContactRecord,
  type UserDirectoryProfile,
} from '../utils/phoneAuthAndContacts';
import {
  searchUserDirectoryPage,
  createIdentityKeyBackupFile,
  restoreIdentityKeyFromBackupFile,
  saveUserDirectoryContact,
  bootstrapAuthenticatedUser,
  createFirestoreGroupConversation,
  createFirestoreStatus,
  clearFirestoreCallHistory,
  deleteFirestoreCallLog,
  deleteFirestoreStatus,
  deleteUserContact,
  downloadFirestoreEncryptedAttachment,
  downloadFirestoreEncryptedAttachmentToSink,
  getCurrentContactKeyFingerprint,
  loadOrCreateUserIdentityKey,
  logFirestoreCall,
  lookupPhoneDirectory,
  markFirestoreMessagesDelivered,
  markFirestoreMessagesRead,
  loadOlderConversationMessages,
  markFirestoreStatusViewed,
  mintFirestoreQrToken,
  redeemFirestoreQrToken,
  removeUserDevice,
  refreshSavedContactPublicKey,
  saveContactAndStartDirectChat,
  saveUserContactOnly,
  sendFirestoreEncryptedMessage,
  setFirestoreConversationPreference,
  setFirestoreConversationPinnedMessages,
  setFirestoreConversationMuted,
  setFirestoreUserBlocked,
  subscribeConversationMessages,
  subscribeUserCallLogs,
  subscribeUserContacts,
  subscribeUserBlockedUsers,
  subscribeUserConversationPreferences,
  subscribeUserMutedConversations,
  subscribeUserConversations,
  subscribeUserDevices,
  subscribeUserStatuses,
  updateFirestoreTyping,
  updateFirestoreGroupMember,
  updateFirestoreGroupName,
  updateFirestoreGroupAdmin,
  transferFirestoreGroupOwnership,
  updateUserDirectoryVisibility,
  updateUserPrivateSettings,
  type PersistentIdentityKey,
  type FirestoreConversationPreference,
  type EncryptedAttachmentDownloadSink,
  type UserDirectoryCursor,
  type UserDirectoryPage,
  type ConversationMessagePageInfo,
} from '../services/handrawinaFirestore';
import { approveDevicePairing } from '../services/devicePairing';
import {
  endCallRoom,
  subscribeIncomingCalls,
  type IncomingCallNotification,
} from '../services/webrtcSignaling';
import {
  hasSavedWebPushSubscription,
  hasStoredWebPushSubscription,
  isWebPushClientConfigured,
  notifyWebPushRecipients,
  registerWebPushNotifications,
  unregisterWebPushNotifications,
} from '../services/webPushNotifications';
import type { JoinBarcodeMode, MintedJoinToken } from '../components/app/JoinBarcodeModal';

export interface UnsavedPeerInfo {
  peerUid: string;
  peerPhone: string;
  peerProfileName: string;
  peerFingerprint: string;
  peerPublicKeyX: string;
  peerPublicKeyY: string;
}

export interface FirebaseHandrawinaState {
  authReady: boolean;
  firebaseUser: User | null;
  authError: string | null;
  clearAuthError: () => void;
  cloudBootstrapping: boolean;
  identityKey: PersistentIdentityKey | null;
  identityKeyLinked: boolean;
  createIdentityBackup: () => Promise<{ fileText: string; recoveryKey: string }>;
  restoreIdentityBackup: (fileText: string, recoveryKey: string) => Promise<void>;
  account: AccountProfile | null;
  settings: AppSettings;
  rawConversations: FirestoreConversationRecord[];
  conversations: Conversation[];
  contacts: SavedContactRecord[];
  blockedUserIds: string[];
  mutedConversationIds: string[];
  conversationPreferences: Record<string, FirestoreConversationPreference>;
  conversationPreferencesLoaded: boolean;
  loadMessagesForSearch: () => Promise<void>;
  messageHistoryByConv: Record<string, { hasMore: boolean; loading: boolean }>;
  loadOlderMessages: (conversationId: string) => Promise<string | null>;
  directoryVisible: boolean;
  unsavedPeerByConv: Record<string, UnsavedPeerInfo | null>;
  messagesByConv: Record<string, ChatMessage[]>;
  devices: PairedDevice[];
  statuses: StatusUpdate[];
  calls: CallRecord[];
  typingByConv: Record<string, string | null>;
  incomingCall: IncomingCallNotification | null;
  webPushEnabled: boolean;
  webPushPermission: NotificationPermission | 'unsupported';
  webPushError: string | null;
  enableWebPush: () => Promise<void>;
  disableWebPush: () => Promise<void>;
  dismissIncomingCall: () => void;
  rejectIncomingCall: () => Promise<{ ok: boolean; error?: string }>;
  signInPhone: (params: { phoneInput: string; countryCode: string; pin: string }) => Promise<boolean>;
  registerPhone: (params: {
    phoneInput: string;
    countryCode: string;
    pin: string;
    displayName: string;
  }) => Promise<boolean>;
  signInGoogle: () => Promise<void>;
  signOutUser: () => Promise<void>;
  lookupPhone: (
    phoneInput: string,
    countryCode?: string
  ) => Promise<
    | { ok: true; found: true; entry: PhoneDirectoryRecord }
    | { ok: true; found: false; normalizedFormatted: string; phoneKey: string }
    | { ok: false; error: string }
  >;
  searchUserDirectory: (
    searchText: string,
    cursor?: UserDirectoryCursor | null
  ) => Promise<UserDirectoryPage>;
  addDirectoryContact: (
    profile: UserDirectoryProfile
  ) => Promise<{ ok: boolean; message: string }>;
  setDirectoryVisibility: (visible: boolean) => Promise<void>;
  saveContactAndChat: (params: {
    peer: PhoneDirectoryRecord;
    contactName: string;
  }) => Promise<{ ok: boolean; conversationId?: string; message: string }>;
  openChatWithSavedContact: (
    contact: SavedContactRecord
  ) => Promise<{ ok: boolean; conversationId?: string; message: string }>;
  saveUnsavedPeerFromConv: (params: {
    conversationId: string;
    contactName: string;
  }) => Promise<{ ok: boolean; message: string }>;
  deleteContact: (contactUid: string) => Promise<void>;
  getContactKeyFingerprint: (contactUid: string) => Promise<string>;
  refreshContactKey: (contactUid: string, expectedFingerprint: string) => Promise<void>;
  mintQrToken: (mode: JoinBarcodeMode, existingCallRoomCode?: string | null) => Promise<MintedJoinToken>;
  redeemQrCode: (params: {
    code: string;
    memberName?: string;
  }) => Promise<{
    ok: boolean;
    mode?: JoinBarcodeMode;
    message: string;
    conversationId?: string;
    callRoomCode?: string;
  }>;
  sendMessage: (params: {
    conversationId: string;
    plaintext: string;
    clientMessageId?: string;
    retryExistingClientMessage?: boolean;
    kind?: ChatMessage['kind'];
    voiceDurationSec?: number;
    mediaLabel?: string;
    mediaSizeKb?: number;
    attachment?: File;
    replyTo?: NonNullable<ChatMessage['replyTo']>;
    expiresInSec?: number;
  }) => Promise<{ notificationError?: string }>;
  downloadAttachment: (params: {
    conversationId: string;
    messageId: string;
    senderUid: string;
    attachment: EncryptedMediaAttachment;
    onProgress?: (progress: { downloadedBytes: number; totalBytes: number }) => void;
    signal?: AbortSignal;
  }) => Promise<Blob>;
  downloadAttachmentToSink: (params: {
    conversationId: string;
    messageId: string;
    senderUid: string;
    attachment: EncryptedMediaAttachment;
    onProgress?: (progress: { downloadedBytes: number; totalBytes: number }) => void;
    signal?: AbortSignal;
    sink: EncryptedAttachmentDownloadSink;
  }) => Promise<void>;
  setConversationMuted: (conversationId: string, muted: boolean) => Promise<void>;
  setUserBlocked: (blockedUid: string, blocked: boolean) => Promise<void>;
  setConversationPreference: (
    conversationId: string,
    preference: FirestoreConversationPreference
  ) => Promise<void>;
  setConversationPinnedMessages: (conversationId: string, messageIds: string[]) => Promise<void>;
  createConversation: (params: {
    name: string;
    kind: ConversationKind;
    memberUids?: string[];
  }) => Promise<string | null>;
  manageGroupMember: (conversationId: string, memberUid: string, action: 'add' | 'remove' | 'leave') => Promise<void>;
  updateGroupName: (conversationId: string, name: string) => Promise<void>;
  setGroupAdmin: (conversationId: string, memberUid: string, action: 'promote' | 'demote') => Promise<void>;
  transferGroupOwnership: (conversationId: string, newOwnerUid: string) => Promise<void>;
  setTyping: (conversationId: string, isTyping: boolean) => void;
  markConversationRead: (conversationId: string) => void;
  createStatus: (params: {
    text: string;
    theme: StatusTheme;
    audience: StatusAudience;
    captionTag?: string;
  }) => Promise<{ ok: boolean; createdId?: string; error?: string }>;
  markStatusViewed: (statusId: string) => Promise<void>;
  deleteStatus: (statusId: string) => Promise<void>;
  revokeDevice: (deviceId: string) => Promise<void>;
  saveSettings: (params: {
    displayName?: string;
    settings: Partial<AppSettings>;
  }) => Promise<{ ok: boolean; message: string }>;
  resetSettings: () => Promise<void>;
  logCall: (params: Omit<CallRecord, 'id' | 'startedAt'>) => Promise<void>;
  deleteCallLog: (callId: string) => Promise<void>;
  clearCallHistory: () => Promise<void>;
  getPeerUidForConversation: (conversationId: string) => string | undefined;
}

function mergeMessagesByChronology(
  existing: ChatMessage[],
  incoming: ChatMessage[]
): ChatMessage[] {
  const byId = new Map(existing.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort(
    (left, right) =>
      (left.createdAtMs ?? 0) - (right.createdAtMs ?? 0) || left.id.localeCompare(right.id)
  );
}

export function useFirebaseHandrawina(activeConvId: string): FirebaseHandrawinaState {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [cloudBootstrapping, setCloudBootstrapping] = useState(false);

  const [identityKey, setIdentityKey] = useState<PersistentIdentityKey | null>(null);
  const [identityKeyLinked, setIdentityKeyLinked] = useState(true);
  const [displayName, setDisplayName] = useState<string>('');
  const [phoneNumber, setPhoneNumber] = useState<string>('+62 812-0000-0000');
  const [settings, setSettings] = useState<AppSettings>({ ...DEFAULT_APP_SETTINGS });
  const typingWriteStateRef = useRef(new Map<string, { isTyping: boolean; writtenAtMs: number }>());
  const [typingClockMs, setTypingClockMs] = useState(() => Date.now());
  const [directoryVisible, setDirectoryVisibleState] = useState(true);

  const [rawConversations, setRawConversations] = useState<FirestoreConversationRecord[]>([]);
  const rawConversationsRef = useRef(rawConversations);
  rawConversationsRef.current = rawConversations;
  const [contacts, setContacts] = useState<SavedContactRecord[]>([]);
  const [blockedUserIds, setBlockedUserIds] = useState<string[]>([]);
  const [mutedConversationIds, setMutedConversationIds] = useState<string[]>([]);
  const [conversationPreferences, setConversationPreferences] = useState<
    Record<string, FirestoreConversationPreference>
  >({});
  const [conversationPreferencesLoaded, setConversationPreferencesLoaded] = useState(false);
  const [messagesByConv, setMessagesByConv] = useState<Record<string, ChatMessage[]>>({});
  const messagesByConvRef = useRef(messagesByConv);
  messagesByConvRef.current = messagesByConv;
  const [messageHistoryByConv, setMessageHistoryByConv] = useState<
    Record<string, { hasMore: boolean; loading: boolean }>
  >({});
  const messageHistoryByConvRef = useRef(messageHistoryByConv);
  messageHistoryByConvRef.current = messageHistoryByConv;
  const messageHistoryCursorsRef = useRef(
    new Map<string, QueryDocumentSnapshot<DocumentData> | null>()
  );
  const allHistoryLoadedRef = useRef(new Set<string>());
  const loadingOlderMessagesRef = useRef(new Set<string>());
  const activeConvIdRef = useRef(activeConvId);
  activeConvIdRef.current = activeConvId;
  const searchMessageLoadsRef = useRef(
    new Map<string, { promise: Promise<void>; cancel: () => void }>()
  );
  const searchMessageLoadTimeRef = useRef(new Map<string, number>());
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [statuses, setStatuses] = useState<StatusUpdate[]>([]);
  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [incomingCall, setIncomingCall] = useState<IncomingCallNotification | null>(null);
  const dismissedCallRoomRef = useRef<string | null>(null);
  const [webPushEnabled, setWebPushEnabled] = useState(false);
  const [webPushPermission, setWebPushPermission] = useState<
    NotificationPermission | 'unsupported'
  >(() =>
    typeof window !== 'undefined' && 'Notification' in window
      ? Notification.permission
      : 'unsupported'
  );
  const [webPushError, setWebPushError] = useState<string | null>(null);

  // Startup Firestore connectivity test (required by Firebase skill)
  useEffect(() => {
    void testFirestoreConnection();
  }, []);

  // Auth state observer
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthReady(true);
      setConversationPreferences({});
      setConversationPreferencesLoaded(false);
      if (!user) {
        setIdentityKey(null);
        setIdentityKeyLinked(true);
        setDirectoryVisibleState(true);
        setRawConversations([]);
        setContacts([]);
        setBlockedUserIds([]);
        setMutedConversationIds([]);
        setConversationPreferences({});
        setMessagesByConv({});
        setMessageHistoryByConv({});
        messageHistoryCursorsRef.current.clear();
        allHistoryLoadedRef.current.clear();
        loadingOlderMessagesRef.current.clear();
        setDevices([]);
        setStatuses([]);
        setCalls([]);
        setIncomingCall(null);
      }
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    return () => {
      for (const load of searchMessageLoadsRef.current.values()) load.cancel();
      searchMessageLoadsRef.current.clear();
      searchMessageLoadTimeRef.current.clear();
    };
  }, [firebaseUser?.uid]);

  useEffect(() => {
    let active = true;
    if (!firebaseUser) {
      setWebPushEnabled(false);
      setWebPushError(null);
      return;
    }

    setWebPushPermission(
      typeof window !== 'undefined' && 'Notification' in window
        ? Notification.permission
        : 'unsupported'
    );
    if (!hasSavedWebPushSubscription()) {
      setWebPushEnabled(false);
      return;
    }

    void registerWebPushNotifications()
      .then(() => {
        if (active) {
          setWebPushEnabled(true);
          setWebPushError(null);
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setWebPushEnabled(false);
          setWebPushError(
            error instanceof Error ? error.message : 'Notifikasi perangkat gagal disiapkan.'
          );
        }
      });

    return () => {
      active = false;
    };
  }, [firebaseUser]);

  // Bootstrap user profile, phoneDirectory, ECDH keypair, and Firestore listeners once authenticated
  useEffect(() => {
    if (!authReady || !firebaseUser) return;
    let cancelled = false;
    const unsubscribers: (() => void)[] = [];
    let pendingIncomingCall: IncomingCallNotification | null = null;

    async function initCloudSession(user: User) {
      setCloudBootstrapping(true);
      setAuthError(null);
      setIdentityKeyLinked(false);
      try {
        const key = await loadOrCreateUserIdentityKey(user.uid);
        if (cancelled) return;
        setIdentityKey(key);

        const hydrated = await bootstrapAuthenticatedUser(user, key);
        if (cancelled) return;
        setDisplayName(hydrated.displayName);
        setPhoneNumber(hydrated.phoneNumber);
        setSettings(hydrated.settings);
        setDirectoryVisibleState(hydrated.directoryVisible);
        setIdentityKeyLinked(hydrated.identityKeyLinked);

        unsubscribers.push(
          subscribeUserConversations(user.uid, (list) => {
            if (!cancelled) setRawConversations(list);
          })
        );
        unsubscribers.push(
          subscribeUserContacts(user.uid, (list) => {
            if (!cancelled) setContacts(list);
          })
        );
        unsubscribers.push(
          subscribeUserBlockedUsers(user.uid, (blockedUids) => {
            if (!cancelled) setBlockedUserIds(blockedUids);
          })
        );
        unsubscribers.push(
          subscribeUserMutedConversations(user.uid, (list) => {
            if (!cancelled) setMutedConversationIds(list);
          })
        );
        unsubscribers.push(
          subscribeUserConversationPreferences(user.uid, (preferences) => {
            if (cancelled) return;
            setConversationPreferences(preferences);
            setConversationPreferencesLoaded(true);
          })
        );
        unsubscribers.push(
          subscribeUserDevices(user.uid, (list) => {
            if (!cancelled) setDevices(list);
          })
        );
        unsubscribers.push(
          subscribeUserCallLogs(user.uid, (list) => {
            if (!cancelled) setCalls(list);
          })
        );
        unsubscribers.push(
          subscribeIncomingCalls(user.uid, (notif) => {
            if (cancelled) return;
            const saveMissedCall = (call: IncomingCallNotification) => {
              if (dismissedCallRoomRef.current === call.roomCode) return;
              void logFirestoreCall(user.uid, {
                conversationId: call.conversationId || call.roomCode,
                peerName: call.hostName,
                mode: call.mode,
                topology: 'SFU-SFrame-E2EE',
                participants: [call.hostName, hydrated.displayName || user.displayName || 'Anda'],
                durationSec: 0,
                direction: 'incoming',
                outcome: 'missed',
              }).catch((error) => {
                console.error('Failed to save missed incoming call:', error);
              });
            };
            if (
              pendingIncomingCall &&
              (!notif || notif.roomCode !== pendingIncomingCall.roomCode)
            ) {
              saveMissedCall(pendingIncomingCall);
              pendingIncomingCall = null;
            }
            if (!notif) {
              setIncomingCall(null);
              return;
            }
            if (dismissedCallRoomRef.current === notif.roomCode) {
              pendingIncomingCall = null;
              setIncomingCall(null);
              return;
            }
            pendingIncomingCall = notif;
            setIncomingCall(notif);
          })
        );
      } catch (err) {
        if (!cancelled) {
          setAuthError(
            err instanceof Error ? err.message : 'Gagal menyinkronkan profil Firebase.'
          );
        }
      } finally {
        if (!cancelled) setCloudBootstrapping(false);
      }
    }

    void initCloudSession(firebaseUser);
    return () => {
      cancelled = true;
      for (const u of unsubscribers) u();
    };
  }, [authReady, firebaseUser]);

  useEffect(() => {
    if (!firebaseUser || !identityKey) return;
    return subscribeUserStatuses(firebaseUser.uid, identityKey, setStatuses);
  }, [firebaseUser, identityKey]);

  // Subscribe to real-time messages for the active conversation
  const activeCloudConv = useMemo(
    () =>
      rawConversations.find((c) => c.id === activeConvId) ??
      rawConversations[0] ??
      null,
    [rawConversations, activeConvId]
  );

  useEffect(() => {
    if (!firebaseUser || !identityKey || !activeCloudConv) return;
    const unsub = subscribeConversationMessages(
      activeCloudConv,
      firebaseUser.uid,
      identityKey,
      (msgs) => {
        setMessagesByConv((prev) => ({
          ...prev,
          [activeCloudConv.id]: mergeMessagesByChronology(
            prev[activeCloudConv.id] ?? [],
            msgs
          ),
        }));
        void markFirestoreMessagesDelivered(
          activeCloudConv.id,
          msgs,
          firebaseUser.uid,
          activeCloudConv.kind === 'group'
        ).catch(() => {});
      },
      undefined,
      {
        onPageInfo: (pageInfo: ConversationMessagePageInfo) => {
          messageHistoryCursorsRef.current.set(activeCloudConv.id, pageInfo.cursor);
          const hasMore = !allHistoryLoadedRef.current.has(activeCloudConv.id) && pageInfo.hasMore;
          setMessageHistoryByConv((current) => ({
            ...current,
            [activeCloudConv.id]: { hasMore, loading: false },
          }));
        },
      }
    );
    return () => unsub();
  }, [
    firebaseUser,
    identityKey,
    activeCloudConv?.id,
    activeCloudConv?.senderKeyEpoch,
    activeCloudConv?.userAPublicKeyX,
    activeCloudConv?.userBPublicKeyX,
  ]);

  const loadOlderMessages = useCallback(
    async (conversationId: string): Promise<string | null> => {
      if (!firebaseUser || !identityKey || loadingOlderMessagesRef.current.has(conversationId)) {
        return null;
      }
      const historyState = messageHistoryByConvRef.current[conversationId];
      const cursor = messageHistoryCursorsRef.current.get(conversationId);
      if (!historyState?.hasMore || !cursor) return null;
      const conversation = rawConversationsRef.current.find((item) => item.id === conversationId);
      if (!conversation) return null;

      loadingOlderMessagesRef.current.add(conversationId);
      setMessageHistoryByConv((current) => ({
        ...current,
        [conversationId]: { hasMore: true, loading: true },
      }));
      try {
        const page = await loadOlderConversationMessages(
          conversation,
          firebaseUser.uid,
          identityKey,
          cursor
        );
        if (auth.currentUser?.uid !== firebaseUser.uid) return null;
        if (page.cursor) messageHistoryCursorsRef.current.set(conversationId, page.cursor);
        const hasMore = !allHistoryLoadedRef.current.has(conversationId) && page.hasMore;
        setMessagesByConv((current) => ({
          ...current,
          [conversationId]: mergeMessagesByChronology(current[conversationId] ?? [], page.messages),
        }));
        setMessageHistoryByConv((current) => ({
          ...current,
          [conversationId]: { hasMore, loading: false },
        }));
        void markFirestoreMessagesDelivered(
          conversationId,
          page.messages,
          firebaseUser.uid,
          conversation.kind === 'group'
        ).catch(() => {});
        return page.messages[0]?.id ?? null;
      } catch (error) {
        setMessageHistoryByConv((current) => ({
          ...current,
          [conversationId]: { hasMore: true, loading: false },
        }));
        throw error;
      } finally {
        loadingOlderMessagesRef.current.delete(conversationId);
      }
    },
    [firebaseUser, identityKey]
  );

  const loadMessagesForSearch = useCallback(async () => {
    if (!firebaseUser || !identityKey) throw new Error('Akun belum siap untuk mencari pesan.');
    const now = Date.now();
    const conversationsToLoad = rawConversationsRef.current.filter(
      (conversation) => {
        const isActiveConversation = conversation.id === activeConvIdRef.current;
        const fullHistoryLoaded = allHistoryLoadedRef.current.has(conversation.id);
        const activeHistory = messageHistoryByConvRef.current[conversation.id];
        const lastLoadedAt = searchMessageLoadTimeRef.current.get(conversation.id) ?? 0;
        const isSearchCacheFresh = now - lastLoadedAt < 15_000;
        return (
          !fullHistoryLoaded && (
            messagesByConvRef.current[conversation.id] === undefined ||
            (isActiveConversation && activeHistory?.hasMore !== false) ||
            (!isActiveConversation && !isSearchCacheFresh)
          )
        );
      }
    );

    const loadConversation = (conversation: FirestoreConversationRecord): Promise<void> => {
      const inFlight = searchMessageLoadsRef.current.get(conversation.id);
      if (inFlight) return inFlight.promise;

      let unsubscribe = () => {};
      let settled = false;
      let resolveLoad!: () => void;
      let rejectLoad!: (error: unknown) => void;
      const promise = new Promise<void>((resolve, reject) => {
        resolveLoad = resolve;
        rejectLoad = reject;
      });
      const entry = {
        promise,
        cancel: () => {
          if (settled) return;
          settled = true;
          unsubscribe();
          resolveLoad();
        },
      };
      searchMessageLoadsRef.current.set(conversation.id, entry);

      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        if (searchMessageLoadsRef.current.get(conversation.id) === entry) {
          searchMessageLoadsRef.current.delete(conversation.id);
        }
        if (error) rejectLoad(error);
        else resolveLoad();
      };

      unsubscribe = subscribeConversationMessages(
        conversation,
        firebaseUser.uid,
        identityKey,
        (messages) => {
          if (settled) return;
          if (auth.currentUser?.uid === firebaseUser.uid) {
            setMessagesByConv((current) => ({
              ...current,
              [conversation.id]: mergeMessagesByChronology(current[conversation.id] ?? [], messages),
            }));
            searchMessageLoadTimeRef.current.set(conversation.id, Date.now());
            allHistoryLoadedRef.current.add(conversation.id);
            messageHistoryCursorsRef.current.set(conversation.id, null);
            setMessageHistoryByConv((current) => ({
              ...current,
              [conversation.id]: { hasMore: false, loading: false },
            }));
          }
          finish();
        },
        (error) => finish(error)
      );
      return promise;
    };

    // Searching encrypted chat content requires decrypting messages on this device.
    // Keep the one-time history loads bounded so a search across many chats does
    // not open every Firestore listener at once.
    const nextConversationIndex = { value: 0 };
    const workerCount = Math.min(4, conversationsToLoad.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextConversationIndex.value < conversationsToLoad.length) {
        const conversation = conversationsToLoad[nextConversationIndex.value];
        nextConversationIndex.value += 1;
        if (conversation) await loadConversation(conversation);
      }
    });
    const results = await Promise.allSettled(workers);
    const failedLoad = results.find((result) => result.status === 'rejected');
    if (failedLoad?.status === 'rejected') throw failedLoad.reason;
  }, [firebaseUser, identityKey]);

  const contactsByUid = useMemo(() => {
    const map: Record<string, SavedContactRecord> = {};
    for (const c of contacts) {
      map[c.contactUid] = c;
    }
    return map;
  }, [contacts]);

  const { conversations, unsavedPeerByConv } = useMemo(() => {
    if (!firebaseUser) {
      return {
        conversations: [] as Conversation[],
        unsavedPeerByConv: {} as Record<string, UnsavedPeerInfo | null>,
      };
    }
    const convList: Conversation[] = [];
    const unsavedMap: Record<string, UnsavedPeerInfo | null> = {};

    for (const rec of rawConversations) {
      const preference = conversationPreferences[rec.id];
      const deletedAtMs = preference?.deletedAtMs ?? 0;
      const latestMessageAtMs = rec.lastMessageAtMs ?? 0;
      if (deletedAtMs > 0 && latestMessageAtMs <= deletedAtMs) continue;

      const msgs = messagesByConv[rec.id] ?? [];
      const clearedAtMs = preference?.clearedAtMs ?? 0;
      const unread = msgs.filter(
        (message) =>
          (message.createdAtMs ?? 0) > clearedAtMs &&
          message.senderId !== firebaseUser.uid &&
          message.senderId !== 'system' &&
          (rec.kind === 'group'
            ? !message.readByUids?.includes(firebaseUser.uid)
            : message.status !== 'read')
      ).length;
      const meta = resolveWhatsAppConversationMeta(rec, firebaseUser.uid, unread, contactsByUid);
      convList.push(meta.conversation);

      if (!meta.isSavedContact && meta.peerUid) {
        const peer = resolvePeerPerspective(rec, firebaseUser.uid);
        unsavedMap[rec.id] = {
          peerUid: meta.peerUid,
          peerPhone: meta.peerPhone,
          peerProfileName: meta.peerProfileName,
          peerFingerprint: peer.peerFingerprint,
          peerPublicKeyX: peer.peerPublicKeyJwk?.x ?? '',
          peerPublicKeyY: peer.peerPublicKeyJwk?.y ?? '',
        };
      } else {
        unsavedMap[rec.id] = null;
      }
    }

    return { conversations: convList, unsavedPeerByConv: unsavedMap };
  }, [rawConversations, messagesByConv, firebaseUser, contactsByUid, conversationPreferences]);

  const typingByConv = useMemo(() => {
    const map: Record<string, string | null> = {};
    if (!firebaseUser) return map;
    for (const rec of rawConversations) {
      const expiresAtMs = rec.typingExpiresAtMs || (rec.updatedAtMs ? rec.updatedAtMs + 6_000 : 0);
      if (
        rec.typingUid &&
        rec.typingUid !== firebaseUser.uid &&
        rec.typingName &&
        expiresAtMs > typingClockMs
      ) {
        const saved = contactsByUid[rec.typingUid];
        map[rec.id] = saved ? saved.contactName : rec.typingName;
      } else {
        map[rec.id] = null;
      }
    }
    return map;
  }, [rawConversations, firebaseUser, contactsByUid, typingClockMs]);

  useEffect(() => {
    const now = Date.now();
    const nextExpiry = rawConversations
      .filter((rec) => rec.typingUid && rec.typingUid !== firebaseUser?.uid)
      .map((rec) => rec.typingExpiresAtMs || (rec.updatedAtMs ? rec.updatedAtMs + 6_000 : 0))
      .filter((expiry) => expiry > now)
      .sort((a, b) => a - b)[0];
    if (!nextExpiry) return;
    const timer = window.setTimeout(
      () => setTypingClockMs(Date.now()),
      Math.max(0, nextExpiry - now + 20)
    );
    return () => window.clearTimeout(timer);
  }, [rawConversations, firebaseUser?.uid]);

  const account: AccountProfile | null = useMemo(() => {
    if (!firebaseUser) return null;
    const name = displayName || firebaseUser.displayName || 'Pengguna Handrawina';
    const fp = identityKey?.fingerprintHex ?? '0000000000000000';
    return {
      accountId: firebaseUser.uid,
      displayName: name,
      phoneNumber,
      phoneHashShort: `uid-${firebaseUser.uid.slice(0, 8)}`,
      primaryIdentityPubShort: `ECDH-${fp.slice(0, 12).toUpperCase()}`,
      primaryPhoneOnline: true,
    };
  }, [firebaseUser, displayName, phoneNumber, identityKey]);

  const clearAuthError = useCallback(() => setAuthError(null), []);

  const signInPhone = useCallback(
    async (params: { phoneInput: string; countryCode: string; pin: string }): Promise<boolean> => {
      setAuthError(null);
      try {
        await signInWithPhoneAndPin(params);
        return true;
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : 'Gagal masuk dengan nomor telepon.');
        return false;
      }
    },
    []
  );

  const registerPhone = useCallback(
    async (params: {
      phoneInput: string;
      countryCode: string;
      pin: string;
      displayName: string;
    }): Promise<boolean> => {
      setAuthError(null);
      try {
        await registerWithPhoneAndPin(params);
        return true;
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : 'Gagal mendaftarkan nomor telepon.');
        return false;
      }
    },
    []
  );

  const signInGoogle = useCallback(async () => {
    setAuthError(null);
    try {
      await signInWithGooglePopup();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal masuk dengan Google.';
      if (msg.includes('popup-closed-by-user')) {
        setAuthError('Jendela login ditutup sebelum selesai. Silakan coba lagi.');
      } else {
        setAuthError(msg);
      }
    }
  }, []);

  const signOutUser = useCallback(async () => {
    if (webPushEnabled || hasStoredWebPushSubscription()) {
      try {
        await unregisterWebPushNotifications();
      } catch (error) {
        console.error('Unable to unregister web push before signing out:', error);
      }
    }
    await signOutHandrawina();
  }, [webPushEnabled]);

  const enableWebPush = useCallback(async () => {
    setWebPushError(null);
    try {
      await registerWebPushNotifications({ requestPermission: true });
      setWebPushEnabled(true);
      setWebPushPermission(Notification.permission);
    } catch (error) {
      setWebPushPermission(
        typeof window !== 'undefined' && 'Notification' in window
          ? Notification.permission
          : 'unsupported'
      );
      setWebPushError(
        error instanceof Error ? error.message : 'Notifikasi perangkat gagal diaktifkan.'
      );
      throw error;
    }
  }, []);

  const disableWebPush = useCallback(async () => {
    setWebPushError(null);
    try {
      await unregisterWebPushNotifications();
      setWebPushEnabled(false);
      setWebPushPermission(
        typeof window !== 'undefined' && 'Notification' in window
          ? Notification.permission
          : 'unsupported'
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Notifikasi perangkat gagal dinonaktifkan.';
      setWebPushError(message);
      throw error;
    }
  }, []);

  const lookupPhone = useCallback(
    async (phoneInput: string, countryCode = '+62') => {
      if (!firebaseUser) {
        return {
          ok: false as const,
          error: 'Masuk terlebih dahulu dengan nomor telepon Anda untuk mencari kontak.',
        };
      }
      return lookupPhoneDirectory(phoneInput, countryCode);
    },
    [firebaseUser]
  );

  const searchUserDirectory = useCallback(
    (searchText: string, cursor: UserDirectoryCursor | null = null) => {
      if (!firebaseUser) {
        return Promise.reject(new Error('Masuk terlebih dahulu untuk melihat direktori pengguna.'));
      }
      return searchUserDirectoryPage(searchText, cursor);
    },
    [firebaseUser]
  );

  const addDirectoryContact = useCallback(
    async (profile: UserDirectoryProfile) => {
      if (!firebaseUser) {
        return { ok: false, message: 'Masuk terlebih dahulu untuk menambahkan kontak.' };
      }
      try {
        await saveUserDirectoryContact(firebaseUser.uid, profile);
        return { ok: true, message: `${profile.displayName} ditambahkan ke kontak.` };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : 'Gagal menambahkan kontak.',
        };
      }
    },
    [firebaseUser]
  );

  const setDirectoryVisibility = useCallback(
    async (visible: boolean) => {
      if (!firebaseUser) throw new Error('Masuk terlebih dahulu untuk mengubah visibilitas.');
      await updateUserDirectoryVisibility(firebaseUser.uid, visible);
      setDirectoryVisibleState(visible);
    },
    [firebaseUser]
  );

  const saveContactAndChat = useCallback(
    async (params: { peer: PhoneDirectoryRecord; contactName: string }) => {
      if (!firebaseUser || !identityKey) {
        return { ok: false, message: 'Silakan masuk dengan nomor telepon terlebih dahulu.' };
      }
      if (params.peer.uid === firebaseUser.uid) {
        return { ok: false, message: 'Ini adalah nomor telepon akun Anda sendiri.' };
      }
      try {
        const res = await saveContactAndStartDirectChat({
          ownerUid: firebaseUser.uid,
          ownerName: displayName || firebaseUser.displayName || 'Pengguna Handrawina',
          ownerPhone:
            firebaseUser.phoneNumber ||
            extractPhoneFromAuthEmail(firebaseUser.email)?.formatted ||
            '',
          ownerIdentityKey: identityKey,
          peer: params.peer,
          contactName: params.contactName,
          existingConversationIds: rawConversations.map((c) => c.id),
        });
        return {
          ok: true,
          conversationId: res.conversationId,
          message: `Kontak "${params.contactName}" disimpan. Ruang chat E2EE siap digunakan.`,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : 'Gagal menyimpan kontak.',
        };
      }
    },
    [firebaseUser, identityKey, displayName, rawConversations]
  );

  const openChatWithSavedContact = useCallback(
    async (contact: SavedContactRecord) => {
      return saveContactAndChat({
        contactName: contact.contactName,
        peer: {
          phoneKey: contact.phoneKey,
          phoneNumber: contact.phoneNumber,
          uid: contact.contactUid,
          displayName: contact.profileName,
          initials: contact.initials,
          aboutText: contact.aboutText,
          fingerprintHex: contact.fingerprintHex,
          publicKeyJwkX: contact.publicKeyJwkX,
          publicKeyJwkY: contact.publicKeyJwkY,
          online: true,
        },
      });
    },
    [saveContactAndChat]
  );

  const saveUnsavedPeerFromConv = useCallback(
    async (params: { conversationId: string; contactName: string }) => {
      if (!firebaseUser) {
        return { ok: false, message: 'Belum masuk akun.' };
      }
      const info = unsavedPeerByConv[params.conversationId];
      if (!info) {
        return { ok: false, message: 'Kontak sudah tersimpan.' };
      }
      const cleanName = params.contactName.trim();
      if (!cleanName) {
        return { ok: false, message: 'Nama kontak tidak boleh kosong.' };
      }
      const norm = normalizePhoneForAuth(info.peerPhone || '');
      const phoneKey = norm.ok ? norm.identity.phoneKey : '6200000000';
      const formattedPhone = norm.ok ? norm.identity.formatted : info.peerPhone || '+62 800-0000-0000';

      try {
        await saveUserContactOnly({
          ownerUid: firebaseUser.uid,
          contactUid: info.peerUid,
          contactName: cleanName,
          profileName: info.peerProfileName,
          phoneNumber: formattedPhone,
          phoneKey,
          aboutText: '',
          fingerprintHex: info.peerFingerprint || '0000000000000000',
          publicKeyJwkX: info.peerPublicKeyX,
          publicKeyJwkY: info.peerPublicKeyY,
        });
        return {
          ok: true,
          message: `"${cleanName}" berhasil disimpan ke daftar kontak Anda.`,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : 'Gagal menyimpan kontak.',
        };
      }
    },
    [firebaseUser, unsavedPeerByConv]
  );

  const deleteContact = useCallback(
    async (contactUid: string) => {
      if (!firebaseUser) return;
      await deleteUserContact(firebaseUser.uid, contactUid);
    },
    [firebaseUser]
  );

  const getContactKeyFingerprint = useCallback(
    (contactUid: string) => getCurrentContactKeyFingerprint(contactUid),
    []
  );

  const refreshContactKey = useCallback(
    async (contactUid: string, expectedFingerprint: string) => {
      if (!firebaseUser) throw new Error('Silakan masuk terlebih dahulu.');
      await refreshSavedContactPublicKey(firebaseUser.uid, contactUid, expectedFingerprint);
    },
    [firebaseUser]
  );

  const mintQrToken = useCallback(
    async (mode: JoinBarcodeMode, existingCallRoomCode?: string | null) => {
      if (!firebaseUser || !identityKey) {
        throw new Error('Silakan masuk dengan nomor telepon terlebih dahulu.');
      }
      return mintFirestoreQrToken({
        mode,
        creatorUid: firebaseUser.uid,
        creatorName: displayName || firebaseUser.displayName || 'Pengguna Handrawina',
        identityKey,
        existingCallRoomCode,
      });
    },
    [firebaseUser, identityKey, displayName]
  );

  const redeemQrCode = useCallback(
    async (params: {
      code: string;
      memberName?: string;
      deviceTransferSecret?: string;
    }) => {
      if (!firebaseUser || !identityKey) {
        return { ok: false, message: 'Silakan masuk dengan nomor telepon terlebih dahulu.' };
      }
      if (params.code.toUpperCase().startsWith('HND-LINK-')) {
        return {
          ...(await approveDevicePairing({
            code: params.code.toUpperCase(),
            user: firebaseUser,
            identityKey,
            deviceLabel: params.memberName,
          })),
          mode: 'pair' as const,
        };
      }
      const result = await redeemFirestoreQrToken({
        code: params.code,
        redeemerUid: firebaseUser.uid,
        redeemerName: displayName || firebaseUser.displayName || 'Pengguna Handrawina',
        redeemerIdentityKey: identityKey,
        existingConversationIds: rawConversations.map((c) => c.id),
        deviceLabel: params.memberName,
        deviceTransferSecret: params.deviceTransferSecret,
      });
      if (result.transferredIdentityKey) {
        try {
          const hydrated = await bootstrapAuthenticatedUser(firebaseUser, result.transferredIdentityKey);
          setIdentityKeyLinked(hydrated.identityKeyLinked);
        } finally {
          setIdentityKey(result.transferredIdentityKey);
        }
        const { transferredIdentityKey: _transferredIdentityKey, ...publicResult } = result;
        return publicResult;
      }
      return result;
    },
    [firebaseUser, identityKey, displayName, rawConversations]
  );

  const createIdentityBackup = useCallback(async () => {
    if (!firebaseUser || !identityKey) {
      throw new Error('Akun dan kunci E2EE belum siap untuk membuat cadangan.');
    }
    return createIdentityKeyBackupFile(firebaseUser.uid, identityKey);
  }, [firebaseUser, identityKey]);

  const restoreIdentityBackup = useCallback(
    async (fileText: string, recoveryKey: string) => {
      if (!firebaseUser || !identityKey) {
        throw new Error('Masuk ke akun Handrawina yang sama sebelum memulihkan kunci.');
      }
      const restoredIdentityKey = await restoreIdentityKeyFromBackupFile(
        firebaseUser.uid,
        fileText,
        recoveryKey
      );
      const hydrated = await bootstrapAuthenticatedUser(firebaseUser, restoredIdentityKey);
      setIdentityKey(restoredIdentityKey);
      setIdentityKeyLinked(hydrated.identityKeyLinked);
    },
    [firebaseUser, identityKey]
  );

  const sendMessage = useCallback(
    async (params: {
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
      replyTo?: NonNullable<ChatMessage['replyTo']>;
      expiresInSec?: number;
    }) => {
       if (!firebaseUser || !identityKey) return {};
      const conv = rawConversations.find((c) => c.id === params.conversationId);
       if (!conv) return {};
      const currentMsgs = messagesByConv[conv.id] ?? [];
      const messageId = await sendFirestoreEncryptedMessage({
        conversation: conv,
        senderUid: firebaseUser.uid,
        senderName: displayName || firebaseUser.displayName || 'Pengguna Handrawina',
        identityKey,
        plaintext: params.plaintext,
        clientMessageId: params.clientMessageId,
        retryExistingClientMessage: params.retryExistingClientMessage,
        kind: params.kind,
        voiceDurationSec: params.voiceDurationSec,
        mediaLabel: params.mediaLabel,
        mediaSizeKb: params.mediaSizeKb,
        attachment: params.attachment,
        onAttachmentProgress: params.onAttachmentProgress,
        replyTo: params.replyTo,
        expiresInSec: params.expiresInSec,
        ratchetStep: currentMsgs.length + 1,
      });
      if (!messageId) return {};
      if (!isWebPushClientConfigured()) return {};
      try {
        await notifyWebPushRecipients({
          conversationId: conv.id,
          messageId,
        });
        return {};
      } catch (error) {
        console.error('Message was sent but its push notification failed:', error);
        return {
          notificationError:
            'Pesan terkirim, tetapi notifikasi penerima tidak terkirim. Periksa konfigurasi layanan notifikasi.',
        };
      }
    },
    [firebaseUser, identityKey, rawConversations, messagesByConv, displayName]
  );

  const downloadAttachment = useCallback(
    (params: {
      conversationId: string;
      messageId: string;
      senderUid: string;
      attachment: EncryptedMediaAttachment;
      onProgress?: (progress: { downloadedBytes: number; totalBytes: number }) => void;
      signal?: AbortSignal;
    }) => downloadFirestoreEncryptedAttachment(params),
    []
  );

  const downloadAttachmentToSink = useCallback(
    (params: {
      conversationId: string;
      messageId: string;
      senderUid: string;
      attachment: EncryptedMediaAttachment;
      onProgress?: (progress: { downloadedBytes: number; totalBytes: number }) => void;
      signal?: AbortSignal;
      sink: EncryptedAttachmentDownloadSink;
    }) => downloadFirestoreEncryptedAttachmentToSink(params),
    []
  );

  const setConversationMuted = useCallback(
    async (conversationId: string, muted: boolean) => {
      if (!firebaseUser) throw new Error('Masuk akun sebelum mengubah notifikasi obrolan.');
      await setFirestoreConversationMuted(firebaseUser.uid, conversationId, muted);
    },
    [firebaseUser]
  );

  const setUserBlocked = useCallback(
    async (blockedUid: string, blocked: boolean) => {
      if (!firebaseUser) throw new Error('Masuk akun sebelum mengubah daftar blokir.');
      await setFirestoreUserBlocked(firebaseUser.uid, blockedUid, blocked);
    },
    [firebaseUser]
  );

  const setConversationPreference = useCallback(
    async (conversationId: string, preference: FirestoreConversationPreference) => {
      if (!firebaseUser) throw new Error('Masuk akun sebelum mengubah preferensi obrolan.');
      await setFirestoreConversationPreference(firebaseUser.uid, conversationId, preference);
    },
    [firebaseUser]
  );

  const setConversationPinnedMessages = useCallback(
    async (conversationId: string, messageIds: string[]) => {
      if (!firebaseUser) throw new Error('Masuk akun sebelum menyematkan pesan.');
      await setFirestoreConversationPinnedMessages(conversationId, messageIds);
    },
    [firebaseUser]
  );

  const createConversation = useCallback(
    async (params: { name: string; kind: ConversationKind; memberUids?: string[] }) => {
      if (!firebaseUser || !identityKey) return null;
      return createFirestoreGroupConversation({
        creatorUid: firebaseUser.uid,
        creatorName: displayName || firebaseUser.displayName || 'Pengguna Handrawina',
        identityKey,
        name: params.name,
        kind: params.kind,
        memberUids: params.memberUids,
      });
    },
    [firebaseUser, identityKey, displayName]
  );

  const manageGroupMember = useCallback(
    async (conversationId: string, memberUid: string, action: 'add' | 'remove' | 'leave') => {
      if (!firebaseUser || !identityKey) {
        throw new Error('Masuk akun dan pastikan kunci E2EE siap sebelum mengelola anggota grup.');
      }
      const conversation = rawConversations.find((item) => item.id === conversationId);
      if (!conversation) throw new Error('Grup tidak ditemukan.');
      await updateFirestoreGroupMember({
        actorUid: firebaseUser.uid,
        memberUid,
        conversation,
        identityKey,
        action,
      });
    },
    [firebaseUser, identityKey, rawConversations]
  );

  const updateGroupName = useCallback(
    async (conversationId: string, name: string) => {
      if (!firebaseUser) throw new Error('Masuk akun sebelum mengubah nama grup.');
      await updateFirestoreGroupName({ actorUid: firebaseUser.uid, conversationId, name });
    },
    [firebaseUser]
  );

  const setGroupAdmin = useCallback(
    async (conversationId: string, memberUid: string, action: 'promote' | 'demote') => {
      if (!firebaseUser) throw new Error('Masuk akun sebelum mengubah peran admin grup.');
      await updateFirestoreGroupAdmin({
        actorUid: firebaseUser.uid,
        conversationId,
        memberUid,
        action,
      });
    },
    [firebaseUser]
  );

  const transferGroupOwnership = useCallback(
    async (conversationId: string, newOwnerUid: string) => {
      if (!firebaseUser) throw new Error('Masuk akun sebelum menyerahkan pengelolaan grup.');
      await transferFirestoreGroupOwnership({
        actorUid: firebaseUser.uid,
        conversationId,
        newOwnerUid,
      });
    },
    [firebaseUser]
  );

  const setTyping = useCallback(
    (conversationId: string, isTyping: boolean) => {
      if (!firebaseUser) return;
      const enabled = settings.typingIndicatorsEnabled;
      const nextIsTyping = isTyping && enabled;
      const previous = typingWriteStateRef.current.get(conversationId);
      const now = Date.now();
      if (nextIsTyping && previous?.isTyping && now - previous.writtenAtMs < 2_000) return;
      if (!nextIsTyping && !previous?.isTyping) return;
      typingWriteStateRef.current.set(conversationId, {
        isTyping: nextIsTyping,
        writtenAtMs: now,
      });
      void updateFirestoreTyping(
        conversationId,
        firebaseUser.uid,
        displayName || firebaseUser.displayName || 'Pengguna',
        nextIsTyping
      );
    },
    [firebaseUser, displayName, settings.typingIndicatorsEnabled]
  );

  useEffect(() => {
    if (settings.typingIndicatorsEnabled) return;
    if (!firebaseUser) {
      typingWriteStateRef.current.clear();
      return;
    }
    for (const [conversationId, state] of typingWriteStateRef.current) {
      if (!state.isTyping) continue;
      typingWriteStateRef.current.set(conversationId, { isTyping: false, writtenAtMs: Date.now() });
      void updateFirestoreTyping(
        conversationId,
        firebaseUser.uid,
        displayName || firebaseUser.displayName || 'Pengguna',
        false
      );
    }
  }, [settings.typingIndicatorsEnabled, firebaseUser, displayName]);

  const markConversationRead = useCallback(
    (conversationId: string) => {
      if (!firebaseUser || !settings.readReceiptsEnabled) return;
      const msgs = messagesByConv[conversationId] ?? [];
      const conversation = rawConversations.find((item) => item.id === conversationId);
      void markFirestoreMessagesRead(
        conversationId,
        msgs,
        firebaseUser.uid,
        conversation?.kind === 'group'
      ).catch(() => {});
    },
    [firebaseUser, messagesByConv, rawConversations, settings.readReceiptsEnabled]
  );

  const createStatus = useCallback(
    async (params: {
      text: string;
      theme: StatusTheme;
      audience: StatusAudience;
      captionTag?: string;
    }) => {
      if (!firebaseUser) return { ok: false, error: 'Belum masuk akun.' };
      if (!identityKey) return { ok: false, error: 'Kunci E2EE perangkat belum siap.' };
      try {
        const createdId = await createFirestoreStatus({
          authorUid: firebaseUser.uid,
          authorName: displayName || firebaseUser.displayName || 'Pengguna Handrawina',
          identityKey,
          text: params.text,
          theme: params.theme,
          audience: params.audience,
          captionTag: params.captionTag,
          conversations: rawConversations,
          contactUids: contacts.map((c) => c.contactUid),
        });
        return { ok: true, createdId };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Gagal menerbitkan status.',
        };
      }
    },
    [firebaseUser, identityKey, displayName, rawConversations, contacts]
  );

  const markStatusViewed = useCallback(
    async (statusId: string) => {
      if (!firebaseUser) return;
      await markFirestoreStatusViewed(
        statusId,
        firebaseUser.uid,
        displayName || firebaseUser.displayName || 'Pengguna'
      );
    },
    [firebaseUser, displayName]
  );

  const deleteStatus = useCallback(async (statusId: string) => {
    await deleteFirestoreStatus(statusId);
  }, []);

  const revokeDevice = useCallback(
    async (deviceId: string) => {
      if (!firebaseUser) return;
      await removeUserDevice(firebaseUser.uid, deviceId);
    },
    [firebaseUser]
  );

  const saveSettings = useCallback(
    async (params: { displayName?: string; settings: Partial<AppSettings> }) => {
      if (!firebaseUser) return { ok: false, message: 'Belum masuk akun.' };
      await updateUserPrivateSettings(firebaseUser.uid, {
        ...params,
        phoneNumber,
      });
      if (params.displayName) setDisplayName(params.displayName);
      setSettings((prev) => ({ ...prev, ...params.settings }));
      return {
        ok: true,
        message: 'Pengaturan Handrawina disimpan permanen ke akun cloud Anda.',
      };
    },
    [firebaseUser, phoneNumber]
  );

  const resetSettings = useCallback(async () => {
    if (!firebaseUser) return;
    await updateUserPrivateSettings(firebaseUser.uid, {
      phoneNumber,
      settings: DEFAULT_APP_SETTINGS,
    });
    setSettings({ ...DEFAULT_APP_SETTINGS });
  }, [firebaseUser, phoneNumber]);

  const logCall = useCallback(
    async (params: Omit<CallRecord, 'id' | 'startedAt'>) => {
      if (!firebaseUser) return;
      await logFirestoreCall(firebaseUser.uid, params);
    },
    [firebaseUser]
  );

  const deleteCallLog = useCallback(
    async (callId: string) => {
      if (!firebaseUser) throw new Error('Masuk akun untuk menghapus riwayat panggilan.');
      await deleteFirestoreCallLog(firebaseUser.uid, callId);
    },
    [firebaseUser]
  );

  const clearCallHistory = useCallback(async () => {
    if (!firebaseUser) throw new Error('Masuk akun untuk menghapus riwayat panggilan.');
    await clearFirestoreCallHistory(firebaseUser.uid);
  }, [firebaseUser]);

  const getPeerUidForConversation = useCallback(
    (conversationId: string): string | undefined => {
      if (!firebaseUser) return undefined;
      const rec = rawConversations.find((c) => c.id === conversationId);
      if (!rec) return undefined;
      const peer = resolvePeerPerspective(rec, firebaseUser.uid);
      return peer.peerUid || undefined;
    },
    [rawConversations, firebaseUser]
  );

  const dismissIncomingCall = useCallback(() => {
    if (incomingCall) {
      dismissedCallRoomRef.current = incomingCall.roomCode;
    }
    setIncomingCall(null);
  }, [incomingCall]);

  const rejectIncomingCall = useCallback(async () => {
    if (!incomingCall) return { ok: false, error: 'Tidak ada panggilan masuk.' };
    const previousDismissedRoom = dismissedCallRoomRef.current;
    dismissedCallRoomRef.current = incomingCall.roomCode;
    try {
      await endCallRoom(incomingCall.roomCode);
      setIncomingCall(null);
      if (firebaseUser) {
        try {
          await logFirestoreCall(firebaseUser.uid, {
            conversationId: incomingCall.conversationId || incomingCall.roomCode,
            peerName: incomingCall.hostName,
            mode: incomingCall.mode,
            topology: 'SFU-SFrame-E2EE',
            participants: [incomingCall.hostName, displayName || 'Anda'],
            durationSec: 0,
            direction: 'incoming',
            outcome: 'declined',
          });
        } catch (error) {
          console.error('Failed to save declined incoming call:', error);
        }
      }
      return { ok: true };
    } catch (error) {
      if (dismissedCallRoomRef.current === incomingCall.roomCode) {
        dismissedCallRoomRef.current = previousDismissedRoom;
      }
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Gagal menolak panggilan.',
      };
    }
  }, [incomingCall, firebaseUser, displayName]);

  return {
    authReady,
    firebaseUser,
    authError,
    clearAuthError,
    cloudBootstrapping,
    identityKey,
    identityKeyLinked,
    createIdentityBackup,
    restoreIdentityBackup,
    account,
    settings,
    rawConversations,
    conversations,
    contacts,
    blockedUserIds,
    mutedConversationIds,
    conversationPreferences,
    conversationPreferencesLoaded,
    loadMessagesForSearch,
    messageHistoryByConv,
    loadOlderMessages,
    directoryVisible,
    unsavedPeerByConv,
    messagesByConv,
    devices,
    statuses,
    calls,
    typingByConv,
    incomingCall,
    webPushEnabled,
    webPushPermission,
    webPushError,
    enableWebPush,
    disableWebPush,
    dismissIncomingCall,
    rejectIncomingCall,
    signInPhone,
    registerPhone,
    signInGoogle,
    signOutUser,
    lookupPhone,
    searchUserDirectory,
    addDirectoryContact,
    setDirectoryVisibility,
    saveContactAndChat,
    openChatWithSavedContact,
    saveUnsavedPeerFromConv,
    deleteContact,
    getContactKeyFingerprint,
    refreshContactKey,
    mintQrToken,
    redeemQrCode,
    sendMessage,
    downloadAttachment,
    downloadAttachmentToSink,
    setConversationMuted,
    setUserBlocked,
    setConversationPreference,
    setConversationPinnedMessages,
    createConversation,
    manageGroupMember,
    updateGroupName,
    setGroupAdmin,
    transferGroupOwnership,
    setTyping,
    markConversationRead,
    createStatus,
    markStatusViewed,
    deleteStatus,
    revokeDevice,
    saveSettings,
    resetSettings,
    logCall,
    deleteCallLog,
    clearCallHistory,
    getPeerUidForConversation,
  };
}
