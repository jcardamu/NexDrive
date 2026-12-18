import React from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/api/client';
import { AppShell } from '@/components/layout/AppShell';
import { FileExplorer } from '@/components/explorer/FileExplorer';
import type { DriveView } from '@/types/api';

interface DrivePageProps {
  view: DriveView;
}

export const DrivePage: React.FC<DrivePageProps> = ({ view }) => {
  const { spaceId: routeSpaceId } = useParams<{ spaceId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const folderId = searchParams.get('folder');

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
        createFolderOpen,
        setCreateFolderOpen,
        triggerFileUpload,
        triggerFolderUpload,
      }) => (
        <FileExplorer
          title={viewTitle}
          view={view}
          spaceId={effectiveSpaceId}
          parentId={view === 'files' ? folderId : null}
          onNavigateFolder={handleNavigateFolder}
          canCreateHere={canCreateHere}
          externalCreateFolderOpen={createFolderOpen}
          onExternalCreateFolderOpenChange={setCreateFolderOpen}
          onTriggerFileUpload={triggerFileUpload}
          onTriggerFolderUpload={triggerFolderUpload}
        />
      )}
    </AppShell>
  );
};
