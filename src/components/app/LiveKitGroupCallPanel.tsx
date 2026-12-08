import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import type { AppSettings, CallRecord } from '../../types/handrawina';
import {
  collection,
  doc,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  Mic,
  MicOff,
  Monitor,
  PhoneOff,
  RefreshCw,
  UserPlus,
  Video,
  VideoOff,
} from 'lucide-react';
import {
  RoomEvent,
  Track,
  VideoPresets,
  type RemoteTrack,
  type Room,
} from 'livekit-client';
import { db, refreshVerifiedCallIdentity } from '../../firebase';
import type { LiveKitCallKeyEnvelope } from '../../crypto/liveKitCallKey';
import {
  createLiveKitCallKeyEnvelope,
  decryptLiveKitCallKeyEnvelope,
  isLiveKitCallKeyEnvelope,
  wrapLiveKitCallKeyEnvelope,
} from '../../crypto/liveKitCallKey';
import { loadOrCreateUserIdentityKey } from '../../services/handrawinaFirestore';
import { loadVerifiedCallPublicKey } from '../../services/liveKitCallIdentity';
import { isWebPushClientConfigured, notifyWebPushIncomingCall } from '../../services/webPushNotifications';
import {
  createE2EELiveKitRoom,
  enableLiveKitE2EE,
  requestLiveKitAccessToken,
  type LiveKitAccessToken,
} from '../../services/liveKitCallClient';
import type { SavedContactRecord } from '../../utils/phoneAuthAndContacts';
import { formatDuration } from '../../utils/handrawinaState';

const GROUP_CALL_MAX_PARTICIPANTS = 8;

type GroupCallMode = 'audio' | 'video';
type GroupCallStatus = 'creating' | 'ringing' | 'active' | 'ended';
interface OneToOneCallContext {
  roomCode: string;
  peerUid: string;
  mode: GroupCallMode;
}

interface GroupCallRecord {
  callId: string;
  hostUid: string;
  hostName: string;
  mode: GroupCallMode;
  status: GroupCallStatus;
  invitedUids: string[];
  acceptedUids: string[];
  declinedUids: string[];
  meteredRoomName: string;
  liveKitRoomName: string;
  e2eeKeyEnvelope?: LiveKitCallKeyEnvelope;
  sourceCallRoomCode: string;
  sourcePeerUid: string;
  joinedUids: string[];
}

interface ActiveGroupCall extends GroupCallRecord {
  liveKitUrl: string;
}

type ServerCallResponse = LiveKitAccessToken & {
  mediaKey: string;
};

interface ParticipantMedia {
  id: string;
  name: string;
  videoStream: MediaStream | null;
  screenShareStream: MediaStream | null;
  audioTrack: RemoteTrack | null;
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function toGroupCallRecord(callId: string, value: unknown): GroupCallRecord | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (
    data.callId !== callId ||
    typeof data.hostUid !== 'string' ||
    typeof data.hostName !== 'string' ||
    (data.mode !== 'audio' && data.mode !== 'video') ||
    !['creating', 'ringing', 'active', 'ended'].includes(String(data.status)) ||
    !isStringList(data.invitedUids) ||
    !isStringList(data.acceptedUids) ||
    !isStringList(data.declinedUids) ||
    (data.joinedUids !== undefined && !isStringList(data.joinedUids)) ||
    (data.sourceCallRoomCode !== undefined && typeof data.sourceCallRoomCode !== 'string') ||
    (data.sourcePeerUid !== undefined && typeof data.sourcePeerUid !== 'string') ||
    typeof data.meteredRoomName !== 'string' ||
    (data.liveKitRoomName !== undefined && typeof data.liveKitRoomName !== 'string') ||
    (data.e2eeKeyEnvelope !== undefined && !isLiveKitCallKeyEnvelope(data.e2eeKeyEnvelope))
  ) {
    return null;
  }
  return {
    callId,
    hostUid: data.hostUid,
    hostName: data.hostName,
    mode: data.mode,
    status: data.status as GroupCallStatus,
    invitedUids: data.invitedUids,
    acceptedUids: data.acceptedUids,
    declinedUids: data.declinedUids,
    meteredRoomName: data.meteredRoomName,
    liveKitRoomName:
      typeof data.liveKitRoomName === 'string' ? data.liveKitRoomName : '',
    ...(isLiveKitCallKeyEnvelope(data.e2eeKeyEnvelope)
      ? { e2eeKeyEnvelope: data.e2eeKeyEnvelope }
      : {}),
    sourceCallRoomCode: typeof data.sourceCallRoomCode === 'string' ? data.sourceCallRoomCode : '',
    sourcePeerUid: typeof data.sourcePeerUid === 'string' ? data.sourcePeerUid : '',
    joinedUids: isStringList(data.joinedUids) ? data.joinedUids : [],
  };
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function getErrorCode(error: unknown): string | null {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return null;
}

async function markGroupCallParticipantJoined(callId: string, uid: string): Promise<void> {
  const callRef = doc(db, 'groupCallRooms', callId);
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(callRef);
    const call = snapshot.exists()
      ? toGroupCallRecord(snapshot.id, snapshot.data())
      : null;
    if (!call || call.status === 'ended' || !call.acceptedUids.includes(uid)) {
      throw new Error('Panggilan grup tidak lagi mengizinkan Anda bergabung.');
    }
    if (call.joinedUids.includes(uid)) return;
    if (call.joinedUids.length >= GROUP_CALL_MAX_PARTICIPANTS) {
      throw new Error('Panggilan grup sudah mencapai batas delapan peserta.');
    }
    transaction.update(callRef, {
      joinedUids: [...call.joinedUids, uid],
      updatedAt: serverTimestamp(),
    });
  });
}

function getParticipantStreams(
  participants: Record<string, ParticipantMedia>,
  id: string,
  name: string,
  track: RemoteTrack,
  source: Track.Source,
  stopped = false
): Record<string, ParticipantMedia> {
  if (!id) return participants;
  const existing = participants[id] ?? {
    id,
    name: name || 'Peserta',
    videoStream: null,
    screenShareStream: null,
    audioTrack: null,
  };
  const updated: ParticipantMedia = {
    ...existing,
    name: name || existing.name,
    ...(track.kind === 'video'
      ? source === Track.Source.ScreenShare
        ? { screenShareStream: stopped ? null : new MediaStream([track.mediaStreamTrack]) }
        : { videoStream: stopped ? null : new MediaStream([track.mediaStreamTrack]) }
      : { audioTrack: stopped ? null : track }),
  };
  if (stopped && !updated.videoStream && !updated.screenShareStream && !updated.audioTrack) {
    const { [id]: _removed, ...remaining } = participants;
    return remaining;
  }
  return { ...participants, [id]: updated };
}

