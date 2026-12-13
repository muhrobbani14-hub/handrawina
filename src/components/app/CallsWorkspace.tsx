import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Camera,
  Lock,
  Minimize2,
  Mic,
  MicOff,
  MonitorUp,
  Phone,
  PhoneCall,
  PhoneIncoming,
  PhoneOff,
  PhoneOutgoing,
  RefreshCw,
  Trash2,
  Users,
  Video,
  VideoOff,
  Volume2,
  X,
} from 'lucide-react';
import type { AppSettings, CallRecord, Conversation } from '../../types/handrawina';
import type { SavedContactRecord } from '../../utils/phoneAuthAndContacts';
import type { RemoteTrack } from 'livekit-client';
import { formatDuration } from '../../utils/handrawinaState';
import {
  setNativeCallAudioRoute,
  supportsNativeCallAudioRouting,
  type CallAudioRoute,
} from '../../services/callAudioRouting';
import { LiveKitGroupCallPanel } from './LiveKitGroupCallPanel';

export interface ActiveCallSession {
  roomCode: string;
  conversation: Conversation;
  mode: 'audio' | 'video';
  videoEnabled?: boolean;
  videoUpgradeStatus?: 'none' | 'requested' | 'accepted' | 'declined';
  videoUpgradeRequestedByUid?: string;
  topology: CallRecord['topology'];
  participants: string[];
  peerUid?: string;
  direction?: 'outgoing' | 'incoming';
}

interface CallsWorkspaceProps {
  callRecords: CallRecord[];
  activeCall: ActiveCallSession | null;
  onEndCall: (durationSec: number) => Promise<void>;
  onCallAgain: (record: CallRecord) => void;
  onDeleteCall: (callId: string) => Promise<void>;
  onClearCallHistory: () => Promise<void>;
  callConnected: boolean;
  groupCallActive: boolean;
  remoteStream?: MediaStream | null;
  remoteAudioTrack?: RemoteTrack | null;
  audioPlaybackBlocked?: boolean;
  webrtcStatus?: string | null;
  identityKeyLinked: boolean;
  onLocalStreamReady: (stream: MediaStream) => void;
  onCallSetupError: (message: string) => void;
  onEnableAudioPlayback: () => Promise<void>;
  onReplaceVideoTrack?: (track: MediaStreamTrack | null) => Promise<void> | void;
  onRequestVideoUpgrade: (roomCode: string) => Promise<void>;
  onRespondToVideoUpgrade: (roomCode: string, accepted: boolean) => Promise<void>;
  onOneToOneCallUpgradeComplete: () => Promise<void>;
  onGroupCallEnded: (call: Omit<CallRecord, 'id' | 'startedAt'>) => Promise<void>;
  contacts: SavedContactRecord[];
  firebaseUser: User | null;
  displayName: string;
  defaultVideoQuality: AppSettings['defaultVideoQuality'];
  lowDataCalls: boolean;
  onGroupCallActiveChange: (active: boolean) => void;
  callOverlay: boolean;
  onMinimizeCall: () => void;
  groupCallSetup?: {
    conversationId: string;
    conversationName: string;
    memberUids: string[];
    mode: 'audio' | 'video';
  } | null;
  onGroupCallSetupStarted?: () => void;
}

