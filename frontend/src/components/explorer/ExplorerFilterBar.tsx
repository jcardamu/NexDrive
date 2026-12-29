import React, { useMemo } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  ArrowUpDown,
  Calendar,
  Check,
  ChevronDown,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Filter,
  Folder,
  HardDrive,
  Search,
  Star,
  Tag as TagIcon,
  X,
} from 'lucide-react';
import {
  countByCategory,
  DATE_PRESET_OPTIONS,
  EMPTY_EXPLORER_FILTERS,
  FILTER_CATEGORY_META,
  hasActiveExplorerFilters,
  SIZE_PRESET_OPTIONS,
  type ExplorerFilterState,
  type FilterCategory,
  type FilterDatePreset,
  type FilterSizePreset,
} from '@/lib/explorerFilters';
import type { DriveNode, SortField, SortOrder, Tag } from '@/types/api';

interface ExplorerFilterBarProps {
  filters: ExplorerFilterState;
  onChange: (next: ExplorerFilterState) => void;
  rawItems: DriveNode[];
  filteredCount: number;
  tags: Tag[];
  activeTagId?: string | null;
  onClearActiveTag?: () => void;
  sort: SortField;
  order: SortOrder;
  onSortChange: (sort: SortField, order: SortOrder) => void;
  view: string;
}

const CATEGORY_ICON: Record<FilterCategory, React.FC<{ className?: string }>> = {
  folder: Folder,
  image: FileImage,
  pdf: FileText,
  document: FileSpreadsheet,
  code: FileCode2,
  video: FileVideo,
  audio: FileAudio,
  archive: FileArchive,
};

const SORT_OPTIONS: Array<{ field: SortField; order: SortOrder; label: string }> = [
  { field: 'name', order: 'asc', label: 'Nombre (A–Z)' },
  { field: 'name', order: 'desc', label: 'Nombre (Z–A)' },
  { field: 'updated_at', order: 'desc', label: 'Más recientes' },
  { field: 'updated_at', order: 'asc', label: 'Más antiguos' },
  { field: 'size', order: 'desc', label: 'Mayor tamaño' },
  { field: 'size', order: 'asc', label: 'Menor tamaño' },
];

