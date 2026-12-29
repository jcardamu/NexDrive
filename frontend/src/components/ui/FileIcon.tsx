import React, { useEffect, useState } from 'react';
import {
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
} from 'lucide-react';
import { cn, getFileCategory } from '@/lib/format';
import { useAuthenticatedBlobUrl } from '@/lib/authenticatedMedia';
import type { DriveNode } from '@/types/api';

interface FileIconProps {
  node: Pick<DriveNode, 'id' | 'name' | 'mime_type' | 'is_folder' | 'thumbnail_status'>;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

export const FileTypeIcon: React.FC<FileIconProps> = ({
  node,
  size = 'md',
  className,
}) => {
  const category = getFileCategory(node.mime_type, node.name, node.is_folder);
  const iconSize =
    size === 'sm' ? 'w-4 h-4' : size === 'lg' ? 'w-10 h-10' : 'w-5 h-5';

  switch (category) {
    case 'folder':
      return <Folder className={cn(iconSize, 'text-amber-500 fill-amber-500/20', className)} />;
    case 'image':
      return <FileImage className={cn(iconSize, 'text-rose-500', className)} />;
    case 'video':
      return <FileVideo className={cn(iconSize, 'text-purple-500', className)} />;
    case 'audio':
      return <FileAudio className={cn(iconSize, 'text-emerald-500', className)} />;
    case 'pdf':
      return <FileText className={cn(iconSize, 'text-red-500', className)} />;
    case 'markdown':
    case 'code':
      return <FileCode2 className={cn(iconSize, 'text-sky-500', className)} />;
    case 'archive':
      return <FileArchive className={cn(iconSize, 'text-orange-500', className)} />;
    case 'document':
      return <FileSpreadsheet className={cn(iconSize, 'text-blue-500', className)} />;
    default:
      return <File className={cn(iconSize, 'text-slate-400', className)} />;
  }
};

interface NodeThumbnailProps {
  node: DriveNode;
  thumbnailUrl?: string;
  className?: string;
}

export const NodeThumbnail: React.FC<NodeThumbnailProps> = ({
  node,
  thumbnailUrl,
  className,
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [thumbnailUrl, node.thumbnail_status, node.current_version_id, node.updated_at]);

  const isPendingImage =
    !node.is_folder &&
    node.thumbnail_status === 'pending' &&
    Boolean(node.mime_type) &&
    node.mime_type.startsWith('image/');

  const canAttemptThumb =
    !node.is_folder &&
    node.thumbnail_status === 'ready' &&
    Boolean(thumbnailUrl) &&
    !imgFailed;
  const { src: resolvedSrc, error: thumbError } = useAuthenticatedBlobUrl(
    canAttemptThumb ? thumbnailUrl : null
  );

  if (isPendingImage) {
    return (
      <div
        className={cn(
          'w-full h-full flex items-center justify-center bg-muted/60 animate-pulse',
          className
        )}
        aria-label="Generando miniatura"
      >
        <FileImage className="w-9 h-9 text-slate-400 dark:text-slate-500" />
      </div>
    );
  }

  if (canAttemptThumb && resolvedSrc && !thumbError) {
    return (
      <img
        key={resolvedSrc}
        src={resolvedSrc}
        alt={node.name}
        loading="lazy"
        decoding="async"
        onError={() => setImgFailed(true)}
        className={cn('w-full h-full object-cover', className)}
      />
    );
  }

  return (
    <div className={cn('w-full h-full flex items-center justify-center bg-muted/40', className)}>
      <FileTypeIcon node={node} size="lg" />
    </div>
  );
};