export function CallsWorkspace({
  callRecords,
  activeCall,
  onEndCall,
  onCallAgain,
  onDeleteCall,
  onClearCallHistory,
  callConnected,
  groupCallActive,
  remoteStream = null,
  remoteAudioTrack = null,
  audioPlaybackBlocked = false,
  webrtcStatus = null,
  identityKeyLinked,
  onLocalStreamReady,
  onCallSetupError,
  onEnableAudioPlayback,
  onReplaceVideoTrack,
  onRequestVideoUpgrade,
  onRespondToVideoUpgrade,
  onOneToOneCallUpgradeComplete,
  onGroupCallEnded,
  contacts,
  firebaseUser,
  displayName,
  defaultVideoQuality,
  lowDataCalls,
  onGroupCallActiveChange,
  callOverlay,
  onMinimizeCall,
  groupCallSetup = null,
  onGroupCallSetupStarted,
}: CallsWorkspaceProps) {
  const [muted, setMuted] = useState(false);
  const [callHistoryFilter, setCallHistoryFilter] = useState<'all' | 'missed'>('all');
  const [deletingCallId, setDeletingCallId] = useState<string | null>(null);
  const [clearingCallHistory, setClearingCallHistory] = useState(false);
  const [callHistoryError, setCallHistoryError] = useState<string | null>(null);
  const visibleCallRecords = useMemo(
    () => callRecords.filter((record) => {
      if (callHistoryFilter === 'all') return true;
      const outcome = record.outcome ?? (record.durationSec > 0 ? 'completed' : 'missed');
      return outcome === 'missed';
    }),
    [callHistoryFilter, callRecords]
  );
  const [cameraOn, setCameraOn] = useState(true);
  const [cameraSwitching, setCameraSwitching] = useState(false);
  const [videoUpgradeBusy, setVideoUpgradeBusy] = useState(false);
  const [callAudioRoute, setCallAudioRoute] = useState<CallAudioRoute>('earpiece');
  const [audioRouteBusy, setAudioRouteBusy] = useState(false);
  const [screenSharing, setScreenSharing] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [remoteAudioBlocked, setRemoteAudioBlocked] = useState(false);
  const [remoteAudioPlaybackState, setRemoteAudioPlaybackState] = useState<
    'no-track' | 'waiting' | 'playing' | 'blocked' | 'error'
  >('no-track');
  const [remoteAudioTrackInfo, setRemoteAudioTrackInfo] = useState<{
    enabled: boolean;
    muted: boolean;
    readyState: MediaStreamTrackState;
  } | null>(null);
  const nativeAudioRouteRoomRef = useRef<string | null>(null);
  const oneToOneCallContext = useMemo(
    () =>
      activeCall && callConnected && activeCall.peerUid
        ? {
            roomCode: activeCall.roomCode,
            peerUid: activeCall.peerUid,
            mode: activeCall.mode,
          }
        : null,
    [activeCall?.mode, activeCall?.peerUid, activeCall?.roomCode, callConnected]
  );

  // Real browser camera/screen media state
  const [hasLiveVideoTrack, setHasLiveVideoTrack] = useState(false);
  const [mediaNotice, setMediaNotice] = useState<string | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const onLocalStreamReadyRef = useRef(onLocalStreamReady);
  onLocalStreamReadyRef.current = onLocalStreamReady;
  const onReplaceVideoTrackRef = useRef(onReplaceVideoTrack);
  onReplaceVideoTrackRef.current = onReplaceVideoTrack;
  const onCallSetupErrorRef = useRef(onCallSetupError);
  onCallSetupErrorRef.current = onCallSetupError;
  const remoteAudioStream = useMemo(() => {
    return remoteAudioTrack ? new MediaStream([remoteAudioTrack.mediaStreamTrack]) : null;
  }, [remoteAudioTrack]);
  const remoteVideoStream = useMemo(() => {
    const tracks = remoteStream?.getVideoTracks() ?? [];
    return tracks.length > 0 ? new MediaStream(tracks) : null;
  }, [remoteStream]);
  const activeCallUsesVideo = Boolean(activeCall && (activeCall.mode === 'video' || activeCall.videoEnabled));
  const nativeAudioRoutingAvailable = supportsNativeCallAudioRouting();

  useEffect(() => {
    if (!activeCall) {
      setCallAudioRoute('earpiece');
      if (nativeAudioRouteRoomRef.current && nativeAudioRoutingAvailable) {
        nativeAudioRouteRoomRef.current = null;
        void setNativeCallAudioRoute('speaker').catch((error: unknown) => {
          console.warn('Could not restore default audio route after call:', error);
        });
      }
      return;
    }
    if (!callConnected || !nativeAudioRoutingAvailable) return;

    const preferredRoute: CallAudioRoute = activeCall.mode === 'video' ? 'speaker' : 'earpiece';
    void setNativeCallAudioRoute(preferredRoute)
      .then(() => {
        nativeAudioRouteRoomRef.current = activeCall.roomCode;
        setCallAudioRoute(preferredRoute);
      })
      .catch((error: unknown) => {
        setMediaNotice(
          error instanceof Error
            ? `Tidak dapat mengatur keluaran audio: ${error.message}`
            : 'Tidak dapat mengatur keluaran audio.'
        );
      });
  }, [activeCall?.roomCode, activeCall?.mode, callConnected, nativeAudioRoutingAvailable]);

  const playRemoteAudio = useCallback(async (unlockRoomAudio = false) => {
    const audioElement = remoteAudioRef.current;
    if (!audioElement) return;

    try {
      const startRoomAudio = unlockRoomAudio ? onEnableAudioPlayback() : Promise.resolve();
      const playElement = audioElement.play();
      await Promise.all([startRoomAudio, playElement]);
      setRemoteAudioBlocked(false);
      setRemoteAudioPlaybackState('playing');
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'name' in error &&
        error.name === 'NotAllowedError'
      ) {
        setRemoteAudioBlocked(true);
        setRemoteAudioPlaybackState('blocked');
        return;
      }
      console.error('Failed to play remote call audio:', error);
      setRemoteAudioPlaybackState('error');
      setMediaNotice(
        error instanceof Error
          ? `Audio peserta gagal diputar: ${error.message}`
          : 'Audio peserta gagal diputar oleh browser.'
      );
    }
  }, [onEnableAudioPlayback]);


  const stopAllMediaStreams = () => {
    cameraStreamRef.current?.getTracks().forEach((t) => t.stop());
    cameraStreamRef.current = null;
    screenStreamRef.current?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    screenStreamRef.current = null;
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    setHasLiveVideoTrack(false);
    setScreenSharing(false);
  };

  const enableVideoForCurrentCall = useCallback(async () => {
    if (!activeCall || activeCall.mode !== 'audio') return;
    if (cameraStreamRef.current?.getVideoTracks().some((track) => track.readyState === 'live')) {
      setCameraOn(true);
      return;
    }
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Kamera memerlukan browser yang mendukung WebRTC melalui koneksi HTTPS.');
    }
    const videoHeight = lowDataCalls ? 360 : Number.parseInt(defaultVideoQuality, 10);
    const videoStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        width: { ideal: Math.round((videoHeight * 16) / 9) },
        height: { ideal: videoHeight },
        frameRate: { ideal: lowDataCalls ? 20 : 30, max: lowDataCalls ? 20 : 30 },
        facingMode: 'user',
      },
    });
    const videoTrack = videoStream.getVideoTracks()[0];
    if (!videoTrack) {
      videoStream.getTracks().forEach((track) => track.stop());
      throw new Error('Kamera tidak mengirim track video.');
    }
    try {
      if (!onReplaceVideoTrackRef.current) {
        throw new Error('Koneksi video panggilan belum siap.');
      }
      await onReplaceVideoTrackRef.current(videoTrack);
    } catch (error) {
      videoStream.getTracks().forEach((track) => track.stop());
      throw error;
    }

    const audioTracks = cameraStreamRef.current?.getAudioTracks() ?? [];
    const combinedStream = new MediaStream([...audioTracks, videoTrack]);
    cameraStreamRef.current = combinedStream;
    if (localVideoRef.current) localVideoRef.current.srcObject = combinedStream;
    setHasLiveVideoTrack(true);
    setCameraOn(true);
    setMediaNotice(null);
  }, [activeCall?.mode, activeCall?.roomCode, defaultVideoQuality, lowDataCalls]);

  // Manage call timer and real WebRTC getUserMedia capture
  useEffect(() => {
    if (!activeCall) {
      stopAllMediaStreams();
      setElapsedSec(0);
      setMuted(false);
      setCameraOn(true);
      setMediaNotice(null);
      return;
    }

    let cancelled = false;
    const isVideoMode = activeCall.mode === 'video';
    setCameraOn(isVideoMode);
    setMediaNotice(null);

    async function initLocalMedia() {
      if (!window.isSecureContext) {
        if (!cancelled) {
          onCallSetupErrorRef.current(
            'Panggilan memerlukan koneksi aman. Gunakan localhost atau buka aplikasi melalui HTTPS.'
          );
        }
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        if (!cancelled) {
          onCallSetupErrorRef.current(
            'Akses mikrofon/kamera tidak tersedia. Gunakan localhost atau HTTPS pada browser yang mendukung WebRTC.'
          );
        }
        return;
      }

      try {
        const videoHeight = lowDataCalls ? 360 : Number.parseInt(defaultVideoQuality, 10);
        const videoWidth = Math.round((videoHeight * 16) / 9);
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: isVideoMode
            ? {
                width: { ideal: videoWidth },
                height: { ideal: videoHeight },
                frameRate: { ideal: lowDataCalls ? 20 : 30, max: lowDataCalls ? 20 : 30 },
                facingMode: 'user',
              }
            : false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        cameraStreamRef.current = stream;
        const hasVideo = stream.getVideoTracks().length > 0;
        setHasLiveVideoTrack(hasVideo);
        if (localVideoRef.current && hasVideo) {
          localVideoRef.current.srcObject = stream;
        }
        onLocalStreamReadyRef.current(stream);
      } catch (error) {
        if (!cancelled) {
          const errorName =
            error && typeof error === 'object' && 'name' in error
              ? String(error.name)
              : '';
          const message =
            errorName === 'NotAllowedError' || errorName === 'PermissionDeniedError'
              ? 'Izin mikrofon/kamera ditolak. Izinkan akses perangkat lalu mulai panggilan lagi.'
              : errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError'
              ? isVideoMode
                ? 'Mikrofon atau kamera tidak ditemukan. Sambungkan perangkat lalu coba lagi.'
                : 'Mikrofon tidak ditemukan. Sambungkan mikrofon lalu coba lagi.'
              : 'Tidak dapat membuka mikrofon/kamera. Periksa perangkat dan izin browser.';
          onCallSetupErrorRef.current(message);
        }
      }
    }

    initLocalMedia();

    return () => {
      cancelled = true;
      stopAllMediaStreams();
    };
  }, [activeCall?.roomCode, activeCall?.mode]);

  const videoUpgradeAttemptedRoomRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeCall) {
      videoUpgradeAttemptedRoomRef.current = null;
      return;
    }
    if (
      activeCall.mode !== 'audio' ||
      activeCall.videoUpgradeStatus !== 'accepted' ||
      videoUpgradeAttemptedRoomRef.current === activeCall.roomCode
    ) {
      return;
    }
    videoUpgradeAttemptedRoomRef.current = activeCall.roomCode;
    void enableVideoForCurrentCall().catch((error: unknown) => {
      setMediaNotice(
        error instanceof Error
          ? `Permintaan video diterima, tetapi kamera gagal dinyalakan: ${error.message}`
          : 'Permintaan video diterima, tetapi kamera gagal dinyalakan.'
      );
    });
  }, [activeCall?.mode, activeCall?.roomCode, activeCall?.videoUpgradeStatus, enableVideoForCurrentCall]);

  useEffect(() => {
    if (!activeCall || !callConnected) {
      setElapsedSec(0);
      return;
    }

    const timer = window.setInterval(() => {
      setElapsedSec((seconds) => seconds + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeCall?.roomCode, callConnected]);

  // Keep remote audio separate from video so mobile browsers can unlock playback.
  useEffect(() => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteVideoStream;
    }
  }, [remoteVideoStream, activeCall?.participants.length]);

  useEffect(() => {
    const audioElement = remoteAudioRef.current;
    if (!audioElement) return;

    setRemoteAudioBlocked(false);
    if (!remoteAudioStream) {
      setRemoteAudioPlaybackState('no-track');
      return;
    }

    setRemoteAudioPlaybackState('waiting');
    remoteAudioTrack?.attach(audioElement);
    const handlePlaying = () => {
      setRemoteAudioPlaybackState('playing');
      setRemoteAudioBlocked(false);
    };
    const handleWaiting = () => setRemoteAudioPlaybackState('waiting');
    const handleError = () => setRemoteAudioPlaybackState('error');
    audioElement.addEventListener('playing', handlePlaying);
    audioElement.addEventListener('waiting', handleWaiting);
    audioElement.addEventListener('error', handleError);
    void playRemoteAudio();

    return () => {
      audioElement.removeEventListener('playing', handlePlaying);
      audioElement.removeEventListener('waiting', handleWaiting);
      audioElement.removeEventListener('error', handleError);
      remoteAudioTrack?.detach(audioElement);
      audioElement.pause();
    };
  }, [playRemoteAudio, remoteAudioStream, remoteAudioTrack]);

  useEffect(() => {
    const track = remoteAudioStream?.getAudioTracks()[0] ?? null;
    if (!track) {
      setRemoteAudioTrackInfo(null);
      return;
    }

    const updateTrackInfo = () => {
      setRemoteAudioTrackInfo({
        enabled: track.enabled,
        muted: track.muted,
        readyState: track.readyState,
      });
    };
    updateTrackInfo();
    track.addEventListener('mute', updateTrackInfo);
    track.addEventListener('unmute', updateTrackInfo);
    track.addEventListener('ended', updateTrackInfo);

    return () => {
      track.removeEventListener('mute', updateTrackInfo);
      track.removeEventListener('unmute', updateTrackInfo);
      track.removeEventListener('ended', updateTrackInfo);
    };
  }, [remoteAudioStream]);

  // Attach active stream to <video> element whenever cameraOn / screenSharing flips
  useEffect(() => {
    const activeStream = screenSharing ? screenStreamRef.current : cameraStreamRef.current;
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = cameraOn || screenSharing ? activeStream : null;
    }
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getAudioTracks().forEach((t) => {
        t.enabled = !muted;
      });
      cameraStreamRef.current.getVideoTracks().forEach((t) => {
        t.enabled = cameraOn;
      });
    }
  }, [muted, cameraOn, screenSharing, hasLiveVideoTrack]);

  const handleToggleScreenShare = async () => {
    if (screenSharing) {
      const camTrack = cameraStreamRef.current?.getVideoTracks()[0] ?? null;
      let restoreError: unknown = null;
      try {
        await onReplaceVideoTrack?.(camTrack);
      } catch (error) {
        restoreError = error;
      } finally {
        screenStreamRef.current?.getTracks().forEach((track) => {
          track.onended = null;
          track.stop();
        });
        screenStreamRef.current = null;
        setScreenSharing(false);
      }
      setMediaNotice(
        restoreError
          ? `Berbagi layar dihentikan, tetapi kamera belum pulih: ${restoreError instanceof Error ? restoreError.message : 'gagal mengganti track video.'}`
          : null
      );
      return;
    }

    if (!navigator.mediaDevices?.getDisplayMedia) {
      setMediaNotice('Berbagi layar tidak didukung di browser ini.');
      return;
    }

    let displayStream: MediaStream | null = null;
    try {
      const activeDisplayStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      displayStream = activeDisplayStream;
      const [track] = activeDisplayStream.getVideoTracks();
      if (!track) throw new Error('Video layar tidak tersedia.');
      await onReplaceVideoTrack?.(track);
      screenStreamRef.current = activeDisplayStream;
      setScreenSharing(true);
      setMediaNotice('Berbagi layar aktif.');
      track.onended = () => {
        const camTrack = cameraStreamRef.current?.getVideoTracks()[0] ?? null;
        void (async () => {
          try {
            await onReplaceVideoTrack?.(camTrack);
            setMediaNotice(null);
          } catch (error) {
            setMediaNotice(error instanceof Error ? `Gagal mengembalikan kamera: ${error.message}` : 'Gagal mengembalikan kamera.');
          } finally {
            screenStreamRef.current = null;
            setScreenSharing(false);
            activeDisplayStream.getTracks().forEach((displayTrack) => displayTrack.stop());
          }
        })();
      };
    } catch (error) {
      screenStreamRef.current = null;
      setScreenSharing(false);
      setMediaNotice(
        error instanceof Error && error.name !== 'NotAllowedError'
          ? `Gagal memulai berbagi layar: ${error.message}`
          : 'Berbagi layar dibatalkan oleh pengguna.'
      );
      // If publishing failed, ensure the browser capture indicator is closed.
      displayStream?.getTracks().forEach((track) => track.stop());
    }
  };

  const handleRotateCamera = async () => {
    const currentStream = cameraStreamRef.current;
    const currentTrack = currentStream?.getVideoTracks()[0];
    if (!currentTrack || !cameraOn || screenSharing || cameraSwitching) return;

    setCameraSwitching(true);
    setMediaNotice(null);
    let nextStream: MediaStream | null = null;
    try {
      const cameras = (await navigator.mediaDevices.enumerateDevices()).filter(
        (device) => device.kind === 'videoinput'
      );
      const currentSettings = currentTrack.getSettings();
      const currentDeviceId = currentSettings.deviceId;
      const currentIndex = cameras.findIndex((device) => device.deviceId === currentDeviceId);
      const oppositeFacingMode =
        currentSettings.facingMode === 'user'
          ? 'environment'
          : currentSettings.facingMode === 'environment'
            ? 'user'
            : null;

      if (cameras.length < 2 && !oppositeFacingMode) {
        setMediaNotice(
          cameras.length === 0
            ? 'Tidak ada kamera lain yang tersedia.'
            : 'Perangkat ini hanya memiliki satu kamera.'
        );
        return;
      }

      const nextCamera =
        currentIndex >= 0 && cameras.length > 1
          ? cameras[(currentIndex + 1) % cameras.length]
          : !oppositeFacingMode && cameras.length > 1
            ? cameras[0]
            : null;
      if (!nextCamera && !oppositeFacingMode) throw new Error('Kamera berikutnya tidak ditemukan.');

      nextStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          ...(nextCamera
            ? { deviceId: { exact: nextCamera.deviceId } }
            : { facingMode: { ideal: oppositeFacingMode ?? undefined } }),
          width: { ideal: Math.round(((lowDataCalls ? 360 : Number.parseInt(defaultVideoQuality, 10)) * 16) / 9) },
          height: { ideal: lowDataCalls ? 360 : Number.parseInt(defaultVideoQuality, 10) },
          frameRate: { ideal: lowDataCalls ? 20 : 30, max: lowDataCalls ? 20 : 30 },
        },
      });
      const nextTrack = nextStream.getVideoTracks()[0];
      if (!nextTrack) throw new Error('Kamera baru tidak mengirim video.');

      const updatedStream = new MediaStream([
        ...currentStream.getAudioTracks(),
        nextTrack,
      ]);
      await onReplaceVideoTrack?.(nextTrack);
      currentTrack.stop();
      cameraStreamRef.current = updatedStream;
      if (localVideoRef.current) localVideoRef.current.srcObject = updatedStream;
      setHasLiveVideoTrack(true);
      nextStream = null;
    } catch (error) {
      nextStream?.getTracks().forEach((track) => track.stop());
      setMediaNotice(
        error instanceof Error ? `Gagal mengganti kamera: ${error.message}` : 'Gagal mengganti kamera.'
      );
    } finally {
      setCameraSwitching(false);
    }
  };

  const handleToggleCamera = async () => {
    if (cameraStreamRef.current?.getVideoTracks().some((track) => track.readyState === 'live')) {
      setCameraOn((current) => !current);
      return;
    }
    try {
      await enableVideoForCurrentCall();
    } catch (error) {
      setMediaNotice(
        error instanceof Error
          ? `Tidak dapat menyalakan kamera: ${error.message}`
          : 'Tidak dapat menyalakan kamera.'
      );
    }
  };

  const handleRequestVideoUpgrade = async () => {
    if (!activeCall || videoUpgradeBusy) return;
    setVideoUpgradeBusy(true);
    setMediaNotice(null);
    try {
      await onRequestVideoUpgrade(activeCall.roomCode);
    } catch (error) {
      setMediaNotice(
        error instanceof Error
          ? `Gagal meminta beralih ke video: ${error.message}`
          : 'Gagal meminta beralih ke video.'
      );
    } finally {
      setVideoUpgradeBusy(false);
    }
  };

  const handleRespondToVideoUpgrade = async (accepted: boolean) => {
    if (!activeCall || videoUpgradeBusy) return;
    setVideoUpgradeBusy(true);
    setMediaNotice(null);
    try {
      await onRespondToVideoUpgrade(activeCall.roomCode, accepted);
    } catch (error) {
      setMediaNotice(
        error instanceof Error
          ? `Gagal ${accepted ? 'menerima' : 'menolak'} permintaan video: ${error.message}`
          : `Gagal ${accepted ? 'menerima' : 'menolak'} permintaan video.`
      );
    } finally {
      setVideoUpgradeBusy(false);
    }
  };

  const handleToggleCallAudioRoute = async () => {
    if (audioRouteBusy) return;
    const nextRoute: CallAudioRoute = callAudioRoute === 'speaker' ? 'earpiece' : 'speaker';
    setAudioRouteBusy(true);
    setMediaNotice(null);
    try {
      await setNativeCallAudioRoute(nextRoute);
      setCallAudioRoute(nextRoute);
    } catch (error) {
      setMediaNotice(
        error instanceof Error
          ? `Gagal mengganti keluaran audio: ${error.message}`
          : 'Gagal mengganti keluaran audio.'
      );
    } finally {
      setAudioRouteBusy(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-stone-950/95 backdrop-blur-xl px-4 sm:px-8 py-5 sm:py-8 text-stone-100 rounded-2xl">
      <div className="max-w-5xl mx-auto space-y-8">
        {callOverlay && (
          <div className="sticky top-0 z-20 -mx-1 flex items-center justify-between gap-3 border-b border-amber-200/15 bg-stone-950/95 px-1 py-3 backdrop-blur-xl">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-amber-50">
                {activeCall?.conversation.name ??
                  (groupCallSetup?.conversationName
                    ? `Panggilan grup · ${groupCallSetup.conversationName}`
                    : 'Panggilan grup')}
              </p>
              <p className="text-xs text-stone-300">
                {activeCall && !callConnected
                  ? 'Menghubungkan panggilan…'
                  : activeCall || groupCallActive
                    ? 'Panggilan aktif'
                    : 'Pilih peserta untuk diundang'}
              </p>
            </div>
            <button
              type="button"
              onClick={onMinimizeCall}
              className="inline-flex shrink-0 items-center gap-2 rounded-lg border border-stone-600 px-3 py-2 text-xs font-medium text-stone-100 hover:bg-stone-800"
            >
              {activeCall || groupCallActive ? (
                <Minimize2 className="h-4 w-4" aria-hidden="true" />
              ) : (
                <X className="h-4 w-4" aria-hidden="true" />
              )}
              {activeCall || groupCallActive ? 'Minimalkan' : 'Tutup'}
            </button>
          </div>
        )}

        {!callOverlay && (
        <header className="pb-5 border-b border-amber-200/15 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-display font-bold text-amber-50">Riwayat Panggilan</h1>
            <p className="text-sm text-stone-300 mt-1">
              Panggilan suara dan video yang baru saja kamu lakukan.
            </p>
          </div>
        </header>
        )}

        <LiveKitGroupCallPanel
          contacts={contacts}
          firebaseUser={firebaseUser}
          displayName={displayName}
          defaultVideoQuality={defaultVideoQuality}
          lowDataCalls={lowDataCalls}
          identityKeyLinked={identityKeyLinked}
          oneToOneCallActive={Boolean(activeCall)}
          oneToOneCall={oneToOneCallContext}
          groupCallSetup={groupCallSetup}
          showIdleControls={callOverlay || Boolean(activeCall) || Boolean(groupCallSetup)}
          onGroupCallEnded={onGroupCallEnded}
          onActiveChange={onGroupCallActiveChange}
          onOneToOneCallUpgradeComplete={onOneToOneCallUpgradeComplete}
          onGroupCallSetupStarted={onGroupCallSetupStarted}
        />

        {/* Active LiveKit E2EE Video/Voice Call Stage */}
        {activeCall && (
          <section
            aria-label="Panggung panggilan LiveKit E2EE aktif"
            data-testid="active-call-stage"
            className="bg-stone-950/88 backdrop-blur-xl text-stone-100 rounded-lg border border-amber-300/25 overflow-hidden shadow-2xl"
          >
            <div className="px-5 py-3.5 border-b border-amber-200/15 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-sm font-semibold text-amber-50">
                    {activeCall.conversation.name}
                  </span>
                  <span
                    className="text-xs font-mono text-amber-300"
                    data-testid="active-call-room-code"
                  >
                    Ruang {activeCall.roomCode}
                  </span>
                </div>
                <div className="text-xs font-mono text-stone-400 mt-0.5 tabular-nums">
                  {activeCall.direction === 'incoming' ? 'Panggilan Masuk' : 'Panggilan Keluar'} ·{' '}
                  {activeCall.topology} · {formatDuration(elapsedSec)} ·{' '}
                  {activeCallUsesVideo
                    ? 'Video'
                    : 'Audio'}
                  {webrtcStatus ? ` · WebRTC: ${webrtcStatus}` : ''}
                </div>
              </div>
              <div className="flex items-center gap-3">
                <div className="hidden sm:flex items-center gap-1.5 text-xs text-stone-300">
                  <Lock className="w-3.5 h-3.5 text-amber-300" aria-hidden="true" />
                  <span>LiveKit E2EE</span>
                </div>
              </div>
            </div>

            {mediaNotice && (
              <div className="px-5 py-2 bg-stone-900/90 border-b border-amber-200/10 text-xs text-stone-300 flex items-center gap-2">
                <Camera className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />
                <span>{mediaNotice}</span>
              </div>
            )}

            <details className="mx-5 mt-3 rounded-md border border-amber-200/15 bg-stone-950/60 px-3 py-2 text-xs text-stone-300">
              <summary className="cursor-pointer font-medium text-amber-100">
                Diagnostik audio masuk
              </summary>
              <div className="mt-2 space-y-1 font-mono">
                <p>
                  Track:{' '}
                  {remoteAudioTrackInfo
                    ? `readyState=${remoteAudioTrackInfo.readyState}, enabled=${remoteAudioTrackInfo.enabled}, muted=${remoteAudioTrackInfo.muted}`
                    : 'belum diterima'}
                </p>
                <p>
                  Pemutaran:{' '}
                  {remoteAudioPlaybackState === 'no-track'
                    ? 'belum ada track audio'
                    : remoteAudioPlaybackState}
                </p>
              </div>
            </details>

            {/* Video / Participant Grid */}
            <div className="p-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {activeCall.participants.map((name, idx) => {
                const isLocal = idx === 0;
                const isFirstRemote = idx === 1;
                const showLiveVideoElement =
                  isLocal && ((hasLiveVideoTrack && cameraOn) || screenSharing);
                const showRemoteVideoElement =
                  isFirstRemote && Boolean(remoteVideoStream);

                return (
                  <div
                    key={`${name}-${idx}`}
                    className="relative aspect-video bg-stone-900/90 border border-amber-200/15 rounded-md overflow-hidden flex flex-col justify-between p-3.5"
                  >
                    {showLiveVideoElement && (
                      <video
                        ref={localVideoRef}
                        autoPlay
                        playsInline
                        muted
                        className="absolute inset-0 w-full h-full object-cover"
                      />
                    )}
                    {showRemoteVideoElement && (
                      <video
                        ref={remoteVideoRef}
                        autoPlay
                        playsInline
                        muted
                        className="absolute inset-0 w-full h-full object-cover"
                      />
                    )}

                    <div className="relative z-10 flex items-center justify-between text-[11px] font-mono text-stone-300">
                      <span className="bg-stone-950/75 px-1.5 py-0.5 rounded">
                        {isLocal ? (screenSharing ? 'Layar Anda' : 'Anda (Lokal)') : 'Peserta E2EE'}
                      </span>
                      <span className="bg-stone-950/75 px-1.5 py-0.5 rounded">
                        {isLocal ? (muted ? 'Mute' : 'Mikrofon aktif') : remoteStream ? 'Terhubung' : 'Menunggu media'}
                      </span>
                    </div>

                    {!showLiveVideoElement && !showRemoteVideoElement && (
                      <div className="relative z-10 flex items-center justify-center my-1">
                        <div className="w-12 h-12 rounded-lg bg-amber-400/20 border border-amber-300/35 text-amber-200 font-display font-bold flex items-center justify-center text-sm">
                          {name
                            .split(/\s+/)
                            .slice(0, 2)
                            .map((w) => w[0])
                            .join('')}
                        </div>
                      </div>
                    )}

                    <div className="relative z-10 flex items-center justify-between text-xs">
                      <span className="font-medium truncate bg-stone-950/75 px-1.5 py-0.5 rounded">
                        {name}
                      </span>
                      <span className="text-[11px] font-mono text-amber-300 bg-stone-950/75 px-1.5 py-0.5 rounded">
                        {isLocal && screenSharing
                          ? 'Layar HD'
                          : isLocal && !cameraOn
                          ? 'Kamera Mati'
                          : activeCallUsesVideo
                          ? 'Video'
                          : 'Audio'}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
            <audio ref={remoteAudioRef} autoPlay playsInline className="sr-only" />

            {/* Call Control Bar */}
            <div className="px-5 py-4 border-t border-amber-200/15 bg-stone-900/75 flex flex-wrap items-center justify-end gap-3">
              <div className="flex flex-wrap items-center gap-2">
                {(remoteAudioBlocked || audioPlaybackBlocked) && (
                  <button
                    type="button"
                    onClick={() => void playRemoteAudio(true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-amber-400 bg-amber-400 text-stone-950 cursor-pointer whitespace-nowrap"
                  >
                    <Volume2 className="w-4 h-4" aria-hidden="true" />
                    Aktifkan suara lawan bicara
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setMuted((m) => !m)}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                    muted
                      ? 'bg-amber-500 border-amber-400 text-stone-950 font-semibold'
                      : 'bg-stone-800 border-stone-700 text-stone-100 hover:bg-stone-700'
                  }`}
                >
                  {muted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  {muted ? 'Suara Dibisukan' : 'Bisukan'}
                </button>

                {callConnected && (
                  <button
                    type="button"
                    disabled={!nativeAudioRoutingAvailable || audioRouteBusy}
                    onClick={() => void handleToggleCallAudioRoute()}
                    title={
                      nativeAudioRoutingAvailable
                        ? undefined
                        : 'Speakerphone tersedia saat Handrawina dibuka sebagai aplikasi Android/iPhone.'
                    }
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-55 ${
                      callAudioRoute === 'speaker'
                        ? 'bg-amber-400 border-amber-300 text-stone-950 font-semibold'
                        : 'bg-stone-800 border-stone-700 text-stone-100 hover:bg-stone-700'
                    }`}
                  >
                    <Volume2 className="w-4 h-4" aria-hidden="true" />
                    {audioRouteBusy
                      ? 'Mengatur audio...'
                      : callAudioRoute === 'speaker'
                        ? 'Loudspeaker aktif'
                        : 'Aktifkan loudspeaker'}
                  </button>
                )}

                {activeCall.mode === 'audio' && !activeCall.videoEnabled && (
                  activeCall.videoUpgradeStatus === 'requested' &&
                  activeCall.videoUpgradeRequestedByUid !== firebaseUser?.uid ? (
                    <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-300/35 bg-amber-950/50 px-3 py-2">
                      <span className="text-xs text-amber-100">Kontak meminta beralih ke video.</span>
                      <button
                        type="button"
                        disabled={videoUpgradeBusy}
                        onClick={() => void handleRespondToVideoUpgrade(true)}
                        className="rounded-md bg-amber-300 px-3 py-1.5 text-xs font-semibold text-stone-950 disabled:opacity-50"
                      >
                        {videoUpgradeBusy ? 'Memproses...' : 'Terima video'}
                      </button>
                      <button
                        type="button"
                        disabled={videoUpgradeBusy}
                        onClick={() => void handleRespondToVideoUpgrade(false)}
                        className="rounded-md border border-stone-600 px-3 py-1.5 text-xs text-stone-100 disabled:opacity-50"
                      >
                        Tolak
                      </button>
                    </div>
                  ) : activeCall.videoUpgradeStatus === 'requested' ? (
                    <span className="rounded-md border border-amber-300/20 px-3 py-2 text-xs text-amber-100">
                      Menunggu jawaban untuk beralih ke video...
                    </span>
                  ) : callConnected ? (
                    <button
                      type="button"
                      disabled={videoUpgradeBusy}
                      onClick={() => void handleRequestVideoUpgrade()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-amber-300/40 bg-amber-300 px-3.5 py-2 text-xs font-semibold text-stone-950 disabled:cursor-wait disabled:opacity-50"
                    >
                      <Video className="h-4 w-4" aria-hidden="true" />
                      {videoUpgradeBusy ? 'Meminta...' : 'Beralih ke video'}
                    </button>
                  ) : null
                )}

                {activeCallUsesVideo && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleToggleCamera()}
                      className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                        !cameraOn
                          ? 'bg-stone-700 border-stone-600 text-stone-200'
                          : 'bg-stone-800 border-stone-700 text-stone-100 hover:bg-stone-700'
                      }`}
                    >
                      {cameraOn ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
                      {cameraOn ? 'Matikan Kamera' : 'Nyalakan Kamera'}
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleRotateCamera()}
                      disabled={!cameraOn || screenSharing || cameraSwitching}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-stone-700 bg-stone-800 text-stone-100 hover:bg-stone-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw className={`w-4 h-4 ${cameraSwitching ? 'animate-spin' : ''}`} aria-hidden="true" />
                      {cameraSwitching ? 'Mengganti kamera...' : 'Balik Kamera'}
                    </button>

                    <button
                      type="button"
                      onClick={handleToggleScreenShare}
                      className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                        screenSharing
                          ? 'bg-amber-400 border-amber-300 text-stone-950 font-semibold'
                          : 'bg-stone-800 border-stone-700 text-stone-100 hover:bg-stone-700'
                      }`}
                    >
                      <MonitorUp className="w-4 h-4" aria-hidden="true" />
                      {screenSharing ? 'Hentikan Layar' : 'Bagikan Layar'}
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => {
                    stopAllMediaStreams();
                    onEndCall(Math.max(1, elapsedSec));
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                >
                  <PhoneOff className="w-4 h-4" aria-hidden="true" />
                  Akhiri Panggilan
                </button>
              </div>
            </div>
          </section>
        )}

        {!callOverlay && <div className="bg-stone-950/70 backdrop-blur-xl border border-amber-200/15 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-amber-200/12 bg-stone-950/55">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-amber-50">Semua Panggilan</h2>
              <div className="flex items-center gap-2" role="group" aria-label="Filter riwayat panggilan">
                {([
                  ['all', 'Semua'],
                  ['missed', 'Terlewat'],
                ] as const).map(([filter, label]) => (
                  <button
                    key={filter}
                    type="button"
                    aria-pressed={callHistoryFilter === filter}
                    onClick={() => setCallHistoryFilter(filter)}
                    className={`rounded-full border px-3 py-1.5 text-xs transition-colors ${
                      callHistoryFilter === filter
                        ? 'border-amber-300 bg-amber-400/15 text-amber-100'
                        : 'border-stone-700 text-stone-300 hover:bg-stone-800'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {callRecords.length > 0 && (
                <button
                  type="button"
                  disabled={Boolean(deletingCallId) || clearingCallHistory}
                  onClick={() => {
                    if (!window.confirm(`Hapus semua ${callRecords.length} riwayat panggilan?`)) return;
                    setCallHistoryError(null);
                    setClearingCallHistory(true);
                    void onClearCallHistory()
                      .catch((error: unknown) => {
                        setCallHistoryError(
                          error instanceof Error
                            ? error.message
                            : 'Riwayat panggilan gagal dihapus.'
                        );
                      })
                      .finally(() => setClearingCallHistory(false));
                  }}
                  className="rounded-full border border-red-300/20 px-3 py-1.5 text-xs text-red-200 transition-colors hover:bg-red-400/10 disabled:cursor-wait disabled:opacity-50"
                >
                  {clearingCallHistory ? 'Menghapus…' : 'Hapus semua'}
                </button>
              )}
            </div>
          </div>
          <div className="overflow-x-auto">
            {callHistoryError && (
              <p role="alert" className="border-b border-red-400/20 bg-red-950/40 px-4 py-2 text-xs text-red-200">
                {callHistoryError}
              </p>
            )}
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-amber-200/12 text-stone-400">
                  <th className="py-3 px-4 font-medium">Lawan Bicara / Grup</th>
                  <th className="py-3 px-4 font-medium">Arah</th>
                  <th className="py-3 px-4 font-medium">Mode</th>
                  <th className="py-3 px-4 font-medium">Topologi WebRTC</th>
                  <th className="py-3 px-4 font-medium">Hasil</th>
                  <th className="py-3 px-4 font-medium">Waktu</th>
                  <th className="py-3 px-4 font-medium text-right">Aksi</th>
                  <th className="py-3 px-4 font-medium text-right">Durasi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-amber-200/10">
                {visibleCallRecords.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-12 text-center text-sm text-stone-400">
                      {callHistoryFilter === 'missed' && callRecords.length > 0
                        ? 'Tidak ada panggilan terlewat.'
                        : 'Belum ada riwayat panggilan.'}
                    </td>
                  </tr>
                ) : visibleCallRecords.map((rec) => (
                  <tr key={rec.id} className="hover:bg-stone-900/45 transition-colors">
                    <td className="py-3 px-4 font-medium text-stone-100 flex items-center gap-2">
                      {rec.participants.length > 2 ? (
                        <Users className="w-3.5 h-3.5 text-stone-400" aria-hidden="true" />
                      ) : (
                        <Phone className="w-3.5 h-3.5 text-stone-400" aria-hidden="true" />
                      )}
                      <span>{rec.peerName}</span>
                    </td>
                    <td className="py-3 px-4 text-stone-300">
                      <span className="inline-flex items-center gap-1">
                        {rec.direction === 'outgoing' ? (
                          <PhoneOutgoing
                            className="w-3.5 h-3.5 text-amber-300"
                            aria-hidden="true"
                          />
                        ) : (
                          <PhoneIncoming
                            className="w-3.5 h-3.5 text-stone-400"
                            aria-hidden="true"
                          />
                        )}
                        {rec.direction === 'outgoing' ? 'Keluar' : 'Masuk'}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-stone-300">
                      {rec.mode === 'video' ? 'Video HD' : 'Suara Opus'}
                    </td>
                    <td className="py-3 px-4 font-mono text-amber-200">{rec.topology}</td>
                    <td className={`py-3 px-4 ${rec.outcome === 'missed' || rec.outcome === 'declined' ? 'text-red-300' : 'text-stone-300'}`}>
                      {({
                        completed: 'Selesai',
                        missed: 'Tidak terjawab',
                        declined: 'Ditolak',
                        cancelled: 'Dibatalkan',
                        failed: 'Gagal tersambung',
                      } as const)[rec.outcome ?? (rec.durationSec > 0 ? 'completed' : 'missed')]}
                    </td>
                    <td className="py-3 px-4 text-stone-400">{rec.startedAt}</td>
                    <td className="py-3 px-4 text-right">
                      <div className="inline-flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => onCallAgain(rec)}
                          aria-label={`${rec.mode === 'video' ? 'Video call' : 'Panggil'} kembali ${rec.peerName}`}
                          title={`${rec.mode === 'video' ? 'Video call' : 'Panggil'} kembali`}
                          className="inline-flex items-center justify-center rounded-full border border-amber-200/20 p-2 text-amber-200 transition-colors hover:bg-amber-400/15 hover:text-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
                        >
                          <PhoneCall className="h-4 w-4" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(deletingCallId) || clearingCallHistory}
                          onClick={() => {
                            if (!window.confirm(`Hapus riwayat panggilan dengan ${rec.peerName}?`)) return;
                            setCallHistoryError(null);
                            setDeletingCallId(rec.id);
                            void onDeleteCall(rec.id)
                              .catch((error: unknown) => {
                                setCallHistoryError(
                                  error instanceof Error
                                    ? error.message
                                    : 'Riwayat panggilan gagal dihapus.'
                                );
                              })
                              .finally(() => setDeletingCallId(null));
                          }}
                          aria-label={`Hapus riwayat panggilan dengan ${rec.peerName}`}
                          title="Hapus riwayat panggilan"
                          className="inline-flex items-center justify-center rounded-full border border-red-300/20 p-2 text-red-200 transition-colors hover:bg-red-400/10 disabled:cursor-wait disabled:opacity-50"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-stone-200">
                      {rec.outcome && rec.outcome !== 'completed' ? '—' : formatDuration(rec.durationSec)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>}
      </div>
    </div>
  );
}
