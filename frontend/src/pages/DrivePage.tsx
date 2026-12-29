import React, { Suspense, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { AppShell } from '@/components/layout/AppShell';
import { FileExplorer } from '@/components/explorer/FileExplorer';
import type { NewDocType } from '@/components/modals/NewDocumentModal';
import { useMobileStore } from '@/mobile/mobileStore';
import type { DriveView } from '@/types/api';

const DiagramStudioModal = React.lazy(() =>
  import('@/components/studios/diagram/DiagramStudioModal').then((m) => ({
    default: m.DiagramStudioModal,
  }))
);
const RemoteFetchModal = React.lazy(() =>
  import('@/components/modals/RemoteFetchModal').then((m) => ({
    default: m.RemoteFetchModal,
  }))
);
const DocumentScannerModal = React.lazy(() =>
  import('@/mobile/DocumentScannerModal').then((m) => ({
    default: m.DocumentScannerModal,
  }))
);

type MobileHostAction =
  | 'uploadMedia'
  | 'uploadFile'
  | 'newFolder'
  | 'newMarkdown'
  | 'newWord'
  | 'newExcel'
  | 'newPowerPoint';

interface DrivePageProps {
  view: DriveView;
}

export const DrivePage: React.FC<DrivePageProps> = ({ view }) => {
  const { spaceId: routeSpaceId } = useParams<{ spaceId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const folderId = searchParams.get('folder');
  const activeTagId = searchParams.get('tag');
  const queryClient = useQueryClient();

  const [diagramOpen, setDiagramOpen] = useState(false);
  const [remoteFetchOpen, setRemoteFetchOpen] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);

  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: () => api.listSpaces(),
  });

  const spaces = spacesQuery.data?.items ?? [];
  const personalSpace = spaces.find((s) => s.type === 'personal');
  const activeSpace = routeSpaceId
    ? spaces.find((s) => s.id === routeSpaceId)
    : view === 'files'
    ? personalSpace
    : undefined;

  const effectiveSpaceId = activeSpace?.id;
  const effectiveFolderId = view === 'files' ? folderId : null;
  const defaultTargetSpaceId = effectiveSpaceId ?? personalSpace?.id ?? null;

  const diagramFolderLabel = (() => {
    if (effectiveSpaceId && effectiveFolderId) {
      const cached = queryClient.getQueriesData<{
        pages?: Array<{ breadcrumbs?: Array<{ id: string; name: string }> }>;
      }>({ queryKey: ['nodes', 'files', effectiveSpaceId, effectiveFolderId] });
      for (const [, data] of cached) {
        const crumbs = data?.pages?.[0]?.breadcrumbs;
        if (crumbs && crumbs.length > 0) {
          return crumbs[crumbs.length - 1].name;
        }
      }
    }
    return activeSpace?.type === 'shared' ? activeSpace.name : 'Mi Unidad';
  })();

  // Keep mobile store synchronized with the currently viewed space/folder so
  // DocumentScannerModal and ShareIntentHandler default to the right destination.
  useEffect(() => {
    useMobileStore
      .getState()
      .setActiveLocation(defaultTargetSpaceId, effectiveSpaceId ? effectiveFolderId : null);
  }, [defaultTargetSpaceId, effectiveSpaceId, effectiveFolderId]);

  // Ref bridge so the global `nexdrive:mobile-action` event always invokes the latest AppShell handlers.
  const actionHandlersRef = useRef<{
    setCreateFolderOpen: (open: boolean) => void;
    triggerFileUpload: () => void;
    triggerMediaUpload: () => void;
    openNewDocument: (docType: NewDocType) => void;
    targetSpaceId?: string;
  } | null>(null);

  useEffect(() => {
    const onMobileAction = (ev: Event) => {
      const action = (ev as CustomEvent<{ action?: MobileHostAction }>).detail?.action;
      const handlers = actionHandlersRef.current;
      if (!action || !handlers) return;

      switch (action) {
        case 'newFolder':
          if (!handlers.targetSpaceId) {
            toast.info('Abre una unidad o espacio para crear una carpeta');
            return;
          }
          handlers.setCreateFolderOpen(true);
          break;
        case 'uploadFile':
          handlers.triggerFileUpload();
          break;
        case 'uploadMedia':
          handlers.triggerMediaUpload();
          break;
        case 'newMarkdown':
          if (!handlers.targetSpaceId) {
            toast.info('Abre una unidad o espacio para crear una nota');
            return;
          }
          handlers.openNewDocument('markdown');
          break;
        case 'newWord':
          if (!handlers.targetSpaceId) {
            toast.info('Abre una unidad o espacio para crear un documento');
            return;
          }
          handlers.openNewDocument('word');
          break;
        case 'newExcel':
          if (!handlers.targetSpaceId) {
            toast.info('Abre una unidad o espacio para crear una hoja');
            return;
          }
          handlers.openNewDocument('cell');
          break;
        case 'newPowerPoint':
          if (!handlers.targetSpaceId) {
            toast.info('Abre una unidad o espacio para crear una presentación');
            return;
          }
          handlers.openNewDocument('slide');
          break;
      }
    };

    const onOpenDiagram = () => setDiagramOpen(true);
    const onOpenRemoteFetch = () => setRemoteFetchOpen(true);
    const onOpenScanner = () => setScannerOpen(true);

    window.addEventListener('nexdrive:mobile-action', onMobileAction);
    window.addEventListener('nexdrive:open-diagram', onOpenDiagram);
    window.addEventListener('nexdrive:open-remote-fetch', onOpenRemoteFetch);
    window.addEventListener('nexdrive:open-scanner', onOpenScanner);
    return () => {
      window.removeEventListener('nexdrive:mobile-action', onMobileAction);
      window.removeEventListener('nexdrive:open-diagram', onOpenDiagram);
      window.removeEventListener('nexdrive:open-remote-fetch', onOpenRemoteFetch);
      window.removeEventListener('nexdrive:open-scanner', onOpenScanner);
    };
  }, []);

  const viewTitle =
    view === 'recent'
      ? 'Recientes'
      : view === 'starred'
      ? 'Destacados'
      : view === 'shared_with_me'
      ? 'Compartido conmigo'
      : view === 'trash'
      ? 'Papelera'
      : activeSpace?.type === 'shared'
      ? activeSpace.name
      : 'Mi Unidad';

  const canCreateHere =
    view === 'files' &&
    Boolean(effectiveSpaceId) &&
    (activeSpace?.type === 'personal' ||
      activeSpace?.my_role === 'manager' ||
      activeSpace?.my_role === 'editor');

  const handleNavigateFolder = (nextFolderId: string | null) => {
    if (view !== 'files') {
      if (nextFolderId) {
        navigate(`/drive?folder=${nextFolderId}`);
      } else {
        navigate('/drive');
      }
      return;
    }
    if (nextFolderId) {
      setSearchParams({ folder: nextFolderId });
    } else {
      setSearchParams({});
    }
  };

  return (
    <AppShell activeSpaceId={effectiveSpaceId} activeFolderId={folderId}>
      {({
        activeSpaceId: shellSpaceId,
        createFolderOpen,
        setCreateFolderOpen,
        triggerFileUpload,
        triggerMediaUpload,
        triggerFolderUpload,
        openNewDocument,
      }) => {
        actionHandlersRef.current = {
          setCreateFolderOpen,
          triggerFileUpload,
          triggerMediaUpload,
          openNewDocument,
          targetSpaceId: shellSpaceId,
        };
        return (
          <>
          <FileExplorer
            title={viewTitle}
            view={view}
            spaceId={effectiveSpaceId}
            parentId={effectiveFolderId}
            activeTagId={activeTagId}
            onClearTagFilter={() => {
              const next = new URLSearchParams(searchParams);
              next.delete('tag');
              setSearchParams(next);
            }}
            onNavigateFolder={handleNavigateFolder}
            canCreateHere={canCreateHere}
            externalCreateFolderOpen={createFolderOpen}
            onExternalCreateFolderOpenChange={setCreateFolderOpen}
            onTriggerFileUpload={triggerFileUpload}
            onTriggerFolderUpload={triggerFolderUpload}
          />
          <Suspense fallback={null}>
            {diagramOpen && (
              <DiagramStudioModal
                open={diagramOpen}
                onClose={() => setDiagramOpen(false)}
                spaceId={defaultTargetSpaceId}
                parentId={effectiveSpaceId ? effectiveFolderId : null}
                folderLabel={diagramFolderLabel}
              />
            )}
            {remoteFetchOpen && (
              <RemoteFetchModal
                open={remoteFetchOpen}
                onOpenChange={setRemoteFetchOpen}
                spaceId={defaultTargetSpaceId}
                parentId={effectiveSpaceId ? effectiveFolderId : null}
              />
            )}
            {scannerOpen && (
              <DocumentScannerModal
                open={scannerOpen}
                spaceId={defaultTargetSpaceId}
                parentId={effectiveSpaceId ? effectiveFolderId : null}
                onClose={() => setScannerOpen(false)}
                onUploaded={() => {
                  void queryClient.invalidateQueries({ queryKey: ['nodes'] });
                }}
              />
            )}
          </Suspense>
          </>
        );
      }}
    </AppShell>
  );
};
