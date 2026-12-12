import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type Unsubscribe,
} from 'firebase/firestore';
import type { RemoteTrack, Room } from 'livekit-client';
import {
  Camera,
  CircleDashed,
  Image as ImageIcon,
  MessageSquare,
  MoreVertical,
  Phone,
  PhoneIncoming,
  PhoneOff,
  PhoneOutgoing,
  QrCode,
  Settings,
} from 'lucide-react';
import type {
  AccountProfile,
  AppSettings,
  AppWorkspaceTab,
  BusinessProduct,
  CallRecord,
  ChatMessage,
  Conversation,
  ConversationKind,
  PairedDevice,
  StatusAudience,
  StatusTheme,
  StatusUpdate,
} from './types/handrawina';
import { getTotalUnreadCount } from './utils/handrawinaState';
import type { ActiveCallSession } from './components/app/CallsWorkspace';
import type { JoinBarcodeMode } from './components/app/JoinBarcodeModal';
import type { OutgoingCallLaunchParams } from './components/app/OutgoingCallModal';
import type { SettingsCategory } from './components/app/SettingsWorkspace';
import { CinematicBackdrop } from './components/app/CinematicBackdrop';
import { AkuAiEmblem } from './components/app/AkuAiEmblem';
import { AuthGateScreen } from './components/app/AuthGateScreen';
import { useFirebaseHandrawina } from './hooks/useFirebaseHandrawina';
import { isWebPushClientConfigured, notifyWebPushIncomingCall } from './services/webPushNotifications';
import {
  deleteFirestoreMessageForEveryone,
  editFirestoreTextMessage,
} from './services/handrawinaFirestore';
import {
  endCallRoom,
  requestDirectCallVideoUpgrade,
  respondToDirectCallVideoUpgrade,
} from './services/webrtcSignaling';
import { parseHandrawinaJoinInput } from './utils/barcodeGenerator';
import { DEFAULT_APP_SETTINGS } from './utils/settingsAndDialer';
import { getNavbarThemeConfig } from './utils/navbarTheme';
import { findStatusReplyConversation } from './utils/statusUpdates';

const CallsWorkspace = lazy(() =>
  import('./components/app/CallsWorkspace').then((module) => ({ default: module.CallsWorkspace }))
);
const ChatWorkspace = lazy(() =>
  import('./components/app/ChatWorkspace').then((module) => ({ default: module.ChatWorkspace }))
);
const SecurityDevicesWorkspace = lazy(() =>
  import('./components/app/SecurityDevicesWorkspace').then((module) => ({
    default: module.SecurityDevicesWorkspace,
  }))
);
const JoinBarcodeModal = lazy(() =>
  import('./components/app/JoinBarcodeModal').then((module) => ({ default: module.JoinBarcodeModal }))
);
const OutgoingCallModal = lazy(() =>
  import('./components/app/OutgoingCallModal').then((module) => ({ default: module.OutgoingCallModal }))
);
const StatusUpdatesWorkspace = lazy(() =>
  import('./components/app/StatusUpdatesWorkspace').then((module) => ({ default: module.StatusUpdatesWorkspace }))
);
const SettingsWorkspace = lazy(() =>
  import('./components/app/SettingsWorkspace').then((module) => ({ default: module.SettingsWorkspace }))
);

interface EffectiveAppData {
  account: AccountProfile;
  settings: AppSettings;
  devices: PairedDevice[];
  conversations: Conversation[];
  messages: Record<string, ChatMessage[]>;
  calls: CallRecord[];
  statuses: StatusUpdate[];
  businessProducts: BusinessProduct[];
  iceConfig: {
    stunUrls: string[];
    turnUrl: string;
    relayRegion: string;
  };
}

const DEFAULT_ICE_CONFIG: EffectiveAppData['iceConfig'] = {
  stunUrls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'],
  turnUrl: 'Belum diperiksa; STUN saja',
  relayRegion: 'STUN saja',
};

const WORKSPACE_TABS: {
  id: AppWorkspaceTab;
  label: string;
  mobileLabel: string;
  icon: typeof MessageSquare;
}[] = [
  { id: 'chats', label: 'Obrolan', mobileLabel: 'Obrolan', icon: MessageSquare },
  { id: 'status', label: 'Status', mobileLabel: 'Status', icon: CircleDashed },
  { id: 'calls', label: 'Telepon', mobileLabel: 'Telepon', icon: Phone },
];

