import React, { useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ChevronRight,
  Clock,
  Cloud,
  Download,
  Eye,
  EyeOff,
  FolderUp,
  LayoutGrid,
  List,
  Loader2,
  Lock,
  Monitor,
  Moon,
  Sun,
  Upload,
  UploadCloud,
} from 'lucide-react';
import { api, ApiError } from '@/api/client';
import { downloadAuthenticatedFile, fetchAuthenticatedText } from '@/lib/authenticatedMedia';
import { formatBytes, formatDateTime, formatRelativeDate, getFileExtension } from '@/lib/format';
import { MarkdownPreview } from '@/components/studios/markdown/MarkdownPreview';
import { formatLockoutCountdown } from '@/lib/passwordPolicy';
import {
  extractFilesFromDataTransfer,
  extractFilesFromInputList,
  type TraversedFile,
} from '@/lib/uploadTraversal';
import { useThemeStore } from '@/stores/themeStore';
import { useUploadStore } from '@/stores/uploadStore';
import { useAuthStore } from '@/stores/authStore';
import {
  isKnownOfficeExtension,
  useCapabilitiesStore,
} from '@/stores/capabilitiesStore';
import { useUploadQueue } from '@/hooks/useUploadQueue';
import { FileTypeIcon, NodeThumbnail } from '@/components/ui/FileIcon';
import { LightboxModal } from '@/components/explorer/LightboxModal';
import { UploadManager } from '@/components/upload/UploadManager';
import type { DriveNode } from '@/types/api';

const INLINE_TEXT_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.xml',
  '.csv',
  '.tsv',
  '.log',
  '.ini',
  '.toml',
  '.env',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.cs',
  '.rb',
  '.php',
  '.sh',
  '.sql',
  '.html',
  '.css',
  '.scss',
]);

function isInlineTextFile(node: DriveNode | null | undefined): boolean {
  if (!node || node.is_folder) return false;
  if (node.size_bytes > 2 * 1024 * 1024) return false;
  const ext = getFileExtension(node.name).toLowerCase();
  if (INLINE_TEXT_EXTS.has(ext)) return true;
  const mime = (node.mime_type || '').toLowerCase();
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime.includes('yaml') ||
    mime.includes('markdown')
  );
}

function isMarkdownNode(node: DriveNode | null | undefined): boolean {
  if (!node) return false;
  const ext = getFileExtension(node.name).toLowerCase();
  return ext === '.md' || ext === '.markdown' || (node.mime_type || '').toLowerCase().includes('markdown');
}

const WatermarkOverlay: React.FC<{ text: string }> = ({ text }) => {
  const tiles = Array.from({ length: 18 }, (_, i) => i);
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none select-none fixed inset-0 z-40 overflow-hidden grid grid-cols-3 gap-12 items-center justify-items-center opacity-[0.09] dark:opacity-[0.12]"
    >
      {tiles.map((i) => (
        <span
          key={i}
          className="text-sm sm:text-base font-bold uppercase tracking-widest text-foreground whitespace-nowrap -rotate-24"
          style={{ transform: 'rotate(-24deg)' }}
        >
          {text}
        </span>
      ))}
    </div>
  );
};

