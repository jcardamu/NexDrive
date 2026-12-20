/**
 * Native Capacitor Platform Bootstrapper (Phase 6)
 *
 * Registers the native adapter (Keystore/Keychain tokens, Preferences multi-server,
 * Browser OAuth, App deep links) when running inside a Capacitor Android/iOS shell.
 * Safe no-op on web browsers.
 */
import { isCapacitorRuntime } from './platform';
import { initNativePlatform } from '@/mobile/nativeAdapter';

export async function bootstrapNativePlatform(): Promise<boolean> {
  if (!isCapacitorRuntime()) return false;
  return initNativePlatform();
}
