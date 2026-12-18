import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  FolderOpen,
  HardDrive,
  Loader2,
  Plus,
  Settings,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatBytes } from '@/lib/format';
import { AppShell } from '@/components/layout/AppShell';
import { Dialog } from '@/components/ui/Dialog';
import type { Space, UserSummary } from '@/types/api';

export const SpacesPage: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newQuotaGb, setNewQuotaGb] = useState('');
  const [creating, setCreating] = useState(false);

  const [managingSpace, setManagingSpace] = useState<Space | null>(null);
  const [editName, setEditName] = useState('');
  const [editQuotaGb, setEditQuotaGb] = useState('');
  const [savingSpace, setSavingSpace] = useState(false);

  const [userQuery, setUserQuery] = useState('');
  const [newMemberRole, setNewMemberRole] = useState<'manager' | 'editor' | 'viewer'>('editor');

  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: () => api.listSpaces(),
  });

  const membersQuery = useQuery({
    queryKey: ['space-members', managingSpace?.id],
    queryFn: () => api.listSpaceMembers(managingSpace!.id),
    enabled: Boolean(managingSpace),
  });

  const usersSearchQuery = useQuery({
    queryKey: ['users-search', userQuery],
    queryFn: () => api.searchUsers(userQuery.trim(), 8),
    enabled: Boolean(managingSpace) && userQuery.trim().length >= 1,
  });

  const spaces = spacesQuery.data?.items ?? [];

  const handleCreateSpace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    try {
      const quotaBytes =
        newQuotaGb.trim() && Number(newQuotaGb) > 0
          ? Math.round(Number(newQuotaGb) * 1024 * 1024 * 1024)
          : null;
      await api.createSpace({
        name: newName.trim(),
        storage_quota_bytes: quotaBytes,
      });
      toast.success('Espacio compartido creado');
      setNewName('');
      setNewQuotaGb('');
      setCreateOpen(false);
      await queryClient.invalidateQueries({ queryKey: ['spaces'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al crear espacio');
    } finally {
      setCreating(false);
    }
  };

  const openManage = (space: Space) => {
    setManagingSpace(space);
    setEditName(space.name);
    setEditQuotaGb(
      space.storage_quota_bytes && space.storage_quota_bytes > 0
        ? String(+(space.storage_quota_bytes / (1024 * 1024 * 1024)).toFixed(2))
        : ''
    );
    setUserQuery('');
  };

  const handleSaveSpaceSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!managingSpace) return;
    setSavingSpace(true);
    try {
      const quotaBytes =
        editQuotaGb.trim() && Number(editQuotaGb) > 0
          ? Math.round(Number(editQuotaGb) * 1024 * 1024 * 1024)
          : null;
      const updated = await api.updateSpace(managingSpace.id, {
        name: editName.trim(),
        storage_quota_bytes: quotaBytes,
      });
      setManagingSpace(updated);
      toast.success('Espacio actualizado');
      await queryClient.invalidateQueries({ queryKey: ['spaces'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al actualizar espacio');
    } finally {
      setSavingSpace(false);
    }
  };

  const handleDeleteSpace = async (space: Space) => {
    if (
      !window.confirm(
        `¿Eliminar el espacio "${space.name}" y todos sus archivos permanentemente?`
      )
    ) {
      return;
    }
    try {
      await api.deleteSpace(space.id);
      setManagingSpace(null);
      toast.success('Espacio eliminado');
      await queryClient.invalidateQueries({ queryKey: ['spaces'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al eliminar espacio');
    }
  };

  const handleAddMember = async (u: UserSummary) => {
    if (!managingSpace) return;
    try {
      await api.addSpaceMember(managingSpace.id, {
        user_id: u.id,
        role: newMemberRole,
      });
      setUserQuery('');
      toast.success(`${u.name} añadido al espacio`);
      await queryClient.invalidateQueries({
        queryKey: ['space-members', managingSpace.id],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo añadir miembro');
    }
  };

  const handleUpdateMemberRole = async (
    userId: string,
    role: 'manager' | 'editor' | 'viewer'
  ) => {
    if (!managingSpace) return;
    try {
      await api.updateSpaceMember(managingSpace.id, userId, { role });
      toast.success('Rol actualizado');
      await queryClient.invalidateQueries({
        queryKey: ['space-members', managingSpace.id],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al cambiar rol');
    }
  };

  const handleRemoveMember = async (userId: string) => {
    if (!managingSpace) return;
    try {
      await api.removeSpaceMember(managingSpace.id, userId);
      toast.success('Miembro eliminado');
      await queryClient.invalidateQueries({
        queryKey: ['space-members', managingSpace.id],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al eliminar miembro');
    }
  };

  const memberIds = new Set(
    (membersQuery.data?.items ?? []).map((m) => m.user_id)
  );
  const candidateUsers = (usersSearchQuery.data?.items ?? []).filter(
    (u) => !memberIds.has(u.id)
  );

  return (
    <AppShell>
      {() => (
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl font-bold tracking-tight">Espacios</h1>
              <p className="text-sm text-muted-foreground">
                Gestiona tu unidad personal y los espacios compartidos de equipo.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-medium shadow-sm hover:opacity-95"
            >
              <Plus className="w-4 h-4" />
              Nuevo espacio compartido
            </button>
          </div>

          {spacesQuery.isLoading ? (
            <div className="py-16 flex items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="w-5 h-5 animate-spin" /> Cargando espacios...
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {spaces.map((space) => {
                const quota = space.storage_quota_bytes;
                const pct =
                  quota && quota > 0
                    ? Math.min(100, Math.round((space.storage_used_bytes / quota) * 100))
                    : 0;
                const isManager =
                  space.type === 'shared' && space.my_role === 'manager';

                return (
                  <div
                    key={space.id}
                    className="rounded-2xl border bg-card p-5 flex flex-col justify-between gap-4 hover:shadow-md transition-shadow"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-11 h-11 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                            {space.type === 'personal' ? (
                              <HardDrive className="w-5 h-5" />
                            ) : (
                              <Users className="w-5 h-5" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <h3 className="font-semibold text-base truncate">
                              {space.type === 'personal' ? 'Mi Unidad' : space.name}
                            </h3>
                            <p className="text-xs text-muted-foreground">
                              {space.type === 'personal'
                                ? 'Espacio personal'
                                : `Espacio compartido · Rol: ${space.my_role ?? 'miembro'}`}
                            </p>
                          </div>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex justify-between text-xs text-muted-foreground">
                          <span>{formatBytes(space.storage_used_bytes)} usados</span>
                          <span>
                            {quota && quota > 0 ? formatBytes(quota) : 'Ilimitado'}
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                          <div
                            className="h-full bg-primary rounded-full"
                            style={{
                              width: quota && quota > 0 ? `${Math.max(3, pct)}%` : '15%',
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-2 border-t">
                      <button
                        type="button"
                        onClick={() =>
                          navigate(
                            space.type === 'personal'
                              ? '/drive'
                              : `/drive/spaces/${space.id}`
                          )
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary/10 text-primary text-xs font-medium hover:bg-primary/20"
                      >
                        <FolderOpen className="w-3.5 h-3.5" /> Abrir archivos
                      </button>

                      {isManager && (
                        <button
                          type="button"
                          onClick={() => openManage(space)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent"
                        >
                          <Settings className="w-3.5 h-3.5" /> Gestionar
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Create Shared Space Modal */}
          <Dialog
            open={createOpen}
            onOpenChange={setCreateOpen}
            title="Nuevo espacio compartido"
            maxWidthClass="max-w-md"
          >
            <form onSubmit={handleCreateSpace} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">
                  Nombre del espacio
                </label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Ej. Ingeniería, Marketing, Finanzas..."
                  className="w-full rounded-xl border bg-background px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">
                  Cuota de almacenamiento en GB (vacío = ilimitado)
                </label>
                <input
                  type="number"
                  min={0}
                  step="0.5"
                  value={newQuotaGb}
                  onChange={(e) => setNewQuotaGb(e.target.value)}
                  placeholder="Ej. 50"
                  className="w-full rounded-xl border bg-background px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={creating || !newName.trim()}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
                >
                  {creating && <Loader2 className="w-4 h-4 animate-spin" />}
                  Crear espacio
                </button>
              </div>
            </form>
          </Dialog>

          {/* Manage Shared Space Modal */}
          <Dialog
            open={Boolean(managingSpace)}
            onOpenChange={(o) => {
              if (!o) setManagingSpace(null);
            }}
            title={`Gestionar "${managingSpace?.name ?? ''}"`}
            maxWidthClass="max-w-2xl"
          >
            {managingSpace && (
              <div className="space-y-6">
                <form onSubmit={handleSaveSpaceSettings} className="space-y-3 border-b pb-5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-muted-foreground mb-1">
                        Nombre
                      </label>
                      <input
                        type="text"
                        required
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-muted-foreground mb-1">
                        Cuota en GB (vacío = ilimitado)
                      </label>
                      <input
                        type="number"
                        min={0}
                        step="0.5"
                        value={editQuotaGb}
                        onChange={(e) => setEditQuotaGb(e.target.value)}
                        className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                      />
                    </div>
                  </div>
                  <div className="flex items-center justify-between pt-1">
                    <button
                      type="button"
                      onClick={() => void handleDeleteSpace(managingSpace)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-destructive hover:bg-destructive/10"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Eliminar espacio
                    </button>
                    <button
                      type="submit"
                      disabled={savingSpace}
                      className="inline-flex items-center gap-2 px-4 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-medium"
                    >
                      {savingSpace && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      Guardar ajustes
                    </button>
                  </div>
                </form>

                {/* Members */}
                <div className="space-y-3">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Miembros del espacio
                  </h4>
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <input
                        type="text"
                        value={userQuery}
                        onChange={(e) => setUserQuery(e.target.value)}
                        placeholder="Buscar usuario para añadir..."
                        className="w-full rounded-xl border bg-background px-3 py-2 text-xs"
                      />
                      {userQuery.trim().length >= 1 && (
                        <div className="absolute left-0 right-0 top-full mt-1 z-20 rounded-xl border bg-popover shadow-xl max-h-44 overflow-y-auto divide-y">
                          {candidateUsers.length === 0 ? (
                            <p className="p-3 text-xs text-muted-foreground">Sin coincidencias</p>
                          ) : (
                            candidateUsers.map((u) => (
                              <button
                                key={u.id}
                                type="button"
                                onClick={() => void handleAddMember(u)}
                                className="w-full flex items-center justify-between px-3 py-2 text-left hover:bg-accent text-xs"
                              >
                                <div>
                                  <p className="font-medium">{u.name}</p>
                                  <p className="text-muted-foreground">{u.email}</p>
                                </div>
                                <UserPlus className="w-4 h-4 text-primary" />
                              </button>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                    <select
                      value={newMemberRole}
                      onChange={(e) =>
                        setNewMemberRole(
                          e.target.value as 'manager' | 'editor' | 'viewer'
                        )
                      }
                      className="rounded-xl border bg-background px-3 py-2 text-xs"
                    >
                      <option value="viewer">Lector</option>
                      <option value="editor">Editor</option>
                      <option value="manager">Gestor</option>
                    </select>
                  </div>

                  <div className="rounded-xl border divide-y bg-muted/20">
                    {membersQuery.isLoading ? (
                      <div className="p-4 text-xs text-muted-foreground">Cargando miembros...</div>
                    ) : (
                      (membersQuery.data?.items ?? []).map((member) => (
                        <div
                          key={member.user_id}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-medium truncate">{member.user.name}</p>
                            <p className="text-muted-foreground truncate">{member.user.email}</p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <select
                              value={member.role}
                              onChange={(e) =>
                                void handleUpdateMemberRole(
                                  member.user_id,
                                  e.target.value as 'manager' | 'editor' | 'viewer'
                                )
                              }
                              className="rounded-lg border bg-background px-2 py-1 text-xs"
                            >
                              <option value="viewer">Lector</option>
                              <option value="editor">Editor</option>
                              <option value="manager">Gestor</option>
                            </select>
                            <button
                              type="button"
                              onClick={() => void handleRemoveMember(member.user_id)}
                              className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-accent"
                              title="Quitar miembro"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}
          </Dialog>
        </div>
      )}
    </AppShell>
  );
};
