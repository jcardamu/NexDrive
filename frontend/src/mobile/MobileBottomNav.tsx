import React from 'react';
import {
  Camera,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  FolderPlus,
  HardDrive,
  ImagePlus,
  ListChecks,
  Plus,
  Presentation,
  QrCode,
  ScanLine,
  Server,
  Share2,
  Upload,
  User,
  WifiOff,
  X,
} from 'lucide-react';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import type { MobileNavTab } from './types';

interface MobileBottomNavProps {
  activeTab: MobileNavTab;
  fabOpen: boolean;
  onSelectTab: (tab: MobileNavTab) => void;
  onToggleFab: (open: boolean) => void;
  onAction: (
    action:
      | 'uploadMedia'
      | 'uploadFile'
      | 'scanDocument'
      | 'newFolder'
      | 'newMarkdown'
      | 'newWord'
      | 'newExcel'
      | 'newPowerPoint'
      | 'qrScanner'
      | 'offlineFiles'
      | 'photoBackup'
      | 'serverSwitcher'
  ) => void;
}

const NAV_ITEMS: Array<{ id: MobileNavTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'drive', label: 'Unidad', icon: HardDrive },
  { id: 'spaces', label: 'Espacios', icon: FolderOpen },
  { id: 'shared', label: 'Compartido', icon: Share2 },
  { id: 'jobs', label: 'Tareas', icon: ListChecks },
  { id: 'account', label: 'Cuenta', icon: User },
];

export const MobileBottomNav: React.FC<MobileBottomNavProps> = ({
  activeTab,
  fabOpen,
  onSelectTab,
  onToggleFab,
  onAction,
}) => {
  const officeEnabled = useCapabilitiesStore((s) => s.officeEnabled);

  const runAction = (action: Parameters<MobileBottomNavProps['onAction']>[0]) => {
    onToggleFab(false);
    onAction(action);
  };

  return (
    <>
      {/* Floating '+' FAB above bottom navigation bar */}
      <button
        type="button"
        onClick={() => onToggleFab(!fabOpen)}
        aria-label={fabOpen ? 'Cerrar menú de creación' : 'Crear o subir'}
        style={{
          bottom: 'calc(4.6rem + env(safe-area-inset-bottom))',
        }}
        className={`fixed right-4 z-40 w-14 h-14 rounded-2xl shadow-lg flex items-center justify-center transition-transform active:scale-95 ${
          fabOpen
            ? 'bg-muted text-foreground rotate-45'
            : 'bg-primary text-primary-foreground'
        }`}
      >
        {fabOpen ? <X className="w-6 h-6" /> : <Plus className="w-7 h-7" />}
      </button>

      {/* Fixed Bottom Navigation Bar */}
      <nav
        aria-label="Navegación móvil principal"
        className="fixed bottom-0 inset-x-0 z-30 border-t bg-card/95 backdrop-blur-md"
        style={{
          paddingBottom: 'env(safe-area-inset-bottom)',
          paddingLeft: 'env(safe-area-inset-left)',
          paddingRight: 'env(safe-area-inset-right)',
        }}
      >
        <div className="grid grid-cols-5 h-16">
          {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
            const isActive = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelectTab(id)}
                className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors ${
                  isActive ? 'text-primary' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <div
                  className={`px-3 py-1 rounded-full transition-colors ${
                    isActive ? 'bg-primary/12' : ''
                  }`}
                >
                  <Icon className="w-5 h-5" />
                </div>
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Action Bottom Sheet */}
      {fabOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-end"
          onClick={() => onToggleFab(false)}
        >
          <div
            className="w-full rounded-t-3xl bg-card text-card-foreground border-t shadow-2xl px-4 pt-3 space-y-4 max-h-[82vh] overflow-y-auto"
            style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-10 h-1 rounded-full bg-muted-foreground/30 mx-auto" />
            <div className="flex items-center justify-between px-1">
              <h2 className="text-base font-semibold">Acciones rápidas</h2>
              <button
                type="button"
                onClick={() => onToggleFab(false)}
                className="p-1.5 rounded-full hover:bg-accent text-muted-foreground"
                aria-label="Cerrar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Primary Upload / Capture Grid */}
            <div className="grid grid-cols-3 gap-2.5">
              <button
                type="button"
                onClick={() => runAction('uploadMedia')}
                className="flex flex-col items-center gap-2 p-3.5 rounded-2xl bg-secondary/70 hover:bg-secondary text-center"
              >
                <ImagePlus className="w-6 h-6 text-primary" />
                <span className="text-xs font-medium leading-tight">Subir foto o vídeo</span>
              </button>
              <button
                type="button"
                onClick={() => runAction('uploadFile')}
                className="flex flex-col items-center gap-2 p-3.5 rounded-2xl bg-secondary/70 hover:bg-secondary text-center"
              >
                <Upload className="w-6 h-6 text-primary" />
                <span className="text-xs font-medium leading-tight">Subir archivo</span>
              </button>
              <button
                type="button"
                onClick={() => runAction('scanDocument')}
                className="flex flex-col items-center gap-2 p-3.5 rounded-2xl bg-primary/10 hover:bg-primary/20 text-center border border-primary/20"
              >
                <ScanLine className="w-6 h-6 text-primary" />
                <span className="text-xs font-semibold text-primary leading-tight">
                  Escanear → PDF
                </span>
              </button>
            </div>

            {/* Create Documents */}
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground px-1">
                Crear nuevo
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => runAction('newFolder')}
                  className="min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl border hover:bg-accent text-sm"
                >
                  <FolderPlus className="w-4 h-4 text-amber-500" />
                  <span>Nueva carpeta</span>
                </button>
                <button
                  type="button"
                  onClick={() => runAction('newMarkdown')}
                  className="min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl border hover:bg-accent text-sm"
                >
                  <FileCode2 className="w-4 h-4 text-sky-500" />
                  <span>Nota Markdown</span>
                </button>
                {officeEnabled && (
                  <>
                    <button
                      type="button"
                      onClick={() => runAction('newWord')}
                      className="min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl border hover:bg-accent text-sm"
                    >
                      <FileText className="w-4 h-4 text-blue-600" />
                      <span>Word (.docx)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => runAction('newExcel')}
                      className="min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl border hover:bg-accent text-sm"
                    >
                      <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
                      <span>Excel (.xlsx)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => runAction('newPowerPoint')}
                      className="min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl border hover:bg-accent text-sm col-span-2"
                    >
                      <Presentation className="w-4 h-4 text-orange-500" />
                      <span>Presentación (.pptx)</span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Mobile Tools */}
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground px-1">
                Herramientas móviles
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => runAction('qrScanner')}
                  className="min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl border hover:bg-accent text-sm"
                >
                  <QrCode className="w-4 h-4 text-primary" />
                  <span>Aprobar login QR</span>
                </button>
                <button
                  type="button"
                  onClick={() => runAction('offlineFiles')}
                  className="min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl border hover:bg-accent text-sm"
                >
                  <WifiOff className="w-4 h-4 text-indigo-500" />
                  <span>Archivos offline</span>
                </button>
                <button
                  type="button"
                  onClick={() => runAction('photoBackup')}
                  className="min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl border hover:bg-accent text-sm"
                >
                  <Camera className="w-4 h-4 text-pink-500" />
                  <span>Copia de fotos</span>
                </button>
                <button
                  type="button"
                  onClick={() => runAction('serverSwitcher')}
                  className="min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl border hover:bg-accent text-sm"
                >
                  <Server className="w-4 h-4 text-emerald-500" />
                  <span>Cambiar servidor</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
