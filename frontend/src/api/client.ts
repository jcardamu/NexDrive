import { useAuthStore } from '@/stores/authStore';
import type {
  AddSpaceMemberRequest,
  AdminCreateUserRequest,
  AdminStats,
  AdminUpdateUserRequest,
  ArchiveCompressRequest,
  ArchiveExtractRequest,
  AuthResponse,
  BackgroundJob,
  BatchNodesRequest,
  BatchNodesResponse,
  ConvertFormatsResponse,
  ConvertRequest,
  ConvertResponse,
  CopyNodeRequest,
  CreateFolderRequest,
  CreateJobRequest,
  CreatePublicLinkRequest,
  CreateNodeShareRequest,
  CreatePublicUploadRequest,
  CreateSignatureRequest,
  CreateSpaceRequest,
  CreateUploadRequest,
  DriveNode,
  DriveView,
  ErrorEnvelope,
  HealthResponse,
  LoginRequest,
  NodeListResponse,
  NodeShare,
  NodeVersion,
  PaginationMeta,
  PdfCompressRequest,
  PdfExtractRequest,
  PdfMergeRequest,
  PdfOcrRequest,
  PdfPageNumbersRequest,
  PdfProtectRequest,
  PdfUnlockRequest,
  PdfWatermarkRequest,
  ProcessorDescriptor,
  PublicLink,
  PublicLinkInfo,
  PublicVerifyResponse,
  RegisterRequest,
  SearchFileType,
  SetupRequest,
  SortField,
  SortOrder,
  Space,
  SpaceMember,
  SystemSettings,
  SystemStatus,
  UpdateMeRequest,
  UpdateNodeRequest,
  UpdateNodeShareRequest,
  UpdatePublicLinkRequest,
  UpdateSpaceMemberRequest,
  UpdateSpaceRequest,
  UpdateSystemSettingsRequest,
  UploadSession,
  User,
  UserSignature,
  UserSummary,
} from '@/types/api';

export const API_BASE = '/api/v1';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let refreshPromise: Promise<string | null> | null = null;

