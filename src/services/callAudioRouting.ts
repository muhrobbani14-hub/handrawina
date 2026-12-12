import { Capacitor } from '@capacitor/core';
import { NativeAudio } from '@capgo/capacitor-native-audio';

export type CallAudioRoute = 'earpiece' | 'speaker';

export function supportsNativeCallAudioRouting(): boolean {
  return Capacitor.isNativePlatform();
}

export async function setNativeCallAudioRoute(route: CallAudioRoute): Promise<void> {
  if (!supportsNativeCallAudioRouting()) {
    throw new Error('Pengaturan speakerphone tersedia di aplikasi Android/iPhone, bukan browser.');
  }

  if (route === 'speaker') {
    await NativeAudio.setSpeaker();
  } else {
    await NativeAudio.setEarpiece();
  }
}