function ParticipantTile({
  name,
  videoStream,
  screenShareStream,
  audioTrack,
  local = false,
}: {
  name: string;
  videoStream: MediaStream | null;
  screenShareStream: MediaStream | null;
  audioTrack: RemoteTrack | null;
  local?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const displayedVideoStream = screenShareStream ?? videoStream;

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = displayedVideoStream;
  }, [displayedVideoStream]);

  useEffect(() => {
    const audioElement = audioRef.current;
    if (!audioElement || !audioTrack) return;
    audioTrack.attach(audioElement);
    return () => {
      audioTrack.detach(audioElement);
    };
  }, [audioTrack]);

  return (
    <div className="relative aspect-video min-h-32 overflow-hidden rounded-md border border-amber-200/20 bg-stone-900">
      {displayedVideoStream && (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={local}
          className={`absolute inset-0 h-full w-full ${screenShareStream ? 'object-contain bg-black' : 'object-cover'}`}
        />
      )}
      {!local && audioTrack && <audio ref={audioRef} autoPlay playsInline />}
      {!displayedVideoStream && (
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-amber-400/20 font-semibold text-amber-100">
            {name
              .split(/\s+/)
              .slice(0, 2)
              .map((part) => part[0])
              .join('')
              .toUpperCase()}
          </div>
        </div>
      )}
      <div className="absolute inset-x-0 bottom-0 bg-stone-950/75 px-2.5 py-1.5 text-xs text-stone-100">
        {name}{local ? ' (Anda)' : ''}{screenShareStream ? ' · Berbagi layar' : ''}
      </div>
    </div>
  );
}