export const PublicSharePage: React.FC = () => {
  const { token = '' } = useParams<{ token: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const folderNodeId = searchParams.get('node_id') ?? undefined;

  const { mode: themeMode, cycleMode } = useThemeStore();
  const systemStatus = useAuthStore((s) => s.systemStatus);
  const officeEnabled = useCapabilitiesStore((s) => s.officeEnabled);
  const enqueue = useUploadStore((s) => s.enqueue);
  useUploadQueue();

  const [publicAccessToken, setPublicAccessToken] = useState<string | undefined>(undefined);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [lockoutRemaining, setLockoutRemaining] = useState(0);

  useEffect(() => {
    if (lockoutRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setLockoutRemaining((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [lockoutRemaining]);

  const [layout, setLayout] = useState<'grid' | 'list'>('grid');
  const [previewNode, setPreviewNode] = useState<DriveNode | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const infoQuery = useQuery({
    queryKey: ['public-link', token, folderNodeId ?? '', publicAccessToken ?? ''],
    queryFn: () =>
      api.getPublicLinkInfo(
        token,
        { node_id: folderNodeId, limit: 200 },
        publicAccessToken
      ),
    enabled: Boolean(token),
    retry: false,
  });

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (lockoutRemaining > 0) return;
    setPasswordError(null);
    setVerifying(true);
    try {
      const res = await api.verifyPublicLinkPassword(token, password.trim());
      setPublicAccessToken(res.public_token);
      setPassword('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const secs =
          err.retryAfterSeconds && err.retryAfterSeconds > 0
            ? err.retryAfterSeconds
            : 60;
        setLockoutRemaining(secs);
        setPasswordError(null);
      } else if (err instanceof ApiError && err.code === 'INVALID_PASSWORD') {
        setPasswordError('Contraseña incorrecta, inténtalo de nuevo.');
      } else {
        setPasswordError(
          err instanceof Error ? err.message : 'Contraseña incorrecta'
        );
      }
    } finally {
      setVerifying(false);
    }
  };

  const enqueuePublicFiles = (traversed: TraversedFile[]) => {
    if (traversed.length === 0) return;
    const chunkBytes = (systemStatus?.max_upload_chunk_mb ?? 10) * 1024 * 1024;
    enqueue(
      traversed.map(({ file, relativePath }) => ({
        file,
        relativePath,
        publicToken: token,
        publicAccessToken,
        chunkSize: chunkBytes,
        conflictStrategy: 'rename',
      }))
    );
  };

  const triggerDownload = (url: string, filename?: string, mimeType?: string) => {
    void downloadAuthenticatedFile(url, filename || 'descarga', mimeType);
  };

  const info = infoQuery.data;
  const err = infoQuery.error as ApiError | null;
  const canDownload = info?.allow_download !== false;
  const isSingleFile = Boolean(info?.is_unlocked && info?.permission === 'viewer' && info?.node && !info.node.is_folder);
  const singleFileIsText = isSingleFile && isInlineTextFile(info?.node);
  const singleFileIsMd = isSingleFile && isMarkdownNode(info?.node);

  const inlineTextQuery = useQuery({
    queryKey: ['public-inline-text', token, info?.node?.id ?? '', publicAccessToken ?? ''],
    queryFn: () => fetchAuthenticatedText(api.getPublicDownloadUrl(token, info!.node!.id, true)),
    enabled: Boolean(singleFileIsText && info?.node?.id),
    retry: false,
  });

  return (
    <div className="min-h-screen flex flex-col bg-background text-foreground relative">
      {info?.is_unlocked && info.watermark_text && (
        <WatermarkOverlay text={info.watermark_text} />
      )}
      {/* Topbar */}
      <header className="h-16 border-b bg-card/70 backdrop-blur-sm px-4 sm:px-6 flex items-center justify-between gap-4 relative z-10">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shrink-0">
            <Cloud className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <span className="font-bold text-sm sm:text-base">NexDrive</span>
            <span className="hidden sm:inline text-xs text-muted-foreground ml-2">
              · Enlace compartido
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Keep a single primary Download button: shown in header for folders; single-file view renders it inside the card */}
          {info?.is_unlocked && info.permission === 'viewer' && info.node?.is_folder && canDownload && (
            <button
              type="button"
              onClick={() =>
                triggerDownload(
                  api.getPublicDownloadUrl(token, folderNodeId ?? info.node!.id, false),
                  `${info.node!.name}.zip`,
                  'application/zip'
                )
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-medium"
            >
              <Download className="w-3.5 h-3.5" />
              Descargar ZIP
            </button>
          )}
          {info?.is_unlocked && !canDownload && info.permission === 'viewer' && (
            <span className="px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 text-[11px] font-medium">
              Solo lectura
            </span>
          )}

          <button
            type="button"
            onClick={cycleMode}
            className="p-2 rounded-xl hover:bg-accent text-muted-foreground"
            title={`Tema: ${themeMode === 'light' ? 'Claro' : themeMode === 'dark' ? 'Oscuro' : 'Sistema'}`}
          >
            {themeMode === 'light' ? (
              <Sun className="w-4 h-4" />
            ) : themeMode === 'dark' ? (
              <Moon className="w-4 h-4" />
            ) : (
              <Monitor className="w-4 h-4" />
            )}
          </button>
        </div>
      </header>

      {/* Main */}
      <main className="flex-1 flex flex-col p-4 sm:p-6 max-w-6xl w-full mx-auto">
        {infoQuery.isLoading ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="w-5 h-5 animate-spin" /> Cargando enlace compartido...
          </div>
        ) : err ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="max-w-md w-full rounded-3xl border bg-card p-8 text-center space-y-3 shadow-xl">
              <Cloud className="w-10 h-10 text-muted-foreground mx-auto opacity-60" />
              <h1 className="text-lg font-bold">
                {err.status === 410 ? 'Este enlace ha expirado' : 'Enlace no disponible'}
              </h1>
              <p className="text-xs text-muted-foreground">
                {err.message || 'El recurso ya no existe o el enlace fue revocado.'}
              </p>
            </div>
          </div>
        ) : info && info.requires_password && !info.is_unlocked ? (
          <div className="flex-1 flex items-center justify-center">
            <form
              onSubmit={handleUnlock}
              className="max-w-sm w-full rounded-3xl border bg-card p-8 space-y-5 shadow-2xl"
            >
              <div className="flex flex-col items-center text-center space-y-2">
                <div className="w-12 h-12 rounded-2xl bg-amber-500/15 text-amber-500 flex items-center justify-center">
                  <Lock className="w-6 h-6" />
                </div>
                <h1 className="text-lg font-bold">Enlace protegido</h1>
                <p className="text-xs text-muted-foreground">
                  Introduce la contraseña para acceder a este contenido.
                </p>
              </div>
              {lockoutRemaining > 0 ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 p-3 rounded-xl bg-destructive/10 border border-destructive/25 text-xs text-destructive font-medium"
                >
                  <Clock className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    Demasiados intentos fallidos. Acceso bloqueado temporalmente. Inténtalo de nuevo en{' '}
                    <strong className="font-mono tabular-nums">
                      {formatLockoutCountdown(lockoutRemaining)}
                    </strong>
                    .
                  </span>
                </div>
              ) : (
                passwordError && (
                  <p className="text-xs text-destructive text-center font-medium">
                    {passwordError}
                  </p>
                )
              )}
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  name="public_share_unlock_pw"
                  autoComplete="off"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  required
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Contraseña"
                  className="w-full rounded-xl border bg-background px-3.5 py-2.5 pr-10 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  title={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <button
                type="submit"
                disabled={verifying || lockoutRemaining > 0}
                className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {verifying && <Loader2 className="w-4 h-4 animate-spin" />}
                {lockoutRemaining > 0 ? 'Bloqueado temporalmente' : 'Desbloquear'}
              </button>
            </form>
          </div>
        ) : info && info.permission === 'upload' ? (
          /* Public File Drop Mode */
          <div className="flex-1 flex items-center justify-center">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) {
                  enqueuePublicFiles(extractFilesFromInputList(e.target.files));
                }
                e.target.value = '';
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              // @ts-expect-error webkitdirectory
              webkitdirectory=""
              directory=""
              className="hidden"
              onChange={(e) => {
                if (e.target.files) {
                  enqueuePublicFiles(extractFilesFromInputList(e.target.files));
                }
                e.target.value = '';
              }}
            />

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={async (e) => {
                e.preventDefault();
                setDragOver(false);
                const traversed = await extractFilesFromDataTransfer(e.dataTransfer);
                enqueuePublicFiles(traversed);
              }}
              className={`max-w-xl w-full rounded-3xl border-2 border-dashed p-10 text-center space-y-5 transition-colors bg-card ${
                dragOver ? 'border-primary bg-primary/5' : 'border-border'
              }`}
            >
              <div className="w-16 h-16 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mx-auto">
                <UploadCloud className="w-8 h-8" />
              </div>
              <div className="space-y-1.5">
                <h1 className="text-xl font-bold">
                  Buzón de archivos{info.node ? `: ${info.node.name}` : ''}
                </h1>
                <p className="text-sm text-muted-foreground">
                  Arrastra y suelta archivos o carpetas aquí para enviarlos de forma segura.
                  {info.expires_at && ` Expira el ${formatDateTime(info.expires_at)}.`}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-medium"
                >
                  <Upload className="w-4 h-4" /> Seleccionar archivos
                </button>
                <button
                  type="button"
                  onClick={() => folderInputRef.current?.click()}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border text-sm font-medium hover:bg-accent"
                >
                  <FolderUp className="w-4 h-4" /> Subir carpeta
                </button>
              </div>
            </div>
          </div>
        ) : info && info.node && !info.node.is_folder ? (
          /* Single Public File Share */
          <div className="flex-1 flex items-center justify-center py-4">
            {singleFileIsText ? (
              <div className="w-full max-w-4xl rounded-3xl border bg-card shadow-xl overflow-hidden flex flex-col">
                <div className="px-5 py-4 border-b bg-muted/30 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h1 className="text-base sm:text-lg font-bold break-all">{info.node.name}</h1>
                    <p className="text-xs text-muted-foreground">
                      {info.node.mime_type} · {formatBytes(info.node.size_bytes)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setPreviewNode(info.node!)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
                    >
                      <Eye className="w-3.5 h-3.5" /> Pantalla completa
                    </button>
                    {canDownload && (
                      <button
                        type="button"
                        onClick={() =>
                          triggerDownload(
                            api.getPublicDownloadUrl(token, info.node!.id, false),
                            info.node!.name,
                            info.node!.mime_type
                          )
                        }
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-medium"
                      >
                        <Download className="w-3.5 h-3.5" /> Descargar
                      </button>
                    )}
                  </div>
                </div>
                <div className="max-h-[72vh] overflow-y-auto bg-background">
                  {inlineTextQuery.isLoading ? (
                    <div className="p-10 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                      <Loader2 className="w-4 h-4 animate-spin" /> Cargando contenido...
                    </div>
                  ) : inlineTextQuery.isError ? (
                    <div className="p-10 text-center text-xs text-muted-foreground">
                      No se pudo cargar la vista previa del texto.
                    </div>
                  ) : singleFileIsMd ? (
                    <MarkdownPreview content={inlineTextQuery.data ?? ''} />
                  ) : (
                    <pre className="p-5 sm:p-6 text-xs sm:text-[13px] leading-relaxed font-mono overflow-x-auto whitespace-pre-wrap break-words text-foreground">
                      {inlineTextQuery.data ?? ''}
                    </pre>
                  )}
                </div>
              </div>
            ) : (
              <div className="max-w-lg w-full rounded-3xl border bg-card p-8 shadow-xl space-y-6 text-center">
                <div className="h-48 rounded-2xl overflow-hidden border bg-muted/20 flex items-center justify-center">
                  <NodeThumbnail
                    node={info.node}
                    thumbnailUrl={api.getPublicThumbnailUrl(
                      token,
                      info.node.id,
                      info.node.current_version_id ?? info.node.updated_at
                    )}
                  />
                </div>
                <div className="space-y-1">
                  <h1 className="text-lg font-bold break-all">{info.node.name}</h1>
                  <p className="text-xs text-muted-foreground">
                    {info.node.mime_type} · {formatBytes(info.node.size_bytes)}
                  </p>
                </div>
                <div className="flex flex-wrap justify-center gap-3">
                  {!(isKnownOfficeExtension(info.node.name) && !officeEnabled) ? (
                    <button
                      type="button"
                      onClick={() => setPreviewNode(info.node!)}
                      className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border text-sm font-medium hover:bg-accent"
                    >
                      <Eye className="w-4 h-4" /> Vista previa
                    </button>
                  ) : null}
                  {canDownload && (
                    <button
                      type="button"
                      onClick={() =>
                        triggerDownload(
                          api.getPublicDownloadUrl(token, info.node!.id, false),
                          info.node!.name,
                          info.node!.mime_type
                        )
                      }
                      className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-medium"
                    >
                      <Download className="w-4 h-4" /> Descargar
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : info && info.node ? (
          /* Public Folder Share Browser */
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-1 text-sm font-medium overflow-x-auto">
                <button
                  type="button"
                  onClick={() => setSearchParams({})}
                  className="px-2 py-1 rounded-lg hover:bg-accent shrink-0"
                >
                  {info.node.name}
                </button>
                {(info.breadcrumbs ?? []).map((b) => (
                  <React.Fragment key={b.id}>
                    <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                    <button
                      type="button"
                      onClick={() => setSearchParams({ node_id: b.id })}
                      className="px-2 py-1 rounded-lg hover:bg-accent truncate max-w-[160px]"
                    >
                      {b.name}
                    </button>
                  </React.Fragment>
                ))}
              </div>

              <div className="inline-flex rounded-lg border p-0.5 bg-muted/40">
                <button
                  type="button"
                  onClick={() => setLayout('grid')}
                  className={`p-1.5 rounded-md ${
                    layout === 'grid' ? 'bg-background shadow-xs' : 'text-muted-foreground'
                  }`}
                >
                  <LayoutGrid className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setLayout('list')}
                  className={`p-1.5 rounded-md ${
                    layout === 'list' ? 'bg-background shadow-xs' : 'text-muted-foreground'
                  }`}
                >
                  <List className="w-4 h-4" />
                </button>
              </div>
            </div>

            {(info.children ?? []).length === 0 ? (
              <div className="py-16 text-center text-sm text-muted-foreground border rounded-2xl bg-card">
                Esta carpeta compartida está vacía.
              </div>
            ) : layout === 'grid' ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
                {(info.children ?? []).map((child) => (
                  <div
                    key={child.id}
                    onClick={() => {
                      if (child.is_folder) {
                        setSearchParams({ node_id: child.id });
                      } else {
                        setPreviewNode(child);
                      }
                    }}
                    className="group rounded-2xl border bg-card overflow-hidden cursor-pointer hover:border-primary/50 hover:shadow-md transition-all"
                  >
                    <div className="h-32 border-b bg-muted/20">
                      <NodeThumbnail
                        node={child}
                        thumbnailUrl={api.getPublicThumbnailUrl(
                          token,
                          child.id,
                          child.current_version_id ?? child.updated_at
                        )}
                      />
                    </div>
                    <div className="p-3 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-medium truncate">{child.name}</p>
                        <p className="text-[11px] text-muted-foreground">
                          {child.is_folder ? 'Carpeta' : formatBytes(child.size_bytes)}
                        </p>
                      </div>
                      {canDownload && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            triggerDownload(
                              api.getPublicDownloadUrl(token, child.id, false),
                              child.is_folder ? `${child.name}.zip` : child.name,
                              child.is_folder ? 'application/zip' : child.mime_type
                            );
                          }}
                          className="p-1.5 rounded-lg hover:bg-accent text-muted-foreground"
                          title="Descargar"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-2xl border bg-card divide-y overflow-hidden">
                {(info.children ?? []).map((child) => (
                  <div
                    key={child.id}
                    onClick={() => {
                      if (child.is_folder) {
                        setSearchParams({ node_id: child.id });
                      } else {
                        setPreviewNode(child);
                      }
                    }}
                    className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-accent/50 cursor-pointer text-sm"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <FileTypeIcon node={child} />
                      <span className="truncate font-medium">{child.name}</span>
                    </div>
                    <div className="flex items-center gap-4 text-xs text-muted-foreground shrink-0">
                      <span>{child.is_folder ? 'Carpeta' : formatBytes(child.size_bytes)}</span>
                      <span className="hidden sm:inline">
                        {formatRelativeDate(child.updated_at)}
                      </span>
                      {canDownload && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            triggerDownload(
                              api.getPublicDownloadUrl(token, child.id, false),
                              child.is_folder ? `${child.name}.zip` : child.name,
                              child.is_folder ? 'application/zip' : child.mime_type
                            );
                          }}
                          className="p-1.5 rounded-lg hover:bg-accent"
                        >
                          <Download className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </main>

      <LightboxModal
        node={previewNode}
        files={info?.children ?? (info?.node ? [info.node] : [])}
        onSelectNode={(n) => setPreviewNode(n)}
        onClose={() => setPreviewNode(null)}
        readOnly
        publicShareToken={token}
        publicAccessToken={publicAccessToken}
        getDownloadUrl={(n, inline) => api.getPublicDownloadUrl(token, n.id, inline)}
      />

      <UploadManager />
    </div>
  );
};
