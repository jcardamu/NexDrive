import type { QueryClient } from '@tanstack/react-query';
import { clearStreamTicketCache } from '@/lib/authenticatedMedia';
import { useAuthStore } from '@/stores/authStore';
import { useJobStore } from '@/stores/jobStore';
import { useOfficeStore } from '@/stores/officeStore';
import { useUploadStore } from '@/stores/uploadStore';
import type { AuthResponse } from '@/types/api';

/**
 * Clears all React Query cache and transient per-account Zustand state so zero
 * data from Account A ever flashes or leaks when switching to Account B.
 */
export function clearTransientClientState(queryClient: QueryClient): void {
  clearStreamTicketCache();
  queryClient.clear();
  useJobStore.setState({ jobs: [], unreadCount: 0, previewNode: null });
  useOfficeStore.setState({ activeEditorsByNode: {}, saveStateByNode: {} });
  useUploadStore.setState({ items: [], minimized: false });
}

/**
 * Safely switches the active session to a newly authenticated account response.
 */
export function completeAccountSwitch(queryClient: QueryClient, auth: AuthResponse): void {
  clearTransientClientState(queryClient);
  useAuthStore.getState().setAuth(auth);
}

/**
 * Returns 1-2 uppercase avatar initials derived from display name or email.
 */
export function getInitials(name?: string | null, email?: string | null): string {
  const cleanName = (name ?? '').trim();
  if (cleanName) {
    const parts = cleanName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
    }
    return cleanName.slice(0, 2).toUpperCase();
  }
  const cleanEmail = (email ?? '').trim();
  if (cleanEmail) {
    const local = cleanEmail.split('@')[0] ?? cleanEmail;
    return local.slice(0, 2).toUpperCase();
  }
  return 'ND';
}

/**
 * Formats a deterministic 8-character monospace verification code (`XXXX-XXXX`)
 * from a QR `challenge_id` for visual confirmation between desktop and mobile.
 */
export function formatQrVerificationCode(challengeId: string): string {
  const cleaned = (challengeId || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (cleaned.length >= 8) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
  }
  const padded = cleaned.padEnd(8, '0');
  return `${padded.slice(0, 4)}-${padded.slice(4, 8)}`;
}

/**
 * Validates whether a `challenge_id` or pasted QR URI contains a challenge ID.
 */
export function extractChallengeId(input: string): string {
  const raw = (input || '').trim();
  if (!raw) return '';
  if (raw.startsWith('nexdrive-qr://')) {
    try {
      const parsed = new URL(raw);
      return parsed.searchParams.get('c')?.trim() ?? '';
    } catch {
      return '';
    }
  }
  return raw;
}