export function LiveKitGroupCallPanel({
  contacts,
  firebaseUser,
  displayName,
  defaultVideoQuality,
  lowDataCalls,
  identityKeyLinked,
  oneToOneCallActive,
  oneToOneCall,
  groupCallSetup,
  showIdleControls,
  onGroupCallEnded,
  onActiveChange,
  onOneToOneCallUpgradeComplete,
  onGroupCallSetupStarted,
}: {
  contacts: SavedContactRecord[];
  firebaseUser: User | null;
  displayName: string;
  defaultVideoQuality: AppSettings['defaultVideoQuality'];
  lowDataCalls: boolean;
  identityKeyLinked: boolean;
  oneToOneCallActive: boolean;
  oneToOneCall: OneToOneCallContext | null;
  groupCallSetup?: {
    conversationId: string;
    conversationName: string;
    memberUids: string[];
    mode: GroupCallMode;
  } | null;
  showIdleControls: boolean;
  onGroupCallEnded: (call: Omit<CallRecord, 'id' | 'startedAt'>) => Promise<void>;
  onActiveChange: (active: boolean) => void;
  onOneToOneCallUpgradeComplete: () => Promise<void>;
  onGroupCallSetupStarted?: () => void;
}) {
  const [selectedUids, setSelectedUids] = useState<string[]>([]);
  const [mode, setMode] = useState<GroupCallMode>('video');
  const [incomingCalls, setIncomingCalls] = useState<GroupCallRecord[]>([]);
  const [activeGroupCall, setActiveGroupCall] = useState<ActiveGroupCall | null>(null);
  const [showOneToOneUpgradeSetup, setShowOneToOneUpgradeSetup] = useState(false);
  const [showAddParticipants, setShowAddParticipants] = useState(false);
  const [addParticipantUids, setAddParticipantUids] = useState<string[]>([]);
  const [addingParticipant, setAddingParticipant] = useState(false);
  const activeGroupCallRef = useRef<ActiveGroupCall | null>(null);
  activeGroupCallRef.current = activeGroupCall;
  const liveKitRoomRef = useRef<Room | null>(null);
  const localParticipantIdRef = useRef<string | null>(null);
  const selectedVideoDeviceIdRef = useRef<string | null>(null);
  const upgradeCompletionRoomRef = useRef<string | null>(null);
  const leavingRef = useRef(false);
  const [localParticipantId, setLocalParticipantId] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Record<string, ParticipantMedia>>({});
  const [localVideoStream, setLocalVideoStream] = useState<MediaStream | null>(null);
  const [localScreenShareStream, setLocalScreenShareStream] = useState<MediaStream | null>(null);
  const [microphoneOn, setMicrophoneOn] = useState(true);
  const [cameraOn, setCameraOn] = useState(true);
  const [cameraSwitching, setCameraSwitching] = useState(false);
  const [screenSharing, setScreenSharing] = useState(false);
  const [screenShareBusy, setScreenShareBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [audioPlaybackBlocked, setAudioPlaybackBlocked] = useState(false);
  const [meetingState, setMeetingState] = useState('Menyiapkan panggilan');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const elapsedSecondsRef = useRef(elapsedSeconds);
  elapsedSecondsRef.current = elapsedSeconds;
  const participantsRef = useRef(participants);
  participantsRef.current = participants;
  const displayNameRef = useRef(displayName);
  displayNameRef.current = displayName;
  const onGroupCallEndedRef = useRef(onGroupCallEnded);
  onGroupCallEndedRef.current = onGroupCallEnded;

  const selectableContacts = contacts.filter(
    (contact, index) =>
      contact.contactUid !== firebaseUser?.uid &&
      contact.contactUid !== oneToOneCall?.peerUid &&
      contacts.findIndex((entry) => entry.contactUid === contact.contactUid) === index
  );
  const canShareScreen =
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  const maximumSelectedContacts = oneToOneCall
    ? GROUP_CALL_MAX_PARTICIPANTS - 2
    : GROUP_CALL_MAX_PARTICIPANTS - 1;
  const activeInviteUids = activeGroupCall?.invitedUids ?? [];
  const remainingActiveInviteSlots = Math.max(
    0,
    GROUP_CALL_MAX_PARTICIPANTS - 1 - activeInviteUids.length
  );
  const activeCallInviteContacts = selectableContacts.filter(
    (contact) => !activeInviteUids.includes(contact.contactUid)
  );
  const shouldShowSetup =
    showIdleControls || Boolean(groupCallSetup) || showOneToOneUpgradeSetup;

  useEffect(() => {
    setShowOneToOneUpgradeSetup(false);
    setSelectedUids([]);
  }, [oneToOneCall?.roomCode]);

  useEffect(() => {
    if (!groupCallSetup || oneToOneCall) return;
    setSelectedUids(groupCallSetup.memberUids.slice(0, GROUP_CALL_MAX_PARTICIPANTS - 1));
    setMode(groupCallSetup.mode);
  }, [groupCallSetup, oneToOneCall]);

  const isMatchingUpgradeInvitation = (call: GroupCallRecord) =>
    Boolean(
      oneToOneCall &&
        firebaseUser &&
        call.sourceCallRoomCode === oneToOneCall.roomCode &&
        call.sourcePeerUid === firebaseUser.uid &&
        call.hostUid === oneToOneCall.peerUid
    );

  const hasUpgradePeerJoined = (call: GroupCallRecord) => {
    if (!oneToOneCall || !firebaseUser || call.sourceCallRoomCode !== oneToOneCall.roomCode) {
      return false;
    }
    if (call.hostUid === firebaseUser.uid) {
      return (
        call.sourcePeerUid === oneToOneCall.peerUid &&
        call.joinedUids.includes(oneToOneCall.peerUid)
      );
    }
    return (
      call.hostUid === oneToOneCall.peerUid &&
      call.sourcePeerUid === firebaseUser.uid &&
      call.joinedUids.includes(firebaseUser.uid)
    );
  };

  useEffect(() => {
    if (!firebaseUser) {
      setIncomingCalls([]);
      return;
    }
    const callsQuery = query(
      collection(db, 'groupCallRooms'),
      where('invitedUids', 'array-contains', firebaseUser.uid)
    );
    return onSnapshot(
      callsQuery,
      (snapshot) => {
        const activeCalls = snapshot.docs
          .map((callDoc) => toGroupCallRecord(callDoc.id, callDoc.data()))
          .filter((call): call is GroupCallRecord => {
            return (
              call !== null &&
              call.hostUid !== firebaseUser.uid &&
              (call.status === 'ringing' || call.status === 'active') &&
              !call.declinedUids.includes(firebaseUser.uid)
            );
          });
        setIncomingCalls(activeCalls);
      },
      (snapshotError) => {
        console.error('LiveKit group call failed at stage:', {
          stage: 'listen_group_call_invites',
          code: getErrorCode(snapshotError),
        });
        setError(`Gagal memuat undangan panggilan grup: ${snapshotError.message}`);
      }
    );
  }, [firebaseUser]);

  const finishCurrentCall = useCallback(
    async (endRoom: boolean) => {
      if (leavingRef.current) return;
      leavingRef.current = true;
      const currentCall = activeGroupCallRef.current;
      const liveKitRoom = liveKitRoomRef.current;
      const callLog = currentCall && connectedRef.current
        ? {
            conversationId: currentCall.callId,
            peerName: `Panggilan Grup · ${currentCall.hostName}`,
            mode: currentCall.mode,
            topology: 'SFU-SFrame-E2EE' as const,
            participants: Array.from(new Set([
              displayNameRef.current,
              currentCall.hostName,
              ...Object.values(participantsRef.current).map((participant) => participant.name),
            ].filter(Boolean))),
            durationSec: Math.max(1, elapsedSecondsRef.current),
            direction: currentCall.hostUid === firebaseUser?.uid ? 'outgoing' as const : 'incoming' as const,
          }
        : null;
      liveKitRoomRef.current = null;
      let cleanupError: string | null = null;

      try {
        if (endRoom && currentCall && firebaseUser?.uid === currentCall.hostUid) {
          await updateDoc(doc(db, 'groupCallRooms', currentCall.callId), {
            status: 'ended',
            updatedAt: serverTimestamp(),
          });
        }
      } catch (error) {
        cleanupError = getErrorMessage(error, 'Gagal mengakhiri ruang panggilan grup.');
      }

      try {
        if (liveKitRoom) await liveKitRoom.disconnect();
      } catch (error) {
        cleanupError = cleanupError
          ? `${cleanupError} ${getErrorMessage(error, 'Gagal menutup koneksi LiveKit.')}`
          : getErrorMessage(error, 'Gagal menutup koneksi LiveKit.');
      } finally {
        activeGroupCallRef.current = null;
        setActiveGroupCall(null);
        localParticipantIdRef.current = null;
        setLocalParticipantId(null);
        selectedVideoDeviceIdRef.current = null;
        upgradeCompletionRoomRef.current = null;
        setParticipants({});
        setLocalVideoStream(null);
        setLocalScreenShareStream(null);
        setScreenSharing(false);
        setScreenShareBusy(false);
        setConnected(false);
        setAudioPlaybackBlocked(false);
        setElapsedSeconds(0);
        setMicrophoneOn(true);
        setCameraOn(currentCall?.mode === 'video');
        setMeetingState('Panggilan selesai');
        setShowAddParticipants(false);
        setAddParticipantUids([]);
        onActiveChange(false);
        leavingRef.current = false;
      }

      if (callLog) {
        void onGroupCallEndedRef.current(callLog).catch((error) => {
          console.error('Failed to save group call history:', error);
        });
      }

      if (cleanupError) {
        setError(cleanupError);
        throw new Error(cleanupError);
      }
    },
    [firebaseUser, onActiveChange]
  );

  useEffect(() => {
    if (!activeGroupCall) return;
    const callRef = doc(db, 'groupCallRooms', activeGroupCall.callId);
    return onSnapshot(
      callRef,
      (snapshot) => {
        const call = snapshot.exists()
          ? toGroupCallRecord(snapshot.id, snapshot.data())
          : null;
        if (!call || call.status === 'ended') {
          void finishCurrentCall(false).catch((error) => {
            console.error('Failed to clean up ended LiveKit group call:', error);
          });
        } else {
          setActiveGroupCall((current) =>
            current?.callId === call.callId
              ? { ...current, ...call, liveKitUrl: current.liveKitUrl }
              : current
          );
          if (
            hasUpgradePeerJoined(call) &&
            upgradeCompletionRoomRef.current !== call.callId
          ) {
            upgradeCompletionRoomRef.current = call.callId;
            void onOneToOneCallUpgradeComplete().catch((error) => {
              upgradeCompletionRoomRef.current = null;
              setError(getErrorMessage(error, 'Gagal menyelesaikan perpindahan panggilan.'));
            });
          }
        }
      },
      (snapshotError) => {
        console.error('LiveKit group call failed at stage:', {
          stage: 'listen_group_call_status',
          code: getErrorCode(snapshotError),
        });
        setError(`Gagal memantau panggilan grup: ${snapshotError.message}`);
      }
    );
  }, [
    activeGroupCall?.callId,
    finishCurrentCall,
    firebaseUser,
    oneToOneCall,
    onOneToOneCallUpgradeComplete,
  ]);

  useEffect(() => {
    if (!connected) {
      setElapsedSeconds(0);
      return;
    }
    const timer = window.setInterval(() => setElapsedSeconds((seconds) => seconds + 1), 1000);
    return () => window.clearInterval(timer);
  }, [connected, activeGroupCall?.callId]);

  useEffect(
    () => () => {
      const liveKitRoom = liveKitRoomRef.current;
      liveKitRoomRef.current = null;
      if (liveKitRoom) {
        void liveKitRoom.disconnect().catch((error) => {
          console.error('Failed to close LiveKit group call on unmount:', error);
        });
      }
    },
    []
  );

  const joinLiveKitRoom = useCallback(
    async (call: GroupCallRecord, tokenResponse: ServerCallResponse) => {
      if (!tokenResponse.token || !tokenResponse.mediaKey || !firebaseUser) {
        throw new Error('Token atau kunci E2EE LiveKit tidak tersedia.');
      }
      const room = await createE2EELiveKitRoom(tokenResponse.mediaKey);
      liveKitRoomRef.current = room;
      localParticipantIdRef.current = firebaseUser.uid;
      setLocalParticipantId(firebaseUser.uid);

      const updateRemoteTrack = (
        track: RemoteTrack,
        participant: { identity: string; name?: string },
        source: Track.Source,
        stopped = false
      ) => {
        setParticipants((current) =>
          getParticipantStreams(
            current,
            participant.identity,
            participant.name || 'Peserta',
            track,
            source,
            stopped
          )
        );
      };
      room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
        updateRemoteTrack(track, participant, publication.source);
      });
      room.on(RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
        updateRemoteTrack(track, participant, publication.source, true);
      });
      room.on(RoomEvent.LocalTrackUnpublished, (publication) => {
        if (publication.source === Track.Source.ScreenShare) {
          setScreenSharing(false);
          setLocalScreenShareStream(null);
        }
      });
      room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
        setAudioPlaybackBlocked(!room.canPlaybackAudio);
      });
      room.on(RoomEvent.ParticipantEncryptionStatusChanged, (encrypted, participant) => {
        if (
          !encrypted &&
          participant &&
          participant.identity !== room.localParticipant.identity
        ) {
          setError(`${participant.name || 'Peserta'} belum mengaktifkan E2EE; panggilan dihentikan.`);
          void finishCurrentCall(false).catch((error) => {
            console.error('Failed to close a call with an unencrypted participant:', error);
          });
        }
      });
      room.on(RoomEvent.EncryptionError, (error) => {
        setError(`Enkripsi media gagal: ${error.message}`);
        void finishCurrentCall(false).catch((cleanupError) => {
          console.error('Failed to close a call after an E2EE failure:', cleanupError);
        });
      });
      room.on(RoomEvent.ParticipantDisconnected, (participant) => {
        setParticipants((current) => {
          const { [participant.identity]: _removed, ...remaining } = current;
          return remaining;
        });
      });
      room.on(RoomEvent.Reconnecting, () => {
        if (!leavingRef.current) setMeetingState('Jaringan terputus · mencoba menyambung ulang...');
      });
      room.on(RoomEvent.Reconnected, () => {
        if (!leavingRef.current) setMeetingState('Tersambung kembali');
      });
      room.on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        if (leavingRef.current || participant.identity !== room.localParticipant.identity) return;
        const qualityLabel: Record<string, string> = {
          excellent: 'Jaringan sangat baik',
          good: 'Jaringan baik',
          poor: 'Jaringan lemah',
          lost: 'Koneksi hilang · mencoba pulih',
        };
        const label = qualityLabel[String(quality)];
        if (label) setMeetingState(label);
      });
      room.on(RoomEvent.Disconnected, () => {
        if (!leavingRef.current) {
          void finishCurrentCall(false).catch((error) => {
            console.error('Failed to clean up a disconnected LiveKit room:', error);
          });
        }
      });

      const nextCall: ActiveGroupCall = {
        ...call,
        liveKitUrl: tokenResponse.url,
      };
      activeGroupCallRef.current = nextCall;
      setActiveGroupCall(nextCall);
      setParticipants({});
      setMicrophoneOn(true);
      setCameraOn(call.mode === 'video');
      setScreenSharing(false);
      setLocalScreenShareStream(null);
      setMeetingState('Menghubungkan ke LiveKit dengan E2EE...');

      try {
        await room.connect(tokenResponse.url, tokenResponse.token);
        await enableLiveKitE2EE(room);
        await room.localParticipant.setMicrophoneEnabled(true);
        if (call.mode === 'video') {
          const resolution = lowDataCalls
            ? VideoPresets.h360.resolution
            : defaultVideoQuality === '360p'
              ? VideoPresets.h360.resolution
              : defaultVideoQuality === '480p'
                ? { width: 854, height: 480, frameRate: 30 }
                : VideoPresets.h720.resolution;
          await room.localParticipant.setCameraEnabled(true, {
            resolution: { ...resolution, frameRate: lowDataCalls ? 20 : resolution.frameRate ?? 30 },
          });
          const cameraTrack = room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
          if (cameraTrack) {
            setLocalVideoStream(new MediaStream([cameraTrack.mediaStreamTrack]));
            selectedVideoDeviceIdRef.current =
              cameraTrack.mediaStreamTrack.getSettings().deviceId || null;
          }
        }
        setAudioPlaybackBlocked(!room.canPlaybackAudio);
        setConnected(true);
        setMeetingState('Terhubung · media E2EE aktif');
        onActiveChange(true);
        await markGroupCallParticipantJoined(call.callId, firebaseUser.uid);
      } catch (error) {
        try {
          await finishCurrentCall(false);
        } catch (cleanupError) {
          throw new Error(
            `${getErrorMessage(error, 'Gagal bergabung ke panggilan grup.')} ${getErrorMessage(cleanupError, 'Gagal membersihkan koneksi.')}`
          );
        }
        throw error;
      }
    },
    [displayName, firebaseUser, finishCurrentCall, onActiveChange]
  );

  const startGroupCall = async (callMode: GroupCallMode) => {
    if (!identityKeyLinked) {
      setError('Tautkan perangkat lewat QR Pairing sebelum memulai panggilan E2EE.');
      return;
    }
    if (
      !firebaseUser ||
      (oneToOneCallActive && !oneToOneCall) ||
      activeGroupCall ||
      busy
    ) {
      return;
    }
    if (selectedUids.length < 1 || selectedUids.length > maximumSelectedContacts) {
      setError(
        oneToOneCall
          ? 'Pilih minimal satu dan maksimal enam kontak tambahan.'
          : 'Pilih minimal satu dan maksimal tujuh kontak untuk panggilan grup.'
      );
      return;
    }
    const invitedUids = oneToOneCall
      ? [oneToOneCall.peerUid, ...selectedUids]
      : selectedUids;
    setBusy(true);
    onActiveChange(true);
    setError(null);
    let createdCallRef: ReturnType<typeof doc> | null = null;
    let failureStage = 'prepare';
    try {
      const callRef = doc(collection(db, 'groupCallRooms'));
      const cleanName = (
        displayName.trim() || firebaseUser.displayName?.trim() || 'Pengguna'
      ).slice(0, 80);
      failureStage = 'refresh_auth_claims';
      await refreshVerifiedCallIdentity(firebaseUser);
      failureStage = 'load_identity';
      const identity = await loadOrCreateUserIdentityKey(firebaseUser.uid);
      failureStage = 'load_peer_public_keys';
      const peerRecipients = await Promise.all(
        invitedUids.map(async (uid) => ({
          uid,
          publicKeyJwk: await loadVerifiedCallPublicKey(uid, contacts),
        }))
      );
      const recipients = [
        { uid: firebaseUser.uid, publicKeyJwk: identity.publicKeyJwk },
        ...peerRecipients,
      ];
      const { envelope, key } = await createLiveKitCallKeyEnvelope(callRef.id, recipients);
      const call: GroupCallRecord = {
        callId: callRef.id,
        hostUid: firebaseUser.uid,
        hostName: cleanName,
        mode: oneToOneCall?.mode ?? callMode,
        status: 'creating',
        invitedUids,
        acceptedUids: [firebaseUser.uid],
        declinedUids: [],
        meteredRoomName: '',
        liveKitRoomName: '',
        e2eeKeyEnvelope: envelope,
        sourceCallRoomCode: oneToOneCall?.roomCode ?? '',
        sourcePeerUid: oneToOneCall?.peerUid ?? '',
        joinedUids: [],
      };
      failureStage = 'create_group_call_document';
      await setDoc(callRef, {
        ...call,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      createdCallRef = callRef;

      failureStage = 'request_livekit_token';
      const access = {
        ...(await requestLiveKitAccessToken({
          user: firebaseUser,
          callType: 'group',
          callId: call.callId,
          displayName: cleanName,
        })),
        mediaKey: key,
      };
      failureStage = 'update_group_call_to_ringing';
      await updateDoc(callRef, {
        liveKitRoomName: access.roomName,
        status: 'ringing',
        updatedAt: serverTimestamp(),
      });
      if (isWebPushClientConfigured()) {
        void notifyWebPushIncomingCall({
          callRoomCode: call.callId,
          callType: 'group',
        }).catch((notificationError) => {
          console.error('Incoming group call push notification failed:', notificationError);
        });
      }
      failureStage = 'join_livekit_room';
      await joinLiveKitRoom(
        { ...call, status: 'ringing', liveKitRoomName: access.roomName },
        access
      );
      setSelectedUids([]);
      onGroupCallSetupStarted?.();
    } catch (error) {
      console.error('LiveKit group call failed at stage:', {
        stage: failureStage,
        code: getErrorCode(error),
      });
      const message = getErrorMessage(error, 'Gagal memulai panggilan grup.');
      if (createdCallRef) {
        try {
          await updateDoc(createdCallRef, {
            status: 'ended',
            updatedAt: serverTimestamp(),
          });
        } catch (cleanupError) {
          setError(`${message} Gagal membersihkan undangan: ${getErrorMessage(cleanupError, 'coba lagi.')}`);
          onActiveChange(false);
          setBusy(false);
          return;
        }
      }
      setError(message);
      if (!activeGroupCallRef.current) onActiveChange(false);
    } finally {
      setBusy(false);
    }
  };

  const addParticipantsToActiveCall = async () => {
    const call = activeGroupCallRef.current;
    if (
      !firebaseUser ||
      !call ||
      call.hostUid !== firebaseUser.uid ||
      call.status !== 'active' ||
      !identityKeyLinked ||
      addingParticipant
    ) {
      return;
    }
    const uniqueSelectedUids = Array.from(new Set(addParticipantUids));
    if (
      uniqueSelectedUids.length === 0 ||
      uniqueSelectedUids.some((uid) => call.invitedUids.includes(uid))
    ) {
      setError('Pilih kontak baru yang belum diundang.');
      return;
    }
    if (
      uniqueSelectedUids.length > remainingActiveInviteSlots ||
      call.invitedUids.length + uniqueSelectedUids.length > GROUP_CALL_MAX_PARTICIPANTS - 1
    ) {
      setError('Panggilan sudah mencapai batas delapan peserta.');
      return;
    }
    if (!call.e2eeKeyEnvelope) {
      setError('Kunci E2EE untuk panggilan ini tidak tersedia.');
      return;
    }

    setAddingParticipant(true);
    setError(null);
    try {
      await refreshVerifiedCallIdentity(firebaseUser);
      const identity = await loadOrCreateUserIdentityKey(firebaseUser.uid);
      const mediaKey = await decryptLiveKitCallKeyEnvelope({
        callId: call.callId,
        envelope: call.e2eeKeyEnvelope,
        recipientUid: firebaseUser.uid,
        identityPrivateKey: identity.keyPair.privateKey,
      });
      const invitedUids = [...call.invitedUids, ...uniqueSelectedUids];
      const recipientUids = [firebaseUser.uid, ...invitedUids];
      const recipients = await Promise.all(
        recipientUids.map(async (uid) => ({
          uid,
          publicKeyJwk:
            uid === firebaseUser.uid
              ? identity.publicKeyJwk
              : await loadVerifiedCallPublicKey(uid, contacts),
        }))
      );
      const e2eeKeyEnvelope = await wrapLiveKitCallKeyEnvelope(
        call.callId,
        mediaKey,
        recipients
      );
      const callRef = doc(db, 'groupCallRooms', call.callId);
      await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(callRef);
        const latest = snapshot.exists()
          ? toGroupCallRecord(snapshot.id, snapshot.data())
          : null;
        if (
          !latest ||
          latest.status !== 'active' ||
          latest.hostUid !== firebaseUser.uid ||
          latest.invitedUids.join('|') !== call.invitedUids.join('|') ||
          uniqueSelectedUids.some((uid) => latest.invitedUids.includes(uid)) ||
          latest.invitedUids.length + uniqueSelectedUids.length > GROUP_CALL_MAX_PARTICIPANTS - 1
        ) {
          throw new Error('Daftar peserta panggilan berubah. Muat ulang lalu coba lagi.');
        }
        transaction.update(callRef, {
          invitedUids,
          e2eeKeyEnvelope,
          updatedAt: serverTimestamp(),
        });
      });
      setAddParticipantUids([]);
      setShowAddParticipants(false);
    } catch (addError) {
      console.error('Failed to add a participant to the active call:', {
        code: getErrorCode(addError),
      });
      setError(getErrorMessage(addError, 'Gagal mengundang kontak ke panggilan aktif.'));
    } finally {
      setAddingParticipant(false);
    }
  };

  const acceptGroupCall = async (call: GroupCallRecord) => {
    if (!identityKeyLinked) {
      setError('Tautkan perangkat lewat QR Pairing sebelum menerima panggilan E2EE.');
      return;
    }
    if (
      !firebaseUser ||
      (oneToOneCallActive && !isMatchingUpgradeInvitation(call)) ||
      activeGroupCall ||
      busy
    ) {
      return;
    }
    setBusy(true);
    onActiveChange(true);
    setError(null);
    try {
      await refreshVerifiedCallIdentity(firebaseUser);
      const callRef = doc(db, 'groupCallRooms', call.callId);
      await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(callRef);
        const latest = snapshot.exists()
          ? toGroupCallRecord(snapshot.id, snapshot.data())
          : null;
        if (
          !latest ||
          !['ringing', 'active'].includes(latest.status) ||
          !latest.invitedUids.includes(firebaseUser.uid) ||
          latest.declinedUids.includes(firebaseUser.uid)
        ) {
          throw new Error('Undangan ini sudah tidak tersedia.');
        }
        if (!latest.acceptedUids.includes(firebaseUser.uid)) {
          if (latest.acceptedUids.length >= GROUP_CALL_MAX_PARTICIPANTS) {
            throw new Error('Panggilan grup sudah mencapai batas delapan peserta.');
          }
          transaction.update(callRef, {
            acceptedUids: [...latest.acceptedUids, firebaseUser.uid],
            status: 'active',
            updatedAt: serverTimestamp(),
          });
        }
      });
      if (!call.e2eeKeyEnvelope) {
        throw new Error('Undangan ini tidak memiliki kunci E2EE. Panggilan non-E2EE ditolak.');
      }
      const identity = await loadOrCreateUserIdentityKey(firebaseUser.uid);
      const mediaKey = await decryptLiveKitCallKeyEnvelope({
        callId: call.callId,
        envelope: call.e2eeKeyEnvelope,
        recipientUid: firebaseUser.uid,
        identityPrivateKey: identity.keyPair.privateKey,
      });
      const access = {
        ...(await requestLiveKitAccessToken({
          user: firebaseUser,
          callType: 'group',
          callId: call.callId,
          displayName: displayName || firebaseUser.displayName || 'Pengguna',
        })),
        mediaKey,
      };
      await joinLiveKitRoom({ ...call, status: 'active' }, access);
    } catch (error) {
      console.error('LiveKit group call failed at stage:', {
        stage: 'accept_group_call',
        code: getErrorCode(error),
      });
      setError(getErrorMessage(error, 'Gagal bergabung ke panggilan grup.'));
      if (!activeGroupCallRef.current) onActiveChange(false);
    } finally {
      setBusy(false);
    }
  };

  const declineGroupCall = async (call: GroupCallRecord) => {
    if (!firebaseUser || busy) return;
    setBusy(true);
    setError(null);
    try {
      await refreshVerifiedCallIdentity(firebaseUser);
      const callRef = doc(db, 'groupCallRooms', call.callId);
      await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(callRef);
        const latest = snapshot.exists()
          ? toGroupCallRecord(snapshot.id, snapshot.data())
          : null;
        if (!latest || !latest.invitedUids.includes(firebaseUser.uid)) {
          throw new Error('Undangan ini sudah tidak tersedia.');
        }
        if (
          latest.status === 'ended' ||
          latest.acceptedUids.includes(firebaseUser.uid) ||
          latest.declinedUids.includes(firebaseUser.uid)
        ) {
          return;
        }
        transaction.update(callRef, {
          declinedUids: [...latest.declinedUids, firebaseUser.uid],
          updatedAt: serverTimestamp(),
        });
      });
    } catch (error) {
      console.error('LiveKit group call failed at stage:', {
        stage: 'decline_group_call',
        code: getErrorCode(error),
      });
      setError(getErrorMessage(error, 'Gagal menolak undangan panggilan.'));
    } finally {
      setBusy(false);
    }
  };

  const toggleMicrophone = async () => {
    const room = liveKitRoomRef.current;
    if (!room) return;
    try {
      await room.localParticipant.setMicrophoneEnabled(!microphoneOn);
      setMicrophoneOn((enabled) => !enabled);
    } catch (error) {
      setError(getErrorMessage(error, 'Gagal mengubah mikrofon.'));
    }
  };

  const toggleCamera = async () => {
    const room = liveKitRoomRef.current;
    if (!room) return;
    try {
      const resolution = lowDataCalls
        ? VideoPresets.h360.resolution
        : defaultVideoQuality === '360p'
          ? VideoPresets.h360.resolution
          : defaultVideoQuality === '480p'
            ? { width: 854, height: 480, frameRate: 30 }
            : VideoPresets.h720.resolution;
      await room.localParticipant.setCameraEnabled(!cameraOn, {
        resolution: { ...resolution, frameRate: lowDataCalls ? 20 : resolution.frameRate ?? 30 },
      });
      if (cameraOn) {
        setLocalVideoStream(null);
      } else {
        const cameraTrack = room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
        if (cameraTrack) setLocalVideoStream(new MediaStream([cameraTrack.mediaStreamTrack]));
      }
      setCameraOn((enabled) => !enabled);
    } catch (error) {
      setError(getErrorMessage(error, 'Gagal mengubah kamera.'));
    }
  };

  const toggleScreenShare = async () => {
    const room = liveKitRoomRef.current;
    if (!room || screenShareBusy) return;
    if (!canShareScreen) {
      setError('Berbagi layar tidak didukung oleh browser atau perangkat ini.');
      return;
    }
    setScreenShareBusy(true);
    setError(null);
    try {
      if (screenSharing) {
        await room.localParticipant.setScreenShareEnabled(false);
        setScreenSharing(false);
        setLocalScreenShareStream(null);
        return;
      }
      const publication = await room.localParticipant.setScreenShareEnabled(true, {
        audio: false,
        contentHint: 'detail',
      });
      const track = publication?.track?.mediaStreamTrack;
      if (!track) throw new Error('Browser tidak mengembalikan track berbagi layar.');
      setLocalScreenShareStream(new MediaStream([track]));
      setScreenSharing(true);
    } catch (shareError) {
      if (screenSharing) {
        const publication = room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
        try {
          if (publication?.track) {
            await room.localParticipant.unpublishTrack(publication.track, true);
          }
        } catch (cleanupError) {
          publication?.track?.stop();
          console.error('Failed to unpublish screen share after stop error:', cleanupError);
        } finally {
          publication?.track?.mediaStreamTrack.stop();
        }
      }
      const message =
        screenSharing
          ? `Berbagi layar dihentikan untuk privasi, tetapi track gagal dilepas dengan normal: ${getErrorMessage(shareError, 'coba pulihkan koneksi panggilan.')}`
          : shareError instanceof DOMException && shareError.name === 'NotAllowedError'
          ? 'Berbagi layar dibatalkan atau izin layar ditolak.'
          : getErrorMessage(shareError, 'Gagal memulai berbagi layar.');
      setError(message);
      setScreenSharing(false);
      setLocalScreenShareStream(null);
    } finally {
      setScreenShareBusy(false);
    }
  };

  const rotateCamera = async () => {
    const room = liveKitRoomRef.current;
    if (!room || !cameraOn || cameraSwitching) return;
    setCameraSwitching(true);
    setError(null);
    try {
      const devices = (await navigator.mediaDevices.enumerateDevices())
        .filter((device) => device.kind === 'videoinput')
        .map((device) => ({ deviceId: device.deviceId }));
      const currentDeviceId =
        selectedVideoDeviceIdRef.current ||
        localVideoStream?.getVideoTracks()[0]?.getSettings().deviceId ||
        null;
      if (devices.length < 2) {
        setError(
          devices.length === 0
            ? 'Tidak ada kamera yang tersedia.'
            : 'Perangkat ini hanya memiliki satu kamera.'
        );
        return;
      }
      const currentIndex = devices.findIndex((device) => device.deviceId === currentDeviceId);
      const nextDevice = devices[currentIndex < 0 ? 0 : (currentIndex + 1) % devices.length];
      if (!nextDevice) throw new Error('Kamera berikutnya tidak ditemukan.');
      const switched = await room.switchActiveDevice('videoinput', nextDevice.deviceId, true);
      if (!switched) throw new Error('LiveKit gagal mengganti kamera aktif.');
      const track = room.localParticipant.getTrackPublication(Track.Source.Camera)?.track
        ?.mediaStreamTrack;
      if (!track) throw new Error('LiveKit tidak mengembalikan track kamera.');
      selectedVideoDeviceIdRef.current = nextDevice.deviceId;
      setLocalVideoStream(new MediaStream([track]));
    } catch (error) {
      setError(getErrorMessage(error, 'Gagal mengganti kamera.'));
    } finally {
      setCameraSwitching(false);
    }
  };

  const displayedParticipants = Object.values(participants).filter(
    (participant) => participant.id !== localParticipantId
  );

  if (
    !shouldShowSetup &&
    !activeGroupCall &&
    incomingCalls.length === 0 &&
    !error &&
    !oneToOneCall &&
    !oneToOneCallActive
  ) return null;

  return (
    <section
      aria-label="Panggilan grup LiveKit E2EE"
      className="bg-stone-950/75 backdrop-blur-xl border border-amber-200/20 rounded-lg overflow-hidden"
      data-testid="group-call-panel"
    >
      <div className="px-5 py-4 border-b border-amber-200/15">
        <h2 className="text-sm font-semibold text-amber-50">
          {oneToOneCall
            ? 'Peserta panggilan'
            : groupCallSetup?.conversationName
            ? `Panggilan Grup · ${groupCallSetup.conversationName}`
            : 'Panggilan Grup · LiveKit E2EE'}
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-amber-100/85">
          Media dienkripsi di perangkat sebelum dikirim ke SFU. Maksimal delapan peserta termasuk Anda.
        </p>
      </div>

      <div className="p-5 space-y-4">
          {error && (
            <p role="alert" className="rounded-md border border-red-400/30 bg-red-950/40 px-3 py-2 text-xs text-red-200">
              {error}
            </p>
          )}

          {incomingCalls.map((call) => (
            <div
              key={call.callId}
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-200/20 bg-amber-950/20 px-3 py-3"
              data-testid="incoming-group-call"
            >
              <div>
                <p className="text-sm font-medium text-stone-100">
                  {call.hostName} mengundang Anda ke panggilan grup
                </p>
                <p className="mt-1 text-xs text-stone-400">
                  {call.mode === 'video' ? 'Video' : 'Suara'} ·{' '}
                  {call.acceptedUids.length}/{GROUP_CALL_MAX_PARTICIPANTS} peserta bergabung
                </p>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={
                    busy ||
                    (oneToOneCallActive && !isMatchingUpgradeInvitation(call)) ||
                    Boolean(activeGroupCall)
                  }
                  onClick={() => void acceptGroupCall(call)}
                  className="rounded-md bg-amber-400 px-3 py-2 text-xs font-semibold text-stone-950 hover:bg-amber-300 disabled:opacity-50"
                >
                  {call.acceptedUids.includes(firebaseUser?.uid ?? '')
                    ? 'Gabung kembali'
                    : isMatchingUpgradeInvitation(call)
                      ? 'Pindah ke panggilan grup'
                      : 'Terima'}
                </button>
                <button
                  type="button"
                  disabled={busy || call.acceptedUids.includes(firebaseUser?.uid ?? '')}
                  onClick={() => void declineGroupCall(call)}
                  className="rounded-md border border-stone-600 px-3 py-2 text-xs text-stone-200 hover:bg-stone-800 disabled:opacity-50"
                >
                  Tolak
                </button>
              </div>
            </div>
          ))}

          {activeGroupCall ? (
            <div className="space-y-4" data-testid="livekit-group-call-active">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-stone-100">
                    {activeGroupCall.hostName} · {activeGroupCall.mode === 'video' ? 'Video' : 'Suara'}
                  </h3>
                  <p className="mt-1 text-xs text-stone-400">
                    LiveKit SFU · E2EE · {meetingState} · {formatDuration(elapsedSeconds)}
                  </p>
                  {activeGroupCall.sourcePeerUid &&
                    !activeGroupCall.joinedUids.includes(activeGroupCall.sourcePeerUid) && (
                      <p className="mt-1 text-xs text-amber-200">
                        Menunggu lawan bicara 1:1 bergabung sebelum panggilan lama ditutup.
                      </p>
                    )}
                </div>
                <span className="text-xs text-stone-300">
                  {displayedParticipants.length + 1}/{GROUP_CALL_MAX_PARTICIPANTS} peserta
                </span>
              </div>

              {activeGroupCall.hostUid === firebaseUser?.uid &&
                remainingActiveInviteSlots > 0 &&
                activeCallInviteContacts.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowAddParticipants((shown) => !shown);
                      setAddParticipantUids([]);
                      setError(null);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md border border-amber-300/40 bg-amber-400/10 px-3 py-2 text-xs font-semibold text-amber-100 hover:bg-amber-400/20"
                  >
                    <UserPlus className="h-4 w-4" aria-hidden="true" />
                    Tambah peserta
                  </button>
                )}

              {showAddParticipants && activeGroupCall.hostUid === firebaseUser?.uid && (
                <div className="space-y-3 rounded-lg border border-amber-200/20 bg-stone-900/70 p-3">
                  <div>
                    <p className="text-sm font-semibold text-stone-100">Undang ke panggilan aktif</p>
                    <p className="mt-1 text-xs text-stone-400">
                      Pilih hingga {remainingActiveInviteSlots} kontak. Maksimal {GROUP_CALL_MAX_PARTICIPANTS} peserta termasuk kamu.
                    </p>
                  </div>
                  <div className="max-h-44 divide-y divide-stone-800 overflow-y-auto rounded-md border border-stone-800">
                    {activeCallInviteContacts.map((contact) => (
                      <label
                        key={contact.contactUid}
                        className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-stone-800/70"
                      >
                        <input
                          type="checkbox"
                          checked={addParticipantUids.includes(contact.contactUid)}
                          disabled={
                            !addParticipantUids.includes(contact.contactUid) &&
                            addParticipantUids.length >= remainingActiveInviteSlots
                          }
                          onChange={(event) => {
                            setAddParticipantUids((current) =>
                              event.target.checked
                                ? [...current, contact.contactUid]
                                : current.filter((uid) => uid !== contact.contactUid)
                            );
                          }}
                          className="accent-amber-400"
                        />
                        <span className="min-w-0">
                          <span className="block truncate text-xs font-medium text-stone-100">
                            {contact.contactName || contact.profileName}
                          </span>
                          <span className="block truncate text-[11px] text-stone-400">
                            {contact.phoneNumber}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      disabled={addingParticipant}
                      onClick={() => {
                        setShowAddParticipants(false);
                        setAddParticipantUids([]);
                      }}
                      className="rounded-md border border-stone-700 px-3 py-2 text-xs text-stone-200 hover:bg-stone-800 disabled:opacity-50"
                    >
                      Batal
                    </button>
                    <button
                      type="button"
                      disabled={addingParticipant || addParticipantUids.length === 0}
                      onClick={() => void addParticipantsToActiveCall()}
                      className="rounded-md bg-amber-400 px-3 py-2 text-xs font-semibold text-stone-950 hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {addingParticipant
                        ? 'Mengirim undangan...'
                        : `Undang${addParticipantUids.length ? ` (${addParticipantUids.length})` : ''}`}
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <ParticipantTile
                  name={displayName || firebaseUser?.displayName || 'Anda'}
                  videoStream={cameraOn ? localVideoStream : null}
                  screenShareStream={localScreenShareStream}
                  audioTrack={null}
                  local
                />
                {displayedParticipants.map((participant) => (
                  <ParticipantTile
                    key={participant.id}
                    name={participant.name}
                    videoStream={participant.videoStream}
                    screenShareStream={participant.screenShareStream}
                    audioTrack={participant.audioTrack}
                  />
                ))}
              </div>

              <div className="flex flex-wrap justify-end gap-2 border-t border-amber-200/10 pt-4">
                {audioPlaybackBlocked && (
                  <button
                    type="button"
                    onClick={() => {
                      const room = liveKitRoomRef.current;
                      if (!room) return;
                      void room.startAudio().then(
                        () => setAudioPlaybackBlocked(false),
                        (playbackError: unknown) => {
                          setAudioPlaybackBlocked(true);
                          setError(
                            getErrorMessage(
                              playbackError,
                              'Browser menolak pemutaran audio. Ketuk tombol ini lagi setelah mengizinkan suara.'
                            )
                          );
                        }
                      );
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-300 px-3 py-2 text-xs font-semibold text-stone-950 hover:bg-amber-200"
                  >
                    Aktifkan suara lawan bicara
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void toggleMicrophone()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-stone-700 bg-stone-800 px-3 py-2 text-xs text-stone-100 hover:bg-stone-700"
                >
                  {microphoneOn ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
                  {microphoneOn ? 'Bisukan' : 'Nyalakan mikrofon'}
                </button>
                <button
                  type="button"
                  aria-pressed={screenSharing}
                  disabled={!canShareScreen || screenShareBusy}
                  title={
                    canShareScreen
                      ? 'Bagikan layar; konten tetap dienkripsi end-to-end'
                      : 'Berbagi layar tidak tersedia di browser atau perangkat ini'
                  }
                  onClick={() => void toggleScreenShare()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-stone-700 bg-stone-800 px-3 py-2 text-xs text-stone-100 hover:bg-stone-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Monitor className="h-4 w-4" aria-hidden="true" />
                  {screenShareBusy
                    ? 'Memulai berbagi layar...'
                    : screenSharing
                      ? 'Berhenti berbagi layar'
                      : 'Bagikan layar'}
                </button>
                {activeGroupCall.mode === 'video' && (
                  <>
                    <button
                      type="button"
                      onClick={() => void toggleCamera()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-stone-700 bg-stone-800 px-3 py-2 text-xs text-stone-100 hover:bg-stone-700"
                    >
                      {cameraOn ? <VideoOff className="h-4 w-4" /> : <Video className="h-4 w-4" />}
                      {cameraOn ? 'Matikan kamera' : 'Nyalakan kamera'}
                    </button>
                    <button
                      type="button"
                      disabled={!cameraOn || cameraSwitching}
                      onClick={() => void rotateCamera()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-stone-700 bg-stone-800 px-3 py-2 text-xs text-stone-100 hover:bg-stone-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw className={`h-4 w-4 ${cameraSwitching ? 'animate-spin' : ''}`} />
                      {cameraSwitching ? 'Mengganti kamera...' : 'Ganti kamera'}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => void finishCurrentCall(activeGroupCall.hostUid === firebaseUser?.uid).catch(() => undefined)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-2 text-xs font-semibold text-white hover:bg-red-700"
                >
                  <PhoneOff className="h-4 w-4" />
                  {activeGroupCall.hostUid === firebaseUser?.uid ? 'Akhiri untuk semua' : 'Keluar'}
                </button>
              </div>
            </div>
          ) : oneToOneCall && !showOneToOneUpgradeSetup ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-200/20 bg-amber-950/20 px-3 py-3">
              <div>
                <h3 className="text-sm font-semibold text-stone-100">Panggilan 1:1 sedang berjalan</h3>
                <p className="mt-1 text-xs text-stone-400">
                  Kamu bisa mengundang kontak sambil tetap melanjutkan panggilan ini.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedUids([]);
                  setShowOneToOneUpgradeSetup(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-md bg-amber-400 px-3 py-2 text-xs font-semibold text-stone-950 hover:bg-amber-300"
              >
                <UserPlus className="h-4 w-4" aria-hidden="true" />
                Tambahkan peserta
              </button>
            </div>
          ) : oneToOneCallActive && !oneToOneCall ? (
            <p className="rounded-md border border-amber-200/20 bg-amber-950/20 px-3 py-3 text-xs text-amber-100">
              Tunggu sampai panggilan 1:1 tersambung sebelum menambahkan peserta.
            </p>
          ) : shouldShowSetup ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                <h3 className="text-sm font-semibold text-stone-100">
                  {oneToOneCall ? 'Tambahkan kontak ke panggilan ini' : 'Buat panggilan grup'}
                </h3>
                <p className="mt-1 text-xs text-stone-400">
                  {oneToOneCall
                    ? 'Panggilan tetap berjalan sambil menunggu lawan bicara pindah ke ruang grup. Pilih hingga enam kontak tambahan.'
                    : groupCallSetup
                      ? 'Anggota grup yang tersimpan sebagai kontak sudah dipilih. Kamu bisa menambah atau menghapus peserta sebelum mengundang.'
                      : 'Pilih kontak tersimpan untuk diundang. Maksimal tujuh undangan selain Anda.'}
                </p>
                </div>
                {oneToOneCall && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowOneToOneUpgradeSetup(false);
                      setSelectedUids([]);
                    }}
                    className="rounded-md border border-stone-700 px-3 py-1.5 text-xs text-stone-200 hover:bg-stone-800"
                  >
                    Batal
                  </button>
                )}
              </div>

              {oneToOneCall ? (
                <p className="text-xs text-stone-300">
                  Jenis panggilan dipertahankan: {oneToOneCall.mode === 'video' ? 'video' : 'suara'}.
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {(['video', 'audio'] as const).map((callMode) => (
                    <button
                      key={callMode}
                      type="button"
                      aria-pressed={mode === callMode}
                      onClick={() => setMode(callMode)}
                      className={`rounded-md border px-3 py-2 text-xs ${
                        mode === callMode
                          ? 'border-amber-300 bg-amber-400 text-stone-950'
                          : 'border-stone-700 bg-stone-900 text-stone-200'
                      }`}
                    >
                      {callMode === 'video' ? 'Video Call' : 'Panggilan Suara'}
                    </button>
                  ))}
                </div>
              )}

              <div className="max-h-56 divide-y divide-stone-800 overflow-y-auto rounded-md border border-stone-800">
                {selectableContacts.length === 0 ? (
                  <p className="px-3 py-4 text-xs text-stone-400">Belum ada kontak tersimpan yang dapat diundang.</p>
                ) : (
                  selectableContacts.map((contact) => {
                    const selected = selectedUids.includes(contact.contactUid);
                    return (
                      <label
                        key={contact.contactUid}
                        className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-stone-900"
                      >
                        <input
                          type="checkbox"
                          checked={selected}
                          disabled={!selected && selectedUids.length >= maximumSelectedContacts}
                          onChange={(event) => {
                            setSelectedUids((current) =>
                              event.target.checked
                                ? [...current, contact.contactUid]
                                : current.filter((uid) => uid !== contact.contactUid)
                            );
                          }}
                          className="accent-amber-400"
                        />
                        <span className="min-w-0">
                          <span className="block truncate text-xs font-medium text-stone-100">
                            {contact.contactName || contact.profileName}
                          </span>
                          <span className="block truncate text-[11px] text-stone-400">
                            {contact.phoneNumber}
                          </span>
                        </span>
                      </label>
                    );
                  })
                )}
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-stone-400">
                  {selectedUids.length + (oneToOneCall ? 2 : 1)}/{GROUP_CALL_MAX_PARTICIPANTS} peserta dipilih
                </span>
                <button
                  type="button"
                  disabled={
                    busy ||
                    !firebaseUser ||
                    (oneToOneCallActive && !oneToOneCall) ||
                    selectedUids.length === 0 ||
                    selectedUids.length > maximumSelectedContacts
                  }
                  onClick={() => void startGroupCall(mode)}
                  className="rounded-md bg-amber-400 px-4 py-2 text-xs font-semibold text-stone-950 hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy
                    ? 'Menyiapkan panggilan...'
                    : oneToOneCall
                      ? 'Tambahkan kontak'
                      : 'Mulai dan undang'}
                </button>
              </div>
              {oneToOneCallActive && !oneToOneCall && (
                <p className="text-xs text-amber-200">
                  Panggilan 1:1 belum tersambung atau identitas lawan bicara belum tersedia.
                  Tunggu sampai tersambung sebelum menambahkan kontak.
                </p>
              )}
            </div>
          ) : null}
      </div>
    </section>
  );
}