export async function refreshAccessToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) {
        useAuthStore.getState().clearAuth();
        return null;
      }
      const data = (await res.json()) as AuthResponse;
      useAuthStore.getState().setAuth(data);
      return data.access_token;
    } catch {
      useAuthStore.getState().clearAuth();
      return null;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

const SKIP_REFRESH_PATHS = [
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/logout',
  '/setup',
  '/system/status',
  '/health',
];

function shouldAttemptRefresh(path: string, skipAuthRefresh?: boolean): boolean {
  if (skipAuthRefresh) return false;
  if (path.startsWith('/public/')) return false;
  return !SKIP_REFRESH_PATHS.some((p) => path.startsWith(p));
}

export interface RequestOptions extends RequestInit {
  skipAuthRefresh?: boolean;
  publicToken?: string;
}

export async function apiFetchRaw(path: string, options: RequestOptions = {}): Promise<Response> {
  const { skipAuthRefresh, publicToken, headers: rawHeaders, ...init } = options;
  const makeHeaders = (bearer?: string | null) => {
    const h = new Headers(rawHeaders);
    if (bearer) {
      h.set('Authorization', `Bearer ${bearer}`);
    }
    if (publicToken) {
      h.set('X-Public-Token', publicToken);
    }
    if (init.body && typeof init.body === 'string' && !h.has('Content-Type')) {
      h.set('Content-Type', 'application/json');
    }
    return h;
  };

  const token = useAuthStore.getState().accessToken;
  let res = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: makeHeaders(token),
  });

  if (res.status === 401 && shouldAttemptRefresh(path, skipAuthRefresh)) {
    const newToken = await refreshAccessToken();
    if (newToken) {
      res = await fetch(`${API_BASE}${path}`, {
        ...init,
        credentials: 'include',
        headers: makeHeaders(newToken),
      });
    }
  }

  return res;
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
  let code = `HTTP_${res.status}`;
  let message = res.statusText || 'Error en la solicitud';
  let details: unknown;
  try {
    const data = (await res.json()) as Partial<ErrorEnvelope>;
    if (data?.error) {
      code = data.error.code || code;
      message = data.error.message || message;
      details = data.error.details;
    }
  } catch {
    // Non-JSON error body
  }
  return new ApiError(res.status, code, message, details);
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const res = await apiFetchRaw(path, options);
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      sp.set(k, String(v));
    }
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export const api = {
  // System & Setup
  getHealth: () => apiRequest<HealthResponse>('/health', { skipAuthRefresh: true }),
  getSystemStatus: () => apiRequest<SystemStatus>('/system/status', { skipAuthRefresh: true }),
  postSetup: (body: SetupRequest) =>
    apiRequest<AuthResponse>('/setup', {
      method: 'POST',
      body: JSON.stringify(body),
      skipAuthRefresh: true,
    }),

  // Auth
  postRegister: (body: RegisterRequest) =>
    apiRequest<AuthResponse>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
      skipAuthRefresh: true,
    }),
  postLogin: (body: LoginRequest) =>
    apiRequest<AuthResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
      skipAuthRefresh: true,
    }),
  postRefresh: () =>
    apiRequest<AuthResponse>('/auth/refresh', {
      method: 'POST',
      skipAuthRefresh: true,
    }),
  postLogout: () =>
    apiRequest<void>('/auth/logout', {
      method: 'POST',
      skipAuthRefresh: true,
    }),
  getMe: () => apiRequest<User>('/auth/me'),
  patchMe: (body: UpdateMeRequest) =>
    apiRequest<User>('/auth/me', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  // Admin
  listAdminUsers: (params?: { q?: string; limit?: number; offset?: number }) =>
    apiRequest<{ items: User[]; pagination: PaginationMeta }>(
      `/admin/users${buildQuery(params ?? {})}`
    ),
  createAdminUser: (body: AdminCreateUserRequest) =>
    apiRequest<User>('/admin/users', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateAdminUser: (id: string, body: AdminUpdateUserRequest) =>
    apiRequest<User>(`/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteAdminUser: (id: string) =>
    apiRequest<void>(`/admin/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  getAdminSettings: () => apiRequest<SystemSettings>('/admin/settings'),
  updateAdminSettings: (body: UpdateSystemSettingsRequest) =>
    apiRequest<SystemSettings>('/admin/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  getAdminStats: () => apiRequest<AdminStats>('/admin/stats'),

  // Spaces
  listSpaces: () => apiRequest<{ items: Space[] }>('/spaces'),
  createSpace: (body: CreateSpaceRequest) =>
    apiRequest<Space>('/spaces', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSpace: (id: string) => apiRequest<Space>(`/spaces/${encodeURIComponent(id)}`),
  updateSpace: (id: string, body: UpdateSpaceRequest) =>
    apiRequest<Space>(`/spaces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteSpace: (id: string) =>
    apiRequest<void>(`/spaces/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  listSpaceMembers: (id: string) =>
    apiRequest<{ items: SpaceMember[] }>(`/spaces/${encodeURIComponent(id)}/members`),
  addSpaceMember: (id: string, body: AddSpaceMemberRequest) =>
    apiRequest<SpaceMember>(`/spaces/${encodeURIComponent(id)}/members`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateSpaceMember: (id: string, userId: string, body: UpdateSpaceMemberRequest) =>
    apiRequest<SpaceMember>(
      `/spaces/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      }
    ),
  removeSpaceMember: (id: string, userId: string) =>
    apiRequest<void>(
      `/spaces/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
      {
        method: 'DELETE',
      }
    ),

  // Nodes & Trash
  listNodes: (params?: {
    space_id?: string;
    parent_id?: string;
    view?: DriveView;
    sort?: SortField;
    order?: SortOrder;
    limit?: number;
    offset?: number;
  }) => apiRequest<NodeListResponse>(`/nodes${buildQuery(params ?? {})}`),
  createFolder: (body: CreateFolderRequest) =>
    apiRequest<DriveNode>('/nodes/folder', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getNode: (id: string) => apiRequest<DriveNode>(`/nodes/${encodeURIComponent(id)}`),
  updateNode: (id: string, body: UpdateNodeRequest) =>
    apiRequest<DriveNode>(`/nodes/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteNode: (id: string, permanent = false) =>
    apiRequest<void>(
      `/nodes/${encodeURIComponent(id)}${buildQuery({ permanent: permanent ? true : undefined })}`,
      { method: 'DELETE' }
    ),
  copyNode: (id: string, body?: CopyNodeRequest) =>
    apiRequest<DriveNode>(`/nodes/${encodeURIComponent(id)}/copy`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  starNode: (id: string) =>
    apiRequest<void>(`/nodes/${encodeURIComponent(id)}/star`, { method: 'POST' }),
  unstarNode: (id: string) =>
    apiRequest<void>(`/nodes/${encodeURIComponent(id)}/star`, { method: 'DELETE' }),
  batchNodes: (body: BatchNodesRequest) =>
    apiRequest<BatchNodesResponse>('/nodes/batch', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  restoreTrashedNode: (id: string) =>
    apiRequest<DriveNode>(`/trash/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
  emptyTrash: (spaceId?: string) =>
    apiRequest<void>(`/trash${buildQuery({ space_id: spaceId })}`, { method: 'DELETE' }),

  // Versions & Streams
  listNodeVersions: (id: string) =>
    apiRequest<{ items: NodeVersion[] }>(`/nodes/${encodeURIComponent(id)}/versions`),
  restoreNodeVersion: (id: string, versionId: string) =>
    apiRequest<DriveNode>(
      `/nodes/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`,
      { method: 'POST' }
    ),
  getNodeDownloadUrl: (id: string, inline = false, versionTag?: string | null) => {
    const q = new URLSearchParams();
    if (inline) q.set('inline', 'true');
    if (versionTag) q.set('v', versionTag);
    const qs = q.toString();
    return `${API_BASE}/nodes/${encodeURIComponent(id)}/download${qs ? `?${qs}` : ''}`;
  },
  getNodeVersionDownloadUrl: (id: string, versionId: string, inline = false) =>
    `${API_BASE}/nodes/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/download${inline ? '?inline=true' : ''}`,
  getNodeThumbnailUrl: (id: string, versionTag?: string | null) =>
    `${API_BASE}/nodes/${encodeURIComponent(id)}/thumbnail${versionTag ? `?v=${encodeURIComponent(versionTag)}` : ''}`,
  downloadNodesZip: async (nodeIds: string[], archiveName = 'nexdrive-archive.zip') => {
    const res = await apiFetchRaw('/nodes/download-zip', {
      method: 'POST',
      body: JSON.stringify({ node_ids: nodeIds, archive_name: archiveName }),
    });
    if (!res.ok) throw await parseErrorResponse(res);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = archiveName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  },

  // Search
  searchNodes: (params: {
    q?: string;
    type?: SearchFileType;
    space_id?: string;
    owner_id?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }) => apiRequest<NodeListResponse>(`/search${buildQuery(params)}`),

  // Uploads
  createUploadSession: (body: CreateUploadRequest) =>
    apiRequest<UploadSession>('/uploads', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getUploadSession: (id: string, publicToken?: string) =>
    apiRequest<UploadSession>(`/uploads/${encodeURIComponent(id)}`, {
      publicToken,
    }),
  abortUploadSession: (id: string, publicToken?: string) =>
    apiRequest<void>(`/uploads/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      publicToken,
    }),
  uploadChunk: (
    id: string,
    chunkIndex: number,
    chunk: Blob,
    signal?: AbortSignal,
    publicToken?: string
  ) =>
    apiRequest<UploadSession>(
      `/uploads/${encodeURIComponent(id)}/chunks/${chunkIndex}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: chunk,
        signal,
        publicToken,
      }
    ),
  completeUploadSession: (id: string, publicToken?: string) =>
    apiRequest<DriveNode>(`/uploads/${encodeURIComponent(id)}/complete`, {
      method: 'POST',
      publicToken,
    }),

  // Sharing
  searchUsers: (q: string, limit = 10) =>
    apiRequest<{ items: UserSummary[] }>(`/users/search${buildQuery({ q, limit })}`),
  listNodeShares: (id: string) =>
    apiRequest<{ items: NodeShare[] }>(`/nodes/${encodeURIComponent(id)}/shares`),
  createNodeShare: (id: string, body: CreateNodeShareRequest) =>
    apiRequest<NodeShare>(`/nodes/${encodeURIComponent(id)}/shares`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateNodeShare: (shareId: string, body: UpdateNodeShareRequest) =>
    apiRequest<NodeShare>(`/shares/${encodeURIComponent(shareId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteNodeShare: (shareId: string) =>
    apiRequest<void>(`/shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' }),
  listNodePublicLinks: (id: string) =>
    apiRequest<{ items: PublicLink[] }>(`/nodes/${encodeURIComponent(id)}/public-links`),
  createNodePublicLink: (id: string, body: CreatePublicLinkRequest) =>
    apiRequest<PublicLink>(`/nodes/${encodeURIComponent(id)}/public-links`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updatePublicLink: (linkId: string, body: UpdatePublicLinkRequest) =>
    apiRequest<PublicLink>(`/public-links/${encodeURIComponent(linkId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deletePublicLink: (linkId: string) =>
    apiRequest<void>(`/public-links/${encodeURIComponent(linkId)}`, { method: 'DELETE' }),

  // Public Share Endpoints
  getPublicLinkInfo: (
    token: string,
    params?: { node_id?: string; limit?: number; offset?: number },
    publicToken?: string
  ) =>
    apiRequest<PublicLinkInfo>(
      `/public/${encodeURIComponent(token)}${buildQuery(params ?? {})}`,
      { publicToken }
    ),
  verifyPublicLinkPassword: (token: string, password: string) =>
    apiRequest<PublicVerifyResponse>(`/public/${encodeURIComponent(token)}/verify`, {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  getPublicDownloadUrl: (token: string, nodeId?: string, inline = false) =>
    `${API_BASE}/public/${encodeURIComponent(token)}/download${buildQuery({
      node_id: nodeId,
      inline: inline ? true : undefined,
    })}`,
  getPublicThumbnailUrl: (token: string, nodeId?: string) =>
    `${API_BASE}/public/${encodeURIComponent(token)}/thumbnail${buildQuery({
      node_id: nodeId,
    })}`,
  createPublicUploadSession: (
    token: string,
    body: CreatePublicUploadRequest,
    publicToken?: string
  ) =>
    apiRequest<UploadSession>(`/public/${encodeURIComponent(token)}/uploads`, {
      method: 'POST',
      body: JSON.stringify(body),
      publicToken,
    }),

  // Jobs
  listJobs: (params?: { limit?: number; offset?: number }) =>
    apiRequest<{ items: BackgroundJob[]; pagination: PaginationMeta }>(
      `/jobs${buildQuery(params ?? {})}`
    ),
  createJob: (body: CreateJobRequest) =>
    apiRequest<BackgroundJob>('/jobs', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listJobProcessors: () => apiRequest<{ items: ProcessorDescriptor[] }>('/jobs/processors'),
  getJob: (id: string) => apiRequest<BackgroundJob>(`/jobs/${encodeURIComponent(id)}`),
  cancelJob: (id: string) =>
    apiRequest<void>(`/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Signatures (Phase 2)
  listSignatures: () => apiRequest<{ items: UserSignature[] }>('/signatures'),
  createSignature: (body: CreateSignatureRequest) =>
    apiRequest<UserSignature>('/signatures', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteSignature: (id: string) =>
    apiRequest<void>(`/signatures/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Universal Converter (Phase 2)
  getConvertFormats: () => apiRequest<ConvertFormatsResponse>('/convert/formats'),
  convertFiles: (body: ConvertRequest) =>
    apiRequest<ConvertResponse>('/convert', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Heavy PDF Tools (Phase 2)
  pdfCompress: (body: PdfCompressRequest) =>
    apiRequest<BackgroundJob>('/pdf/compress', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfProtect: (body: PdfProtectRequest) =>
    apiRequest<BackgroundJob>('/pdf/protect', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfUnlock: (body: PdfUnlockRequest) =>
    apiRequest<BackgroundJob>('/pdf/unlock', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfWatermark: (body: PdfWatermarkRequest) =>
    apiRequest<BackgroundJob>('/pdf/watermark', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfPageNumbers: (body: PdfPageNumbersRequest) =>
    apiRequest<BackgroundJob>('/pdf/page-numbers', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfExtract: (body: PdfExtractRequest) =>
    apiRequest<BackgroundJob>('/pdf/extract', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfMerge: (body: PdfMergeRequest) =>
    apiRequest<BackgroundJob>('/pdf/merge', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfOcr: (body: PdfOcrRequest) =>
    apiRequest<BackgroundJob>('/pdf/ocr', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Archives (Phase 2)
  compressArchive: (body: ArchiveCompressRequest) =>
    apiRequest<BackgroundJob>('/archives/compress', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  extractArchive: (body: ArchiveExtractRequest) =>
    apiRequest<BackgroundJob>('/archives/extract', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};