export const ExplorerFilterBar: React.FC<ExplorerFilterBarProps> = ({
  filters,
  onChange,
  rawItems,
  filteredCount,
  tags,
  activeTagId,
  onClearActiveTag,
  sort,
  order,
  onSortChange,
  view,
}) => {
  const categoryCounts = useMemo(() => countByCategory(rawItems), [rawItems]);
  const hasAnyFilter = hasActiveExplorerFilters(filters, activeTagId);

  const activeTagObj = activeTagId ? tags.find((t) => t.id === activeTagId) : null;
  const activeDateOption = DATE_PRESET_OPTIONS.find((o) => o.id === filters.datePreset);
  const activeSizeOption = SIZE_PRESET_OPTIONS.find((o) => o.id === filters.sizePreset);
  const currentSortLabel =
    SORT_OPTIONS.find((o) => o.field === sort && o.order === order)?.label ?? 'Ordenar';

  const toggleType = (cat: FilterCategory) => {
    const exists = filters.types.includes(cat);
    const nextTypes = exists
      ? filters.types.filter((t) => t !== cat)
      : [...filters.types, cat];
    onChange({ ...filters, types: nextTypes });
  };

  const toggleTag = (tagId: string) => {
    const exists = filters.tagIds.includes(tagId);
    const nextTagIds = exists
      ? filters.tagIds.filter((id) => id !== tagId)
      : [...filters.tagIds, tagId];
    onChange({ ...filters, tagIds: nextTagIds });
  };

  const clearAll = () => {
    onChange(EMPTY_EXPLORER_FILTERS);
    if (activeTagId && onClearActiveTag) onClearActiveTag();
  };

  const pillBase =
    'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-xl border text-xs font-medium whitespace-nowrap transition-colors focus:outline-none focus:ring-2 focus:ring-primary/30';
  const pillInactive = 'bg-background hover:bg-accent text-foreground/90 border-border';
  const pillActive =
    'bg-primary/15 border-primary/40 text-primary hover:bg-primary/20';

  const typeLabel =
    filters.types.length === 0
      ? 'Tipo'
      : filters.types.length === 1
      ? FILTER_CATEGORY_META.find((m) => m.id === filters.types[0])?.shortLabel ?? 'Tipo'
      : `Tipo (${filters.types.length})`;

  const tagLabel =
    filters.tagIds.length === 0
      ? 'Etiqueta'
      : filters.tagIds.length === 1
      ? tags.find((t) => t.id === filters.tagIds[0])?.name ?? 'Etiqueta'
      : `Etiquetas (${filters.tagIds.length})`;

  return (
    <div
      data-testid="explorer-filter-bar"
      className="px-3 sm:px-5 py-2 border-b bg-muted/20 space-y-2"
    >
      {/* Primary visual filter row */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Tipo (multi-select with live counts) */}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              data-testid="filter-type-trigger"
              className={`${pillBase} ${filters.types.length > 0 ? pillActive : pillInactive}`}
            >
              <Filter className="w-3.5 h-3.5 opacity-80" />
              <span>{typeLabel}</span>
              <ChevronDown className="w-3.5 h-3.5 opacity-60" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              sideOffset={6}
              align="start"
              className="z-50 w-56 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl text-xs"
            >
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                Filtrar por tipo
              </div>
              {FILTER_CATEGORY_META.map((cat) => {
                const Icon = CATEGORY_ICON[cat.id];
                const checked = filters.types.includes(cat.id);
                const count = categoryCounts[cat.id];
                return (
                  <DropdownMenu.CheckboxItem
                    key={cat.id}
                    checked={checked}
                    onSelect={(e) => {
                      e.preventDefault();
                      toggleType(cat.id);
                    }}
                    className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none data-[state=checked]:bg-primary/10"
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <Icon className={`w-4 h-4 shrink-0 ${cat.colorClass}`} />
                      <span className="truncate font-medium">{cat.label}</span>
                    </span>
                    <span className="flex items-center gap-1.5 shrink-0">
                      <span className="text-[11px] tabular-nums text-muted-foreground">
                        {count}
                      </span>
                      <span
                        className={`w-4 h-4 rounded border flex items-center justify-center ${
                          checked
                            ? 'bg-primary border-primary text-primary-foreground'
                            : 'border-muted-foreground/30'
                        }`}
                      >
                        {checked && <Check className="w-3 h-3 stroke-[3]" />}
                      </span>
                    </span>
                  </DropdownMenu.CheckboxItem>
                );
              })}
              {filters.types.length > 0 && (
                <>
                  <DropdownMenu.Separator className="my-1 h-px bg-border" />
                  <DropdownMenu.Item
                    onSelect={() => onChange({ ...filters, types: [] })}
                    className="px-2.5 py-1.5 rounded-lg text-center text-destructive hover:bg-destructive/10 cursor-pointer focus:outline-none font-medium"
                  >
                    Quitar filtro de tipo
                  </DropdownMenu.Item>
                </>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        {/* Modificado (date preset) */}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              data-testid="filter-date-trigger"
              className={`${pillBase} ${filters.datePreset !== 'any' ? pillActive : pillInactive}`}
            >
              <Calendar className="w-3.5 h-3.5 opacity-80" />
              <span>
                {filters.datePreset === 'any'
                  ? 'Modificado'
                  : activeDateOption?.shortLabel ?? 'Modificado'}
              </span>
              <ChevronDown className="w-3.5 h-3.5 opacity-60" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              sideOffset={6}
              align="start"
              className="z-50 w-48 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl text-xs"
            >
              <DropdownMenu.RadioGroup
                value={filters.datePreset}
                onValueChange={(v) =>
                  onChange({ ...filters, datePreset: v as FilterDatePreset })
                }
              >
                {DATE_PRESET_OPTIONS.map((opt) => (
                  <DropdownMenu.RadioItem
                    key={opt.id}
                    value={opt.id}
                    className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none data-[state=checked]:bg-primary/10 data-[state=checked]:text-primary font-medium"
                  >
                    <span>{opt.label}</span>
                    {filters.datePreset === opt.id && <Check className="w-3.5 h-3.5" />}
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        {/* Tamaño (size bucket) */}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              data-testid="filter-size-trigger"
              className={`${pillBase} ${filters.sizePreset !== 'any' ? pillActive : pillInactive}`}
            >
              <HardDrive className="w-3.5 h-3.5 opacity-80" />
              <span>
                {filters.sizePreset === 'any'
                  ? 'Tamaño'
                  : activeSizeOption?.shortLabel ?? 'Tamaño'}
              </span>
              <ChevronDown className="w-3.5 h-3.5 opacity-60" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              sideOffset={6}
              align="start"
              className="z-50 w-48 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl text-xs"
            >
              <DropdownMenu.RadioGroup
                value={filters.sizePreset}
                onValueChange={(v) =>
                  onChange({ ...filters, sizePreset: v as FilterSizePreset })
                }
              >
                {SIZE_PRESET_OPTIONS.map((opt) => (
                  <DropdownMenu.RadioItem
                    key={opt.id}
                    value={opt.id}
                    className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none data-[state=checked]:bg-primary/10 data-[state=checked]:text-primary font-medium"
                  >
                    <span>{opt.label}</span>
                    {filters.sizePreset === opt.id && <Check className="w-3.5 h-3.5" />}
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        {/* Etiqueta (multi-select, shown when tags exist) */}
        {tags.length > 0 && (
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-testid="filter-tag-trigger"
                className={`${pillBase} ${filters.tagIds.length > 0 ? pillActive : pillInactive}`}
              >
                <TagIcon className="w-3.5 h-3.5 opacity-80" />
                <span>{tagLabel}</span>
                <ChevronDown className="w-3.5 h-3.5 opacity-60" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                sideOffset={6}
                align="start"
                className="z-50 w-52 max-h-64 overflow-y-auto rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl text-xs"
              >
                {tags.map((tag) => {
                  const checked = filters.tagIds.includes(tag.id);
                  return (
                    <DropdownMenu.CheckboxItem
                      key={tag.id}
                      checked={checked}
                      onSelect={(e) => {
                        e.preventDefault();
                        toggleTag(tag.id);
                      }}
                      className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none data-[state=checked]:bg-primary/10"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: tag.color || '#2563eb' }}
                        />
                        <span className="truncate font-medium">{tag.name}</span>
                      </span>
                      <span
                        className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 ${
                          checked
                            ? 'bg-primary border-primary text-primary-foreground'
                            : 'border-muted-foreground/30'
                        }`}
                      >
                        {checked && <Check className="w-3 h-3 stroke-[3]" />}
                      </span>
                    </DropdownMenu.CheckboxItem>
                  );
                })}
                {filters.tagIds.length > 0 && (
                  <>
                    <DropdownMenu.Separator className="my-1 h-px bg-border" />
                    <DropdownMenu.Item
                      onSelect={() => onChange({ ...filters, tagIds: [] })}
                      className="px-2.5 py-1.5 rounded-lg text-center text-destructive hover:bg-destructive/10 cursor-pointer focus:outline-none font-medium"
                    >
                      Quitar etiquetas
                    </DropdownMenu.Item>
                  </>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        )}

        {/* Destacados one-click toggle */}
        {view !== 'starred' && (
          <button
            type="button"
            data-testid="filter-starred-toggle"
            onClick={() => onChange({ ...filters, starredOnly: !filters.starredOnly })}
            className={`${pillBase} ${
              filters.starredOnly
                ? 'bg-amber-500/15 border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20'
                : pillInactive
            }`}
          >
            <Star
              className={`w-3.5 h-3.5 ${
                filters.starredOnly ? 'fill-amber-500 text-amber-500' : 'opacity-80'
              }`}
            />
            <span>Destacados</span>
          </button>
        )}

        {/* Ordenar dropdown */}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              data-testid="filter-sort-trigger"
              className={`${pillBase} ${pillInactive}`}
            >
              <ArrowUpDown className="w-3.5 h-3.5 opacity-80" />
              <span className="hidden sm:inline">{currentSortLabel}</span>
              <span className="sm:hidden">Ordenar</span>
              <ChevronDown className="w-3.5 h-3.5 opacity-60" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              sideOffset={6}
              align="start"
              className="z-50 w-48 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl text-xs"
            >
              {SORT_OPTIONS.map((opt) => {
                const selected = sort === opt.field && order === opt.order;
                return (
                  <DropdownMenu.Item
                    key={`${opt.field}-${opt.order}`}
                    onSelect={() => onSortChange(opt.field, opt.order)}
                    className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none font-medium ${
                      selected ? 'bg-primary/10 text-primary' : ''
                    }`}
                  >
                    <span>{opt.label}</span>
                    {selected && <Check className="w-3.5 h-3.5" />}
                  </DropdownMenu.Item>
                );
              })}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        {/* Compact plain-text name search (pushed right on desktop) */}
        <div className="relative flex-1 min-w-[160px] max-w-xs ml-auto">
          <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            data-testid="filter-name-input"
            value={filters.text}
            onChange={(e) => onChange({ ...filters, text: e.target.value })}
            placeholder="Filtrar por nombre..."
            className="w-full h-8 pl-8 pr-7 rounded-xl border bg-background text-xs focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
          {filters.text && (
            <button
              type="button"
              onClick={() => onChange({ ...filters, text: '' })}
              aria-label="Borrar texto de filtro"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-accent text-muted-foreground"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Active filter summary pills */}
      {hasAnyFilter && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-muted-foreground tabular-nums mr-1">
            Mostrando <strong className="text-foreground">{filteredCount}</strong> de{' '}
            {rawItems.length}
          </span>

          {activeTagObj && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/15 text-primary border border-primary/30 font-medium">
              <span
                className="w-2 h-2 rounded-full"
                style={{ backgroundColor: activeTagObj.color || '#2563eb' }}
              />
              {activeTagObj.name}
              {onClearActiveTag && (
                <button
                  type="button"
                  onClick={onClearActiveTag}
                  aria-label={`Quitar etiqueta ${activeTagObj.name}`}
                  className="hover:opacity-70"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </span>
          )}

          {filters.types.map((cat) => {
            const meta = FILTER_CATEGORY_META.find((m) => m.id === cat);
            return (
              <span
                key={cat}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/15 text-primary border border-primary/30 font-medium"
              >
                {meta?.label ?? cat}
                <button
                  type="button"
                  onClick={() => toggleType(cat)}
                  aria-label={`Quitar filtro ${meta?.label ?? cat}`}
                  className="hover:opacity-70"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            );
          })}

          {filters.datePreset !== 'any' && activeDateOption && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/15 text-primary border border-primary/30 font-medium">
              {activeDateOption.label}
              <button
                type="button"
                onClick={() => onChange({ ...filters, datePreset: 'any' })}
                aria-label="Quitar filtro de fecha"
                className="hover:opacity-70"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          )}

          {filters.sizePreset !== 'any' && activeSizeOption && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/15 text-primary border border-primary/30 font-medium">
              {activeSizeOption.label}
              <button
                type="button"
                onClick={() => onChange({ ...filters, sizePreset: 'any' })}
                aria-label="Quitar filtro de tamaño"
                className="hover:opacity-70"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          )}

          {filters.tagIds.map((tid) => {
            const tag = tags.find((t) => t.id === tid);
            if (!tag) return null;
            return (
              <span
                key={tid}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/15 text-primary border border-primary/30 font-medium"
              >
                <span
                  className="w-2 h-2 rounded-full"
                  style={{ backgroundColor: tag.color || '#2563eb' }}
                />
                {tag.name}
                <button
                  type="button"
                  onClick={() => toggleTag(tid)}
                  aria-label={`Quitar etiqueta ${tag.name}`}
                  className="hover:opacity-70"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            );
          })}

          {filters.starredOnly && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 font-medium">
              <Star className="w-3 h-3 fill-amber-500 text-amber-500" />
              Destacados
              <button
                type="button"
                onClick={() => onChange({ ...filters, starredOnly: false })}
                aria-label="Quitar filtro de destacados"
                className="hover:opacity-70"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          )}

          {filters.text.trim() && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-muted text-foreground border font-medium">
              “{filters.text.trim()}”
              <button
                type="button"
                onClick={() => onChange({ ...filters, text: '' })}
                aria-label="Quitar búsqueda por texto"
                className="hover:opacity-70"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          )}

          <button
            type="button"
            data-testid="filter-clear-all"
            onClick={clearAll}
            className="ml-auto px-2 py-0.5 rounded-full text-destructive hover:bg-destructive/10 font-medium transition-colors"
          >
            Limpiar filtros
          </button>
        </div>
      )}
    </div>
  );
};