const MOBILE_TABS: {
  id: AppWorkspaceTab;
  mobileLabel: string;
  icon: typeof MessageSquare;
}[] = [
  ...WORKSPACE_TABS,
  { id: 'settings', mobileLabel: 'Pengaturan', icon: Settings },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<AppWorkspaceTab>('chats');
  const [activeConvId, setActiveConvId] = useState<string>('');
  const [activeCall, setActiveCall] = useState<ActiveCallSession | null>(null);
  const [groupCallActive, setGroupCallActive] = useState(false);
  const [callOverlayMinimized, setCallOverlayMinimized] = useState(false);
  const [groupCallSetup, setGroupCallSetup] = useState<{
    conversationId: string;
    conversationName: string;
    memberUids: string[];
    mode: 'audio' | 'video';
  } | null>(null);
  useEffect(() => {
    if (activeTab === 'calls') setCallOverlayMinimized(false);
  }, [activeTab]);
  const activeCallRef = useRef(activeCall);
  activeCallRef.current = activeCall;
  const [joinModalOpen, setJoinModalOpen] = useState<boolean>(false);
  const [joinModalMode, setJoinModalMode] = useState<JoinBarcodeMode>('invite');
  const [joinModalCode, setJoinModalCode] = useState<string | undefined>();
  const [outgoingCallModalOpen, setOutgoingCallModalOpen] = useState<boolean>(false);
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategory>('profile');
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);
  const [akuAiOpen, setAkuAiOpen] = useState<boolean>(false);
  const [akuAiInitialPrompt, setAkuAiInitialPrompt] = useState<string | null>(null);
  const [backdropPreview, setBackdropPreview] = useState<{
    backdropPreset: AppSettings['backdropPreset'];
    backdropIntensity: AppSettings['backdropIntensity'];
    backdropMotion: boolean;
    navbarTheme: AppSettings['navbarTheme'];
  } | null>(null);
  const [pendingQrCode, setPendingQrCode] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const rawParam = params.get('call') ?? params.get('join') ?? params.get('pair');
    if (rawParam) {
      const parsed = parseHandrawinaJoinInput(rawParam);
      window.history.replaceState({}, '', window.location.pathname);
      if (parsed.kind !== 'invalid') {
        return parsed.code;
      }
    }
    return null;
  });
  const [cloudBannerNotice, setCloudBannerNotice] = useState<string | null>(null);

  const liveKitDirectRoomRef = useRef<Room | null>(null);
  const directCallRoomUnsubscribeRef = useRef<Unsubscribe | null>(null);
  const directCallRoomCreatedRef = useRef<string | null>(null);
  const directCallRingTimerRef = useRef<number | null>(null);
  const intentionalDirectDisconnectRef = useRef(false);
  const connectedAtRef = useRef<number | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remoteAudioTrack, setRemoteAudioTrack] = useState<RemoteTrack | null>(null);
  const [remoteAudioPlaybackBlocked, setRemoteAudioPlaybackBlocked] = useState(false);
  const [webrtcStatus, setWebrtcStatus] = useState<string | null>(null);
  const [callConnected, setCallConnected] = useState(false);
  const [runtimeIceConfig, setRuntimeIceConfig] = useState(DEFAULT_ICE_CONFIG);

  const cloud = useFirebaseHandrawina(activeConvId);
  const isCloudMultiUser = Boolean(cloud.firebaseUser && cloud.account);
  const failedRoomRef = useRef<string | null>(null);

  useEffect(
    () => () => {
      const room = liveKitDirectRoomRef.current;
      liveKitDirectRoomRef.current = null;
      const roomCode = directCallRoomCreatedRef.current;
      directCallRoomCreatedRef.current = null;
      directCallRoomUnsubscribeRef.current?.();
      directCallRoomUnsubscribeRef.current = null;
      if (room) {
        void room.disconnect().catch((error) => {
          console.error('Failed to close LiveKit call on application exit:', error);
        });
      }
      if (roomCode) {
        void endCallRoom(roomCode).catch((error) => {
          console.error('Failed to end LiveKit call on application exit:', error);
        });
      }
    },
    []
  );

  const handleCallFailure = useCallback((message: string) => {
    const roomCode = activeCallRef.current?.roomCode;
    if (!roomCode || failedRoomRef.current === roomCode) return;
    failedRoomRef.current = roomCode;
    if (directCallRingTimerRef.current !== null) {
      window.clearTimeout(directCallRingTimerRef.current);
      directCallRingTimerRef.current = null;
    }
    activeCallRef.current = null;
    const room = liveKitDirectRoomRef.current;
    liveKitDirectRoomRef.current = null;
    intentionalDirectDisconnectRef.current = true;
    directCallRoomUnsubscribeRef.current?.();
    directCallRoomUnsubscribeRef.current = null;
    if (room) {
      void room.disconnect().catch((error) => {
        console.error('Failed to close LiveKit call after setup failure:', error);
      });
    }
    if (directCallRoomCreatedRef.current === roomCode) {
      directCallRoomCreatedRef.current = null;
      void endCallRoom(roomCode).catch((error) => {
        console.error('Failed to end failed LiveKit call room:', error);
      });
    }
    connectedAtRef.current = null;
    setActiveCall(null);
    setCallConnected(false);
    setRemoteStream(null);
    setRemoteAudioTrack(null);
    setRemoteAudioPlaybackBlocked(false);
    setWebrtcStatus(null);
    setCloudBannerNotice(message);
    window.setTimeout(() => setCloudBannerNotice(null), 8000);
  }, []);

  const handleEnableAudioPlayback = useCallback(async () => {
    const room = liveKitDirectRoomRef.current;
    if (!room) throw new Error('Koneksi audio panggilan belum tersedia.');
    await room.startAudio();
    setRemoteAudioPlaybackBlocked(false);
  }, []);

  // Synchronize activeConvId with real Firestore conversations when logged in
  useEffect(() => {
    if (!isCloudMultiUser) return;
    const notificationUrl = new URL(window.location.href);
    const incomingCallRoom = notificationUrl.searchParams.get('incomingCallRoom');
    if (incomingCallRoom && /^[a-zA-Z0-9_-]{1,128}$/.test(incomingCallRoom)) {
      notificationUrl.searchParams.delete('incomingCallRoom');
      window.history.replaceState(
        window.history.state,
        '',
        `${notificationUrl.pathname}${notificationUrl.search}${notificationUrl.hash}`
      );
      setActiveTab('calls');
    }
    if (cloud.conversations.length === 0) return;
    const notificationConversationId = notificationUrl.searchParams.get('conversationId');
    if (notificationConversationId) {
      const targetConversation = cloud.conversations.find(
        (conversation) => conversation.id === notificationConversationId
      );
      notificationUrl.searchParams.delete('conversationId');
      window.history.replaceState(
        window.history.state,
        '',
        `${notificationUrl.pathname}${notificationUrl.search}${notificationUrl.hash}`
      );
      if (targetConversation) {
        setActiveConvId(targetConversation.id);
        setActiveTab('chats');
        const preference = cloud.conversationPreferences[targetConversation.id];
        if (preference?.markedUnread) {
          void cloud.setConversationPreference(targetConversation.id, {
            ...preference,
            markedUnread: false,
          });
        }
        return;
      }
    }
    if (!cloud.conversations.some((c) => c.id === activeConvId)) {
      setActiveConvId(cloud.conversations[0].id);
    }
  }, [
    isCloudMultiUser,
    cloud.conversations,
    cloud.conversationPreferences,
    cloud.setConversationPreference,
    activeConvId,
  ]);

  // Cloud data is authoritative; features without cloud storage remain empty until implemented.
  const effectiveSnapshot: EffectiveAppData | null = useMemo(() => {
    if (!isCloudMultiUser || !cloud.account) return null;
    return {
      account: cloud.account,
      settings: cloud.settings,
      devices: cloud.devices,
      conversations: cloud.conversations,
      messages: cloud.messagesByConv,
      calls: cloud.calls,
      statuses: cloud.statuses,
      businessProducts: [],
      iceConfig: runtimeIceConfig,
    };
  }, [
    isCloudMultiUser,
    cloud.account,
    cloud.settings,
    cloud.devices,
    cloud.conversations,
    cloud.messagesByConv,
    cloud.calls,
    cloud.statuses,
    runtimeIceConfig,
  ]);

  const effectiveFingerprint = cloud.identityKey?.fingerprintHex ?? '';
  const effectiveTypingByConv = cloud.typingByConv;

  const handleSelectConversation = useCallback(
    (id: string) => {
      setActiveConvId(id);
      const preference = cloud.conversationPreferences[id];
      if (preference?.markedUnread) {
        void cloud.setConversationPreference(id, { ...preference, markedUnread: false });
      }
    },
    [cloud.conversationPreferences, cloud.setConversationPreference]
  );

  const handleSendMessage = useCallback(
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
      product?: ChatMessage['product'];
      replyTo?: NonNullable<ChatMessage['replyTo']>;
    }) => {
      const result = await cloud.sendMessage({
        conversationId: params.conversationId,
        plaintext: params.plaintext,
        clientMessageId: params.clientMessageId,
        retryExistingClientMessage: params.retryExistingClientMessage,
        kind: params.kind,
        voiceDurationSec: params.voiceDurationSec,
        mediaLabel: params.mediaLabel,
        mediaSizeKb: params.mediaSizeKb,
        attachment: params.attachment,
        replyTo: params.replyTo,
        expiresInSec: {
          off: 0,
          '24h': 24 * 60 * 60,
          '7d': 7 * 24 * 60 * 60,
          '90d': 90 * 24 * 60 * 60,
        }[effectiveSnapshot?.settings.disappearingMessages ?? 'off'],
      });
      if (result.notificationError) {
        setCloudBannerNotice(result.notificationError);
        window.setTimeout(() => setCloudBannerNotice(null), 8000);
      }
    },
    [cloud.sendMessage, effectiveSnapshot?.settings.disappearingMessages]
  );

  const handleTypingChange = useCallback(
    (conversationId: string, isTyping: boolean) => {
      cloud.setTyping(conversationId, isTyping);
    },
    [cloud.setTyping]
  );

  const handleCreateConversation = async (params: {
    name: string;
    kind: ConversationKind;
    participantCount?: number;
    memberUids?: string[];
  }) => {
    const createdId = await cloud.createConversation({
      name: params.name,
      kind: params.kind,
      memberUids: params.memberUids,
    });
    if (createdId) {
      setActiveConvId(createdId);
    }
  };

  const handleOpenJoinBarcode = useCallback((mode: JoinBarcodeMode) => {
    setJoinModalMode(mode);
    setJoinModalCode(undefined);
    setJoinModalOpen(true);
    setMobileMenuOpen(false);
  }, []);

  const handleOpenAkuAi = useCallback((initialPrompt?: string) => {
    if (initialPrompt && initialPrompt.trim()) {
      setAkuAiInitialPrompt(initialPrompt.trim());
    }
    setActiveTab('chats');
    setAkuAiOpen(true);
    setMobileMenuOpen(false);
  }, []);

  const handleLaunchOutgoingCall = useCallback(
    (params: OutgoingCallLaunchParams) => {
      if (!cloud.identityKeyLinked) {
        setCloudBannerNotice(
          'Tautkan perangkat ini melalui QR Pairing dari perangkat lama sebelum melakukan panggilan E2EE.'
        );
        setJoinModalMode('pair');
        setJoinModalOpen(true);
        return;
      }
      const roomSuffix = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
        byte.toString(16).padStart(2, '0')
      )
        .join('')
        .toUpperCase();
      const roomCode = `HND-VID-${roomSuffix}`;
      const targetConv = params.conversation;
      if (targetConv.kind !== 'direct') return;
      if (activeCallRef.current || groupCallActive) {
        setCloudBannerNotice('Akhiri panggilan yang sedang berlangsung sebelum memulai panggilan baru.');
        return;
      }
      const peerUid = cloud.getPeerUidForConversation(targetConv.id);
      if (!peerUid) {
        setCloudBannerNotice('Kontak ini belum memiliki akun cloud yang dapat dipanggil.');
        window.setTimeout(() => setCloudBannerNotice(null), 8000);
        return;
      }
      if (cloud.blockedUserIds.includes(peerUid)) {
        setCloudBannerNotice('Buka blokir kontak ini sebelum memulai panggilan.');
        window.setTimeout(() => setCloudBannerNotice(null), 8000);
        return;
      }

      failedRoomRef.current = null;
      connectedAtRef.current = null;
      setCallConnected(false);
      setWebrtcStatus('Meminta izin mikrofon dan kamera...');
      setActiveCall({
        roomCode,
        conversation: targetConv,
        mode: params.mode,
        videoEnabled: params.mode === 'video',
        videoUpgradeStatus: 'none',
        topology: 'SFU-SFrame-E2EE',
        participants: [effectiveSnapshot?.account.displayName ?? 'Anda', targetConv.name],
        peerUid,
        direction: 'outgoing',
      });
      setCallOverlayMinimized(false);
    },
    [
      cloud.getPeerUidForConversation,
      cloud.blockedUserIds,
      cloud.identityKeyLinked,
      effectiveSnapshot?.account.displayName,
      groupCallActive,
    ]
  );

  const handleStartCall = (conversation: Conversation, mode: 'audio' | 'video') => {
    if (conversation.kind === 'group') {
      if (!cloud.identityKeyLinked) {
        setCloudBannerNotice(
          'Tautkan perangkat melalui QR Pairing sebelum memulai panggilan grup E2EE.'
        );
        setJoinModalMode('pair');
        setJoinModalOpen(true);
        return;
      }
      if (activeCallRef.current || groupCallActive) {
        setCloudBannerNotice(
          'Akhiri panggilan yang sedang berlangsung sebelum memulai panggilan grup baru.'
        );
        return;
      }
      const savedContactUids = new Set(cloud.contacts.map((contact) => contact.contactUid));
      setGroupCallSetup({
        conversationId: conversation.id,
        conversationName: conversation.name,
        memberUids: (conversation.participantIds ?? []).filter(
          (uid) => uid !== cloud.firebaseUser?.uid && savedContactUids.has(uid)
        ),
        mode,
      });
      setCallOverlayMinimized(false);
      return;
    }
    handleLaunchOutgoingCall({
      conversation,
      mode,
    });
  };

  const handleJoinCallByCode = useCallback(
    (
      roomCode: string,
      modeOverride: 'audio' | 'video' = 'video',
      hostName = 'Host Handrawina',
      peerUid = ''
    ) => {
      if (!cloud.identityKeyLinked) {
        setCloudBannerNotice(
          'Tautkan perangkat ini melalui QR Pairing dari perangkat lama sebelum bergabung ke panggilan E2EE.'
        );
        setJoinModalMode('pair');
        setJoinModalOpen(true);
        return;
      }
      const normalized = roomCode.trim().toUpperCase();
      if (activeCallRef.current || groupCallActive) {
        setCloudBannerNotice('Akhiri panggilan yang sedang berlangsung sebelum bergabung ke panggilan lain.');
        return;
      }
      failedRoomRef.current = null;
      connectedAtRef.current = null;
      setCallConnected(false);
      setWebrtcStatus('Meminta izin mikrofon dan kamera...');
      setActiveCall((prev) => {
        if (prev && prev.roomCode === normalized) return prev;
        const syntheticRoomConv: Conversation = {
          id: `room-${normalized.toLowerCase()}`,
          name: hostName !== 'Host Handrawina' ? hostName : `Ruang Panggilan · ${normalized}`,
          handle: 'LiveKit E2EE',
          kind: 'direct',
          initials: 'VC',
          unreadCount: 0,
          lastActiveText: 'Panggilan berlangsung',
          online: true,
          participantCount: 2,
          peerPublicKeyFingerprint: '',
          labels: [],
        };
        return {
          roomCode: normalized,
          conversation: syntheticRoomConv,
          mode: modeOverride,
          videoEnabled: modeOverride === 'video',
          videoUpgradeStatus: 'none',
          topology: 'SFU-SFrame-E2EE',
          participants: [effectiveSnapshot?.account.displayName ?? 'Anda', hostName],
          ...(peerUid ? { peerUid } : {}),
          direction: 'incoming',
        };
      });
      setCallOverlayMinimized(false);
    },
    [cloud.identityKeyLinked, effectiveSnapshot?.account.displayName, groupCallActive]
  );

  const handleLocalStreamReady = useCallback(
    async (localStream: MediaStream) => {
      const call = activeCallRef.current;
      if (!isCloudMultiUser || !cloud.firebaseUser || !call) return;
      if (!cloud.identityKeyLinked) {
        handleCallFailure(
          'Perangkat ini belum ditautkan ke identitas E2EE akun. Tautkan lewat QR Pairing sebelum menelepon.'
        );
        return;
      }
      const user = cloud.firebaseUser;
      const myName = cloud.account?.displayName ?? user.displayName ?? 'Pengguna Handrawina';
      const peerUid =
        call.direction === 'incoming'
          ? call.peerUid ?? ''
          : cloud.getPeerUidForConversation(call.conversation.id) ?? '';
      if ((call.direction !== 'incoming' && !peerUid) || peerUid === user.uid) {
        handleCallFailure('Kontak ini tidak memiliki akun cloud valid yang dapat dipanggil.');
        return;
      }

      setWebrtcStatus('Menyiapkan LiveKit E2EE...');
      setRuntimeIceConfig({
        stunUrls: [],
        turnUrl: 'Dikelola LiveKit',
        relayRegion: 'LiveKit SFU',
      });
      setRemoteStream(null);
      setRemoteAudioTrack(null);
      setRemoteAudioPlaybackBlocked(false);
      directCallRoomUnsubscribeRef.current?.();
      directCallRoomUnsubscribeRef.current = null;

      const finishAfterRemoteEnd = (roomCode: string) => {
        if (activeCallRef.current?.roomCode !== roomCode) return;
        const endedCall = activeCallRef.current;
        const connectedAt = connectedAtRef.current;
        const durationSec = connectedAt
          ? Math.max(1, Math.floor((Date.now() - connectedAt) / 1000))
          : 0;
        if (directCallRingTimerRef.current !== null) {
          window.clearTimeout(directCallRingTimerRef.current);
          directCallRingTimerRef.current = null;
        }
        activeCallRef.current = null;
        connectedAtRef.current = null;
        directCallRoomCreatedRef.current = null;
        directCallRoomUnsubscribeRef.current?.();
        directCallRoomUnsubscribeRef.current = null;
        const room = liveKitDirectRoomRef.current;
        liveKitDirectRoomRef.current = null;
        intentionalDirectDisconnectRef.current = true;
        void room?.disconnect().catch((error) => {
          console.error('Failed to close remotely ended LiveKit call:', error);
        });
        setRemoteStream(null);
        setRemoteAudioTrack(null);
        setRemoteAudioPlaybackBlocked(false);
        setWebrtcStatus(null);
        setCallConnected(false);
        setActiveCall(null);
        if (endedCall) {
          void cloud
            .logCall({
              conversationId: endedCall.conversation.id,
              peerName: endedCall.conversation.name,
              mode: endedCall.videoEnabled ? 'video' : endedCall.mode,
              topology: 'SFU-SFrame-E2EE',
              participants: endedCall.participants,
              durationSec,
              direction: endedCall.direction ?? 'outgoing',
              outcome: durationSec > 0 ? 'completed' : 'missed',
            })
            .catch((error) => console.error('Failed to save call history:', error));
        }
      };

      try {
        const previousRoom = liveKitDirectRoomRef.current;
        liveKitDirectRoomRef.current = null;
        if (previousRoom) await previousRoom.disconnect();
        const { connectLiveKitDirectCall } = await import('./services/liveKitDirectCall');
        const connection = await connectLiveKitDirectCall({
          user,
          roomCode: call.roomCode,
          mode: call.mode,
          direction: call.direction ?? 'outgoing',
          conversationId: call.conversation.id,
          peerUid,
          displayName: myName,
          contacts: cloud.contacts,
          identityKey: cloud.identityKey,
          localStream,
          onCallRoomReady: () => {
            directCallRoomCreatedRef.current = call.roomCode;
            if ((call.direction ?? 'outgoing') === 'outgoing' && isWebPushClientConfigured()) {
              void notifyWebPushIncomingCall({
                callRoomCode: call.roomCode,
                callType: 'direct',
              }).catch((error) => {
                console.error('Incoming call push notification failed:', error);
              });
            }
          },
          onRemoteStream: setRemoteStream,
          onRemoteAudioTrack: setRemoteAudioTrack,
          onVideoUpgradeState: (status, requestedByUid) => {
            setActiveCall((previous) =>
              previous?.roomCode === call.roomCode
                ? {
                    ...previous,
                    videoUpgradeStatus: status,
                    videoUpgradeRequestedByUid: requestedByUid,
                    videoEnabled: status === 'accepted' || previous.videoEnabled,
                  }
                : previous
            );
          },
          onAudioPlaybackStatus: (canPlay) =>
            setRemoteAudioPlaybackBlocked(!canPlay),
          onPeerConnected: (peerName, connectedPeerUid) => {
            if (directCallRingTimerRef.current !== null) {
              window.clearTimeout(directCallRingTimerRef.current);
              directCallRingTimerRef.current = null;
            }
            if (connectedAtRef.current === null) connectedAtRef.current = Date.now();
            setCallConnected(true);
            setWebrtcStatus('Tersambung · LiveKit E2EE aktif');
            setActiveCall((previous) =>
              previous
                ? {
                    ...previous,
                    topology: 'SFU-SFrame-E2EE',
                    participants: [previous.participants[0] ?? myName, peerName],
                    peerUid: connectedPeerUid,
                  }
                : previous
            );
          },
          onCallEndedRemotely: () => finishAfterRemoteEnd(call.roomCode),
          onE2eeFailure: handleCallFailure,
        });
        if (activeCallRef.current?.roomCode !== call.roomCode) {
          connection.unsubscribe();
          await connection.room.disconnect();
          return;
        }
        liveKitDirectRoomRef.current = connection.room;
        directCallRoomUnsubscribeRef.current = connection.unsubscribe;
        directCallRoomCreatedRef.current = call.roomCode;
        intentionalDirectDisconnectRef.current = false;
        const { RoomEvent } = await import('livekit-client');
        connection.room.on(RoomEvent.Reconnecting, () => {
          if (activeCallRef.current?.roomCode === call.roomCode) {
            setWebrtcStatus('Jaringan terputus sementara · mencoba menyambung ulang...');
          }
        });
        connection.room.on(RoomEvent.Reconnected, () => {
          if (activeCallRef.current?.roomCode === call.roomCode) {
            setWebrtcStatus('Tersambung kembali · LiveKit E2EE aktif');
          }
        });
        connection.room.on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
          if (
            activeCallRef.current?.roomCode !== call.roomCode ||
            participant.identity !== connection.room.localParticipant.identity
          ) {
            return;
          }
          const qualityLabel: Record<string, string> = {
            excellent: 'Jaringan sangat baik',
            good: 'Jaringan baik',
            poor: 'Jaringan lemah',
            lost: 'Koneksi hilang · mencoba pulih',
          };
          const label = qualityLabel[String(quality)];
          if (label) setWebrtcStatus(`${label} · LiveKit E2EE aktif`);
        });
        connection.room.on(RoomEvent.Disconnected, () => {
          if (!intentionalDirectDisconnectRef.current) {
            handleCallFailure('Koneksi LiveKit terputus. Panggilan dihentikan.');
          }
        });
        setActiveCall((previous) =>
          previous ? { ...previous, topology: 'SFU-SFrame-E2EE' } : previous
        );
        setWebrtcStatus('Menunggu peserta · media E2EE aktif');
        if (call.direction !== 'incoming') {
          directCallRingTimerRef.current = window.setTimeout(
            () => {
              const unansweredCall = activeCallRef.current;
              handleCallFailure('Panggilan tidak dijawab.');
              if (unansweredCall) {
                void cloud.logCall({
                  conversationId: unansweredCall.conversation.id,
                  peerName: unansweredCall.conversation.name,
                  mode: unansweredCall.videoEnabled ? 'video' : unansweredCall.mode,
                  topology: unansweredCall.topology,
                  participants: unansweredCall.participants,
                  durationSec: 0,
                  direction: 'outgoing',
                  outcome: 'missed',
                }).catch((error) => {
                  console.error('Failed to save unanswered outgoing call:', error);
                });
              }
            },
            45_000
          );
        }
      } catch (error) {
        handleCallFailure(
          error instanceof Error ? error.message : 'Gagal memulai panggilan LiveKit E2EE.'
        );
      }
    },
    [
      isCloudMultiUser,
      cloud.firebaseUser,
      cloud.account?.displayName,
      cloud.logCall,
      cloud.getPeerUidForConversation,
      cloud.contacts,
      cloud.identityKey,
      cloud.identityKeyLinked,
      handleCallFailure,
    ]
  );

  // Redeem a QR deep link after the cloud account has finished bootstrapping.
  useEffect(() => {
    if (!pendingQrCode || !isCloudMultiUser || cloud.cloudBootstrapping) return;
    const codeToRedeem = pendingQrCode;
    setPendingQrCode(null);
    if (codeToRedeem.startsWith('HND-PAIR-')) {
      setJoinModalMode('pair');
      setJoinModalCode(codeToRedeem);
      setJoinModalOpen(true);
      return;
    }
    void cloud.redeemQrCode({ code: codeToRedeem }).then((res) => {
      setCloudBannerNotice(res.message);
      window.setTimeout(() => setCloudBannerNotice(null), 6500);
      if (!res.ok) return;
      if (res.mode === 'call' && res.callRoomCode) {
        handleJoinCallByCode(res.callRoomCode);
      } else if (res.mode === 'invite' && res.conversationId) {
        setActiveConvId(res.conversationId);
        setActiveTab('chats');
      } else if (res.mode === 'pair') {
        setActiveTab('security');
      }
    });
  }, [
    pendingQrCode,
    isCloudMultiUser,
    cloud.cloudBootstrapping,
    cloud.redeemQrCode,
    handleJoinCallByCode,
  ]);

  const handleEndCall = useCallback(
    async (durationSec: number, updateRoomStatus = true) => {
      const endedCall = activeCallRef.current;
      if (!endedCall) return;
      const shouldLogCall = connectedAtRef.current !== null;
      const outcome = shouldLogCall
        ? 'completed'
        : endedCall.direction === 'outgoing'
          ? 'cancelled'
          : 'failed';
      activeCallRef.current = null;
      setActiveCall(null);
      setRemoteStream(null);
      setRemoteAudioTrack(null);
      setRemoteAudioPlaybackBlocked(false);
      setWebrtcStatus(null);
      setCallConnected(false);
      connectedAtRef.current = null;
      if (directCallRingTimerRef.current !== null) {
        window.clearTimeout(directCallRingTimerRef.current);
        directCallRingTimerRef.current = null;
      }
      directCallRoomUnsubscribeRef.current?.();
      directCallRoomUnsubscribeRef.current = null;
      const room = liveKitDirectRoomRef.current;
      liveKitDirectRoomRef.current = null;
      intentionalDirectDisconnectRef.current = true;
      if (room) {
        try {
          await room.disconnect();
        } catch (error) {
          setCloudBannerNotice(
            error instanceof Error
              ? `Panggilan berakhir, tetapi koneksi LiveKit gagal ditutup: ${error.message}`
              : 'Panggilan berakhir, tetapi koneksi LiveKit gagal ditutup.'
          );
        }
      }
      const roomCode = directCallRoomCreatedRef.current;
      directCallRoomCreatedRef.current = null;
      if (updateRoomStatus && roomCode === endedCall.roomCode) {
        try {
          await endCallRoom(roomCode);
        } catch (error) {
          setCloudBannerNotice(
            error instanceof Error
              ? `Panggilan berakhir, tetapi status cloud gagal diperbarui: ${error.message}`
              : 'Panggilan berakhir, tetapi status cloud gagal diperbarui.'
          );
        }
      }

      try {
        await cloud.logCall({
          conversationId: endedCall.conversation.id,
          peerName: endedCall.conversation.name,
          mode: endedCall.videoEnabled ? 'video' : endedCall.mode,
          topology: endedCall.topology,
          participants: endedCall.participants,
          durationSec: shouldLogCall ? Math.max(1, durationSec) : 0,
          direction: endedCall.direction ?? 'outgoing',
          outcome,
        });
      } catch (error) {
        setCloudBannerNotice(
          error instanceof Error ? `Riwayat panggilan gagal disimpan: ${error.message}` : 'Riwayat panggilan gagal disimpan.'
        );
      }
    },
    [cloud.logCall]
  );

  const handleOneToOneUpgradeCompleted = useCallback(async () => {
    const active = activeCallRef.current;
    if (!active) return;
    const connectedAt = connectedAtRef.current;
    const durationSec = connectedAt
      ? Math.max(1, Math.floor((Date.now() - connectedAt) / 1000))
      : 0;
    await handleEndCall(durationSec, true);
  }, [handleEndCall]);

  const handleGroupCallEnded = useCallback(
    async (call: Omit<CallRecord, 'id' | 'startedAt'>) => {
      try {
        await cloud.logCall(call);
      } catch (error) {
        setCloudBannerNotice(
          error instanceof Error
            ? `Riwayat panggilan grup gagal disimpan: ${error.message}`
            : 'Riwayat panggilan grup gagal disimpan.'
        );
      }
    },
    [cloud.logCall]
  );

  const handleReplyToStatus = useCallback(
    async (params: { status: StatusUpdate; replyText: string }) => {
      const currentUid = cloud.firebaseUser?.uid;
      if (!currentUid || !cloud.identityKey) {
        throw new Error('Sesi akun atau kunci E2EE belum siap. Balasan tidak terkirim.');
      }
      const targetConversation =
        (params.status.conversationId
          ? cloud.rawConversations.find(
              (conversation) =>
                conversation.id === params.status.conversationId &&
                conversation.kind === 'direct' &&
                conversation.participantIds.includes(currentUid) &&
                conversation.participantIds.includes(params.status.authorId)
            )
          : undefined) ??
        findStatusReplyConversation(
          cloud.rawConversations,
          currentUid,
          params.status.authorId
        );
      if (!targetConversation) {
        throw new Error('Obrolan langsung dengan pemilik status tidak ditemukan. Pesan tidak terkirim.');
      }
      await handleSendMessage({
        conversationId: targetConversation.id,
        plaintext: `[Balasan Status "${params.status.text.slice(0, 48)}${
          params.status.text.length > 48 ? '...' : ''
        }"] ${params.replyText}`,
        kind: 'text',
      });
    },
    [cloud.firebaseUser, cloud.identityKey, cloud.rawConversations, handleSendMessage]
  );

  const handleMarkStatusViewed = useCallback(
    async (statusId: string) => {
      await cloud.markStatusViewed(statusId);
    },
    [cloud.markStatusViewed]
  );

  const totalUnreadChats = useMemo(
    () => (effectiveSnapshot ? getTotalUnreadCount(effectiveSnapshot.conversations) : 0),
    [effectiveSnapshot]
  );

  const hasUnviewedStatuses = useMemo(
    () =>
      (effectiveSnapshot?.statuses ?? []).some(
        (s) =>
          s.authorId !== 'self' &&
          s.authorId !== effectiveSnapshot?.account.accountId &&
          !s.viewedByMe
      ),
    [effectiveSnapshot?.statuses, effectiveSnapshot?.account.accountId]
  );

  const effectiveBackdrop = backdropPreview ?? {
    backdropPreset: effectiveSnapshot?.settings.backdropPreset ?? DEFAULT_APP_SETTINGS.backdropPreset,
    backdropIntensity:
      effectiveSnapshot?.settings.backdropIntensity ?? DEFAULT_APP_SETTINGS.backdropIntensity,
    backdropMotion: effectiveSnapshot?.settings.backdropMotion ?? DEFAULT_APP_SETTINGS.backdropMotion,
    navbarTheme: effectiveSnapshot?.settings.navbarTheme ?? DEFAULT_APP_SETTINGS.navbarTheme,
  };

  const navTheme = getNavbarThemeConfig(effectiveBackdrop.navbarTheme);

  // Wait for Firebase auth and the authenticated cloud profile before rendering workspaces.
  if (!cloud.authReady || (cloud.firebaseUser && cloud.cloudBootstrapping)) {
    return (
      <div className="min-h-screen relative flex items-center justify-center p-6 text-stone-100">
        <CinematicBackdrop
          presetId={effectiveBackdrop.backdropPreset}
          intensity={effectiveBackdrop.backdropIntensity}
          motionEnabled={effectiveBackdrop.backdropMotion}
        />
        <div className="relative z-10 px-5 py-3 bg-stone-950/75 backdrop-blur-xl border border-amber-200/20 rounded-lg text-sm font-medium text-stone-200">
          Menyiapkan autentikasi &amp; kunci E2EE Handrawina...
        </div>
      </div>
    );
  }

  if (!cloud.firebaseUser) {
    return (
      <AuthGateScreen
        pendingQrCode={pendingQrCode}
        authLoading={cloud.cloudBootstrapping}
        authError={cloud.authError}
        onClearAuthError={cloud.clearAuthError}
        backdropSettings={effectiveBackdrop}
        onPhoneSignIn={cloud.signInPhone}
        onPhoneRegister={cloud.registerPhone}
      />
    );
  }

  if (cloud.authError && !effectiveSnapshot) {
    return (
      <div className="min-h-screen relative flex items-center justify-center p-6 text-stone-100">
        <CinematicBackdrop
          presetId={effectiveBackdrop.backdropPreset}
          intensity={effectiveBackdrop.backdropIntensity}
          motionEnabled={effectiveBackdrop.backdropMotion}
        />
        <div className="relative z-10 max-w-md w-full bg-stone-950/80 backdrop-blur-xl border border-amber-200/20 rounded-xl p-6 text-center space-y-3 shadow-2xl">
          <h1 className="text-lg font-display font-bold text-stone-50">
            Gagal Menyiapkan Akun Cloud
          </h1>
          <p className="text-sm text-stone-300">{cloud.authError}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => void cloud.signOutUser()}
              className="px-4 py-2 text-xs font-semibold text-[#071329] bg-gradient-to-r from-[#FFEDD5] via-[#FDBA74] to-[#FB923C] hover:brightness-105 rounded-md cursor-pointer transition-all"
            >
              Kembali ke Login
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 text-xs font-medium text-stone-200 bg-stone-800 hover:bg-stone-700 rounded-md cursor-pointer transition-colors"
            >
              Muat Ulang
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!effectiveSnapshot) {
    return (
      <div className="min-h-screen relative flex items-center justify-center p-6 text-stone-100">
        <CinematicBackdrop
          presetId={effectiveBackdrop.backdropPreset}
          intensity={effectiveBackdrop.backdropIntensity}
          motionEnabled={effectiveBackdrop.backdropMotion}
        />
        <div className="relative z-10 px-5 py-3 bg-stone-950/75 backdrop-blur-xl border border-amber-200/20 rounded-lg text-sm font-medium text-stone-200">
          Menyiapkan sesi cloud Handrawina...
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen flex flex-col bg-transparent text-stone-100 overflow-hidden relative">
      {/* Full-Bleed Cinematic & Luxury Architectural Background */}
      <CinematicBackdrop
        presetId={effectiveBackdrop.backdropPreset}
        intensity={effectiveBackdrop.backdropIntensity}
        motionEnabled={effectiveBackdrop.backdropMotion}
      />

      {/* Top Bar: 4-Color Luxury Theme (Biru Dongker / Emas Sampanye / Orange Light / Perunggu Senja) */}
      <header
        data-testid="app-top-navbar"
        data-navbar-theme={navTheme.id}
        className={`relative z-30 h-14 sm:h-16 backdrop-blur-md shrink-0 transition-colors ${navTheme.headerClass}`}
      >
        <div className="max-w-[1440px] mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-4 md:gap-8">
          {/* Zone 1: Brand Wordmark */}
          <button
            type="button"
            onClick={() => setActiveTab('chats')}
            className={`text-[21px] sm:text-xl font-display font-bold tracking-tight transition-colors whitespace-nowrap shrink-0 cursor-pointer ${navTheme.brandClass}`}
          >
            Handrawina
          </button>

          {/* Zone 2: Primary navigation links */}
          <nav
            aria-label="Navigasi aplikasi Handrawina"
            className="hidden md:flex items-center gap-6 text-sm font-medium"
          >
            {WORKSPACE_TABS.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative py-1 border-b-2 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive ? navTheme.navActiveClass : navTheme.navInactiveClass
                  }`}
                >
                  <span>{tab.label}</span>
                  {tab.id === 'chats' && totalUnreadChats > 0 && (
                    <span
                      className={`min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold inline-flex items-center justify-center tabular-nums ${navTheme.unreadBadgeClass}`}
                    >
                      {totalUnreadChats}
                    </span>
                  )}
                  {tab.id === 'status' && hasUnviewedStatuses && (
                    <span
                      className={`w-2 h-2 rounded-full ${navTheme.statusDotClass}`}
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3 (Desktop): Aku AI + Camera/QR + Settings + Primary Outgoing Call */}
          <div className="hidden md:flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleOpenAkuAi()}
              aria-label="Buka asisten Aku AI"
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-full border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                akuAiOpen && activeTab === 'chats'
                  ? navTheme.akuAiActiveClass
                  : navTheme.akuAiIdleClass
              }`}
            >
              <AkuAiEmblem size="xs" />
              <span>Aku AI</span>
            </button>

            <button
              type="button"
              onClick={() => handleOpenJoinBarcode('invite')}
              aria-label="Kamera dan Barcode Gabung Handrawina"
              className={`p-2 rounded-full transition-colors cursor-pointer ${navTheme.iconBtnClass}`}
            >
              <Camera className="w-4 h-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              aria-label="Pengaturan Handrawina"
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'settings' || activeTab === 'security'
                  ? navTheme.settingsActiveClass
                  : navTheme.settingsIdleClass
              }`}
            >
              <Settings className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Pengaturan</span>
            </button>

            {activeCall ? (
              <button
                type="button"
                onClick={() => setCallOverlayMinimized(false)}
                className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-full whitespace-nowrap shrink-0 cursor-pointer transition-all ${navTheme.primaryCtaClass}`}
              >
                <PhoneOutgoing className="w-3.5 h-3.5" aria-hidden="true" />
                Kembali ke Panggilan
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setOutgoingCallModalOpen(true)}
                className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-full whitespace-nowrap shrink-0 cursor-pointer transition-all ${navTheme.primaryCtaClass}`}
              >
                <PhoneOutgoing className="w-3.5 h-3.5" aria-hidden="true" />
                Panggilan Keluar
              </button>
            )}
          </div>

          {/* Zone 3 (Mobile): Camera + 3-Dot Overflow Menu */}
          <div className="flex md:hidden items-center gap-1 shrink-0 relative">
            <button
              type="button"
              onClick={() => handleOpenJoinBarcode('invite')}
              aria-label="Kamera dan pindai QR Handrawina"
              className={`p-2.5 rounded-full min-h-[42px] min-w-[42px] flex items-center justify-center cursor-pointer transition-colors ${navTheme.mobileHeaderBtnClass}`}
            >
              <Camera className="w-5 h-5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-label="Menu lainnya"
              aria-expanded={mobileMenuOpen}
              className={`p-2.5 rounded-full min-h-[42px] min-w-[42px] flex items-center justify-center cursor-pointer transition-colors ${navTheme.mobileHeaderBtnClass}`}
            >
              <MoreVertical className="w-5 h-5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Overflow Menu (rendered outside header backdrop-blur so full-screen backdrop works cleanly) */}
      {mobileMenuOpen && (
        <div className="md:hidden">
          <div
            className="fixed inset-0 z-40"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <div
            role="menu"
            className={`fixed right-4 top-14 z-50 w-52 py-1.5 rounded-2xl border shadow-[0_16px_44px_rgba(0,0,0,0.65)] text-sm ${navTheme.overflowMenuClass}`}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => handleOpenAkuAi()}
              className={`w-full px-4 py-2.5 text-left flex items-center gap-2.5 cursor-pointer ${navTheme.overflowMenuItemHoverClass}`}
            >
              <AkuAiEmblem size="xs" />
              <span className="font-medium text-amber-200">Tanya Aku AI</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                setOutgoingCallModalOpen(true);
              }}
              className={`w-full px-4 py-2.5 text-left flex items-center gap-2.5 cursor-pointer ${navTheme.overflowMenuItemHoverClass}`}
            >
              <PhoneOutgoing className={`w-4 h-4 shrink-0 ${navTheme.overflowCallIconClass}`} />
              <span>Panggilan Keluar</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => handleOpenJoinBarcode('invite')}
              className={`w-full px-4 py-2.5 text-left flex items-center gap-2.5 cursor-pointer ${navTheme.overflowMenuItemHoverClass}`}
            >
              <QrCode className="w-4 h-4 text-amber-200/80 shrink-0" />
              <span>Barcode & QR Gabung</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                setSettingsCategory('appearance');
                setActiveTab('settings');
              }}
              className={`w-full px-4 py-2.5 text-left flex items-center gap-2.5 cursor-pointer ${navTheme.overflowMenuItemHoverClass}`}
            >
              <ImageIcon className="w-4 h-4 text-amber-300 shrink-0" />
              <span>Tampilan & Navbar</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                setActiveTab('settings');
              }}
              className={`w-full px-4 py-2.5 text-left flex items-center gap-2.5 cursor-pointer ${navTheme.overflowMenuItemHoverClass}`}
            >
              <Settings className="w-4 h-4 text-slate-300 shrink-0" />
              <span>Pengaturan</span>
            </button>
          </div>
        </div>
      )}

      {/* Live Incoming WebRTC Call Banner (Multi-User Cloud) */}
      {isCloudMultiUser && cloud.incomingCall && !activeCall && !groupCallActive && (
        <div
          role="alert"
          data-testid="incoming-call-banner"
          className="relative z-30 bg-[#3A2B14]/95 border-b border-[#FDBA74]/45 px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 shadow-xl"
        >
          <div className="flex items-center gap-2.5 text-xs sm:text-sm text-amber-50">
            <PhoneIncoming className="w-4 h-4 text-[#FDBA74] animate-pulse shrink-0" aria-hidden="true" />
            <span>
              <strong>{cloud.incomingCall.hostName}</strong> memanggil Anda (
              {cloud.incomingCall.mode === 'video' ? 'Video Call WebRTC' : 'Panggilan Suara'}) ·{' '}
              <span className="font-mono text-[#FDBA74]">{cloud.incomingCall.roomCode}</span>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                const incoming = cloud.incomingCall;
                if (!incoming) return;
                cloud.dismissIncomingCall();
                handleJoinCallByCode(
                  incoming.roomCode,
                  incoming.mode,
                  incoming.hostName,
                  incoming.hostUid
                );
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-stone-950 bg-[#FDBA74] hover:bg-amber-300 rounded-full cursor-pointer transition-colors"
            >
              <Phone className="w-3.5 h-3.5" aria-hidden="true" />
              Terima
            </button>
            <button
              type="button"
              onClick={() => {
                void cloud.rejectIncomingCall().then((result) => {
                  if (!result.ok && result.error) {
                    setCloudBannerNotice(result.error);
                  }
                });
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-200 bg-red-950/75 hover:bg-red-900/80 border border-red-400/35 rounded-full cursor-pointer transition-colors"
            >
              <PhoneOff className="w-3.5 h-3.5" aria-hidden="true" />
              Tolak
            </button>
          </div>
        </div>
      )}

      {/* QR Pairing Feedback Toast Banner */}
      {cloudBannerNotice && (
        <div
          role="status"
          className="relative z-30 bg-[#0A1833]/95 border-b border-[#FDBA74]/35 px-4 sm:px-6 py-2 text-xs text-amber-100 flex items-center justify-between gap-3"
        >
          <span>{cloudBannerNotice}</span>
          <button
            type="button"
            onClick={() => setCloudBannerNotice(null)}
            className="text-amber-300 hover:underline cursor-pointer"
          >
            Tutup
          </button>
        </div>
      )}
      {cloud.firebaseUser && !cloud.identityKeyLinked && (
        <div
          role="alert"
          className="relative z-30 bg-amber-950/95 border-b border-amber-300/35 px-4 sm:px-6 py-2 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-3"
        >
          <span>
            Kunci E2EE perangkat ini berbeda dari identitas akun. Tautkan dari perangkat lama
            sebelum memakai panggilan terenkripsi.
          </span>
          <button
            type="button"
            onClick={() => handleOpenJoinBarcode('pair')}
            className="font-semibold text-amber-200 hover:text-white underline cursor-pointer whitespace-nowrap"
          >
            Buka QR Pairing
          </button>
        </div>
      )}

      {/* Main Workspace Area: Architectural Glass Shell Framed Over Cinematic Backdrop */}
      <main className="relative z-10 flex-1 min-h-0 flex flex-col max-w-[1440px] w-full mx-auto overflow-hidden pb-16 md:pb-4 md:px-5 md:pt-4">
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden md:rounded-2xl md:border md:border-white/12 md:shadow-[0_24px_80px_rgba(0,0,0,0.68)]">
        {activeTab === 'chats' && (
          <Suspense fallback={<div className="flex-1" role="status">Memuat obrolanâ€¦</div>}>
          <ChatWorkspace
            account={effectiveSnapshot.account}
            localFingerprint={effectiveFingerprint}
            conversations={effectiveSnapshot.conversations}
            messagesByConv={effectiveSnapshot.messages}
            activeConvId={activeConvId}
            onSelectConversation={handleSelectConversation}
            onMarkConversationRead={cloud.markConversationRead}
            onSendMessage={handleSendMessage}
            onDownloadAttachment={cloud.downloadAttachment}
            onDownloadAttachmentToSink={cloud.downloadAttachmentToSink}
            onDeleteMessageForEveryone={
              cloud.firebaseUser
                ? (message) =>
                    deleteFirestoreMessageForEveryone({
                      uid: cloud.firebaseUser!.uid,
                      conversationId: message.conversationId,
                      messageId: message.id,
                    })
                : undefined
            }
            onEditMessage={
              cloud.firebaseUser && cloud.identityKey
                ? (message, plaintext) => {
                    const conversation = cloud.rawConversations.find(
                      (item) => item.id === message.conversationId
                    );
                    if (!conversation) {
                      return Promise.reject(new Error('Obrolan tidak tersedia untuk mengedit pesan.'));
                    }
                    return editFirestoreTextMessage({
                      uid: cloud.firebaseUser!.uid,
                      conversation,
                      identityKey: cloud.identityKey!,
                      message,
                      plaintext,
                    });
                  }
                : undefined
            }
            onCreateConversation={handleCreateConversation}
            onManageGroupMember={cloud.manageGroupMember}
            onUpdateGroupName={cloud.updateGroupName}
            onSetGroupAdmin={cloud.setGroupAdmin}
            onTransferGroupOwnership={cloud.transferGroupOwnership}
            onTypingChange={handleTypingChange}
            typingByConv={effectiveTypingByConv}
            mutedConversationIds={cloud.mutedConversationIds}
            onSetConversationMuted={cloud.setConversationMuted}
            conversationPreferences={cloud.conversationPreferences}
            conversationPreferencesLoaded={cloud.conversationPreferencesLoaded}
            onLoadMessagesForSearch={cloud.loadMessagesForSearch}
            hasMoreMessages={cloud.messageHistoryByConv[activeConvId]?.hasMore ?? false}
            loadingOlderMessages={cloud.messageHistoryByConv[activeConvId]?.loading ?? false}
            onLoadOlderMessages={cloud.loadOlderMessages}
            onSetConversationPreference={cloud.setConversationPreference}
            onSetConversationPinnedMessages={cloud.setConversationPinnedMessages}
            onStartCall={handleStartCall}
            onOpenJoinBarcode={handleOpenJoinBarcode}
            onOpenBackdropSettings={() => {
              setSettingsCategory('appearance');
              setActiveTab('settings');
            }}
            businessProducts={effectiveSnapshot.businessProducts}
            autoDownloadMedia={effectiveSnapshot.settings.autoDownloadMedia}
            contacts={cloud.contacts}
            blockedUserIds={cloud.blockedUserIds}
            onSetUserBlocked={cloud.setUserBlocked}
            directoryVisible={cloud.directoryVisible}
            onSearchUserDirectory={cloud.searchUserDirectory}
            onAddDirectoryContact={cloud.addDirectoryContact}
            onSetDirectoryVisibility={cloud.setDirectoryVisibility}
            unsavedPeer={cloud.unsavedPeerByConv[activeConvId] ?? null}
            onLookupPhone={cloud.lookupPhone}
            onSaveContactAndChat={cloud.saveContactAndChat}
            onOpenChatWithContact={cloud.openChatWithSavedContact}
            onSaveUnsavedPeer={(conversationId, contactName) =>
              cloud.saveUnsavedPeerFromConv({ conversationId, contactName })
            }
            onDeleteContact={cloud.deleteContact}
            onGetContactKeyFingerprint={cloud.getContactKeyFingerprint}
            onRefreshContactKey={cloud.refreshContactKey}
            akuAiOpen={akuAiOpen}
            akuAiInitialPrompt={akuAiInitialPrompt}
            onOpenAkuAi={handleOpenAkuAi}
            onCloseAkuAi={() => setAkuAiOpen(false)}
            onConsumeAkuAiPrompt={() => setAkuAiInitialPrompt(null)}
          />
          </Suspense>
        )}

        {(activeTab === 'calls' || activeCall || groupCallActive || groupCallSetup) && (
        <Suspense fallback={<div className="flex-1" role="status">Memuat panggilan…</div>}>
        <div
          className={
            activeTab === 'calls'
              ? 'flex-1 min-h-0 flex flex-col'
              : (activeCall || groupCallActive || groupCallSetup) && !callOverlayMinimized
                ? 'fixed inset-x-2 top-14 bottom-20 md:inset-x-8 md:top-20 md:bottom-8 z-40 flex flex-col min-h-0 rounded-2xl border border-amber-300/30 shadow-2xl'
                : 'hidden'
          }
        >
          <CallsWorkspace
            callRecords={effectiveSnapshot.calls}
            activeCall={activeCall}
            callConnected={callConnected}
            groupCallActive={groupCallActive}
            remoteStream={remoteStream}
            remoteAudioTrack={remoteAudioTrack}
            audioPlaybackBlocked={remoteAudioPlaybackBlocked}
            webrtcStatus={webrtcStatus}
            identityKeyLinked={cloud.identityKeyLinked}
            onLocalStreamReady={handleLocalStreamReady}
            onCallSetupError={handleCallFailure}
            onEnableAudioPlayback={handleEnableAudioPlayback}
            onRequestVideoUpgrade={async (roomCode) => {
              const requesterUid = cloud.firebaseUser?.uid;
              if (!requesterUid) throw new Error('Masuk akun untuk meminta panggilan video.');
              await requestDirectCallVideoUpgrade(roomCode, requesterUid);
            }}
            onRespondToVideoUpgrade={async (roomCode, accepted) => {
              await respondToDirectCallVideoUpgrade(roomCode, accepted);
            }}
            onReplaceVideoTrack={async (track) => {
              const { Track } = await import('livekit-client');
              const room = liveKitDirectRoomRef.current;
              if (!room || !track) {
                throw new Error('Koneksi panggilan video belum siap mengganti sumber kamera.');
              }
              const publication = room.localParticipant.getTrackPublication(Track.Source.Camera);
              if (publication?.track) {
                await publication.track.replaceTrack(track);
              } else {
                await room.localParticipant.publishTrack(track, { source: Track.Source.Camera });
              }
            }}
            onEndCall={handleEndCall}
            onCallAgain={(record) => {
              const conversation = cloud.conversations.find(
                (item) => item.id === record.conversationId
              );
              if (!conversation) {
                setCloudBannerNotice('Obrolan asal panggilan ini sudah tidak tersedia.');
                window.setTimeout(() => setCloudBannerNotice(null), 8000);
                return;
              }
              handleStartCall(conversation, record.mode);
            }}
            onDeleteCall={cloud.deleteCallLog}
            onClearCallHistory={cloud.clearCallHistory}
            onOneToOneCallUpgradeComplete={handleOneToOneUpgradeCompleted}
            onGroupCallEnded={handleGroupCallEnded}
            contacts={cloud.contacts}
            firebaseUser={cloud.firebaseUser}
            displayName={effectiveSnapshot.account.displayName}
            defaultVideoQuality={effectiveSnapshot.settings.defaultVideoQuality}
            lowDataCalls={effectiveSnapshot.settings.lowDataCalls}
            onGroupCallActiveChange={setGroupCallActive}
            callOverlay={activeTab !== 'calls'}
            onMinimizeCall={() => {
              if (!activeCall && !groupCallActive) {
                setGroupCallSetup(null);
              } else {
                setCallOverlayMinimized(true);
              }
            }}
            groupCallSetup={groupCallSetup}
            onGroupCallSetupStarted={() => setGroupCallSetup(null)}
          />
        </div>
        </Suspense>
        )}

        {(activeCall || groupCallActive || groupCallSetup) && activeTab !== 'calls' && callOverlayMinimized && (
          <aside
            aria-label="Panggilan aktif"
            className="fixed z-40 bottom-[5.25rem] md:bottom-6 right-3 md:right-6 max-w-[calc(100vw-1.5rem)] rounded-xl border border-amber-300/35 bg-stone-950/95 p-3 shadow-2xl backdrop-blur-xl"
          >
            <div className="flex items-center gap-3">
              <span className="relative flex h-2.5 w-2.5 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-60" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-green-400" />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-amber-50">
                  {activeCall && !callConnected ? 'Menghubungkan panggilan' : 'Panggilan aktif'}
                </p>
                <p className="max-w-44 truncate text-[11px] text-stone-300">
                  {activeCall
                    ? `${activeCall.conversation.name} · ${activeCall.mode === 'video' ? 'Video' : 'Suara'}`
                    : 'Panggilan grup'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCallOverlayMinimized(false)}
                className="shrink-0 rounded-lg bg-amber-400 px-3 py-2 text-xs font-semibold text-stone-950 hover:bg-amber-300"
              >
                Buka
              </button>
            </div>
          </aside>
        )}

        {activeTab === 'security' && (
          <Suspense fallback={<div className="flex-1" role="status">Memuat keamananâ€¦</div>}>
          <SecurityDevicesWorkspace
            devices={effectiveSnapshot.devices}
            onOpenJoinBarcode={handleOpenJoinBarcode}
            onCreateIdentityBackup={cloud.createIdentityBackup}
            onRestoreIdentityBackup={cloud.restoreIdentityBackup}
            onPairDevice={async (name, platform) => {
              const token = await cloud.mintQrToken('pair');
              const result = await cloud.redeemQrCode({
                code: token.code,
                memberName: `${name} (${platform})`,
              });
              if (!result.ok) throw new Error(result.message);
            }}
            onRevokeDevice={cloud.revokeDevice}
          />
          </Suspense>
        )}

        {activeTab === 'status' && (
          <Suspense fallback={<div className="flex-1" role="status">Memuat status…</div>}>
          <StatusUpdatesWorkspace
            account={effectiveSnapshot.account}
            statuses={effectiveSnapshot.statuses ?? []}
            onCreateStatus={cloud.createStatus}
            onMarkViewed={handleMarkStatusViewed}
            onDeleteStatus={cloud.deleteStatus}
            onReplyToStatus={handleReplyToStatus}
            onOpenChat={(conversationId) => {
              handleSelectConversation(conversationId);
              setActiveTab('chats');
            }}
          />
          </Suspense>
        )}

        {activeTab === 'settings' && (
          <Suspense fallback={<div className="flex-1" role="status">Memuat pengaturan…</div>}>
          <SettingsWorkspace
            account={effectiveSnapshot.account}
            settings={effectiveSnapshot.settings}
            activeCategory={settingsCategory}
            onCategoryChange={setSettingsCategory}
            onPreviewBackdrop={setBackdropPreview}
            onOpenSecurityTab={() => setActiveTab('security')}
            onSignOut={cloud.signOutUser}
            webPushEnabled={cloud.webPushEnabled}
            webPushPermission={cloud.webPushPermission}
            webPushError={cloud.webPushError}
            blockedUsers={cloud.blockedUserIds.map((uid) => {
              const savedContact = cloud.contacts.find((contact) => contact.contactUid === uid);
              return {
                uid,
                name: savedContact?.contactName || savedContact?.profileName || `Pengguna ${uid.slice(0, 8)}`,
              };
            })}
            onUnblockUser={(uid) => cloud.setUserBlocked(uid, false)}
            onEnableWebPush={cloud.enableWebPush}
            onDisableWebPush={cloud.disableWebPush}
            onSaveSettings={async (params) => {
              const result = await cloud.saveSettings(params);
              setBackdropPreview(null);
              return result;
            }}
            onResetSettings={async () => {
              await cloud.resetSettings();
              setBackdropPreview(null);
            }}
          />
          </Suspense>
        )}
        </div>
      </main>

      {/* Mobile Touch-First Bottom Navigation Bar */}
      <nav
        aria-label="Navigasi bawah seluler Handrawina"
        className={`md:hidden fixed bottom-0 inset-x-0 z-30 h-16 backdrop-blur-md grid grid-cols-4 px-1 transition-colors ${navTheme.bottomNavClass}`}
      >
        {MOBILE_TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive =
            activeTab === tab.id || (tab.id === 'settings' && activeTab === 'security');
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className="flex flex-col items-center justify-center gap-1 min-h-[48px] transition-colors cursor-pointer"
            >
              <span
                className={`relative inline-flex items-center justify-center px-3.5 py-1 rounded-full transition-colors ${
                  isActive
                    ? navTheme.mobileActiveCapsuleClass
                    : navTheme.mobileInactiveIconClass
                }`}
              >
                <Icon className="w-[18px] h-[18px]" aria-hidden="true" />
                {tab.id === 'chats' && totalUnreadChats > 0 && (
                  <span
                    className={`absolute -top-1 right-0.5 min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold flex items-center justify-center tabular-nums ${navTheme.unreadBadgeClass}`}
                  >
                    {totalUnreadChats}
                  </span>
                )}
                {tab.id === 'status' && hasUnviewedStatuses && (
                  <span
                    className={`absolute -top-0.5 right-1.5 w-2.5 h-2.5 rounded-full border-2 ${navTheme.statusDotClass} ${navTheme.mobileDotBorderClass}`}
                    aria-hidden="true"
                  />
                )}
                {tab.id === 'calls' && (activeCall || groupCallActive) && (
                  <span
                    className={`absolute -top-0.5 right-1.5 w-2.5 h-2.5 rounded-full border-2 ${navTheme.statusDotClass} ${navTheme.mobileDotBorderClass}`}
                    aria-hidden="true"
                  />
                )}
              </span>
              <span
                className={`text-[11px] leading-none truncate max-w-full px-0.5 ${
                  isActive ? navTheme.mobileActiveLabelClass : navTheme.mobileInactiveLabelClass
                }`}
              >
                {tab.mobileLabel}
              </span>
            </button>
          );
        })}
      </nav>

      {/* Outgoing Call Contact Picker Modal */}
      {outgoingCallModalOpen && (
        <Suspense fallback={null}>
          <OutgoingCallModal
            open
            conversations={effectiveSnapshot.conversations}
            onClose={() => setOutgoingCallModalOpen(false)}
            onLaunchOutgoingCall={handleLaunchOutgoingCall}
          />
        </Suspense>
      )}

      {/* Barcode & QR Code Join / Pairing / Video Call Modal */}
      {joinModalOpen && (
        <Suspense
          fallback={
            <div
              role="status"
              aria-live="polite"
              className="fixed inset-0 z-[80] grid place-items-center bg-black/70 p-4 text-center text-sm text-stone-100"
            >
              Menyiapkan barcode dan kameraâ€¦
            </div>
          }
        >
          <JoinBarcodeModal
            open
            initialMode={joinModalMode}
            initialCode={joinModalCode}
            pairingRole={cloud.identityKeyLinked ? 'offer' : 'receive'}
            onMintToken={(mode) => cloud.mintQrToken(mode, activeCall?.roomCode ?? null)}
            onRedeemCode={cloud.redeemQrCode}
            onClose={() => {
              setJoinModalOpen(false);
              setJoinModalCode(undefined);
            }}
            onRedeemSuccess={(res) => {
              if (res.mode === 'invite' && res.conversationId) {
                setActiveConvId(res.conversationId);
                setActiveTab('chats');
                setJoinModalOpen(false);
                setJoinModalCode(undefined);
              } else if (res.mode === 'pair') {
                setActiveTab('security');
                setJoinModalOpen(false);
                setJoinModalCode(undefined);
              } else if (res.mode === 'call' && res.callRoomCode) {
                handleJoinCallByCode(res.callRoomCode);
                setJoinModalOpen(false);
                setJoinModalCode(undefined);
              }
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
