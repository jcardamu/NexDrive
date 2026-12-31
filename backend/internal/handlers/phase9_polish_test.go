package handlers

import (
	"context"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

func strPtr(s string) *string { return &s }

func TestSanitizeUserJobError(t *testing.T) {
	if got := sanitizeUserJobError(nil); got != nil {
		t.Fatalf("sanitizeUserJobError(nil) = %q, want nil", *got)
	}

	tests := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "empty string",
			in:   "",
			want: "",
		},
		{
			name: "whitespace only",
			in:   "   \t  ",
			want: "",
		},
		{
			name: "raw ghostscript missing in PATH",
			in:   `exec: "gs": executable file not found in $PATH`,
			want: "No se pudo procesar el PDF (herramienta temporalmente no disponible)",
		},
		{
			name: "raw qpdf failure with non-retryable prefix",
			in:   "non-retryable job error: qpdf failed: exit status 2",
			want: "No se pudo procesar el PDF (herramienta temporalmente no disponible)",
		},
		{
			name: "raw pdftoppm failure",
			in:   "non-retryable job error: pdftoppm failed: exit status 1",
			want: "No se pudo procesar el PDF (herramienta temporalmente no disponible)",
		},
		{
			name: "raw ffmpeg failure",
			in:   "ffmpeg failed: exit status 1",
			want: "No se pudo procesar el archivo multimedia en el servidor",
		},
		{
			name: "raw ffprobe missing",
			in:   `exec: "ffprobe": executable file not found in $PATH`,
			want: "No se pudo procesar el archivo multimedia en el servidor",
		},
		{
			name: "raw generic error containing gs substring in flags must not match PDF",
			in:   "non-retryable job error: missing flags: exit status 1",
			want: "Error interno al procesar el archivo",
		},
		{
			name: "raw PATH error without specific tool",
			in:   `exec: "convert": executable file not found in $PATH`,
			want: "Error interno al procesar el archivo",
		},
		{
			name: "raw gs failed",
			in:   "gs failed: invalid PDF xref",
			want: "No se pudo procesar el PDF (herramienta temporalmente no disponible)",
		},
		{
			name: "normal user-friendly Spanish message preserved and trimmed",
			in:   "  El archivo está protegido con contraseña.  ",
			want: "El archivo está protegido con contraseña.",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := sanitizeUserJobError(strPtr(tc.in))
			if got == nil {
				t.Fatalf("sanitizeUserJobError(%q) = nil, want %q", tc.in, tc.want)
			}
			if *got != tc.want {
				t.Fatalf("sanitizeUserJobError(%q) = %q, want %q", tc.in, *got, tc.want)
			}
		})
	}
}

func TestFormatTransferAuditTarget(t *testing.T) {
	tests := []struct {
		name         string
		op           string
		targetFolder string
		fileNames    []string
		want         string
	}{
		{
			name:         "single file move",
			op:           "move",
			targetFolder: "06-Merge-Destino",
			fileNames:    []string{"Proyectos"},
			want:         "Mover a «06-Merge-Destino»: Proyectos",
		},
		{
			name:         "multiple files copy deduplicated and trimmed",
			op:           "copy",
			targetFolder: "04-KeepBoth-Destino",
			fileNames:    []string{" doc.txt ", "DOC.TXT", "backup.tar.gz", ""},
			want:         "Copiar a «04-KeepBoth-Destino»: doc.txt, backup.tar.gz",
		},
		{
			name:         "more than three files shows overflow count",
			op:           "copy",
			targetFolder: "04-KeepBoth-Destino",
			fileNames:    []string{"a.txt", "b.txt", "c.txt", "d.txt", "e.txt"},
			want:         "Copiar a «04-KeepBoth-Destino»: a.txt, b.txt, c.txt (+2 más)",
		},
		{
			name:         "empty folder defaults to Mi Unidad",
			op:           "move",
			targetFolder: "   ",
			fileNames:    []string{"Informe.pdf"},
			want:         "Mover a «Mi Unidad»: Informe.pdf",
		},
		{
			name:         "no files omits colon suffix",
			op:           "move",
			targetFolder: "Archivos",
			fileNames:    nil,
			want:         "Mover a «Archivos»",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := formatTransferAuditTarget(tc.op, tc.targetFolder, tc.fileNames)
			if got != tc.want {
				t.Fatalf("formatTransferAuditTarget(%q, %q, %v) = %q, want %q",
					tc.op, tc.targetFolder, tc.fileNames, got, tc.want)
			}
			if auditUUIDRe.MatchString(got) {
				t.Fatalf("expected UUID-free target, got %q", got)
			}
		})
	}

	// Truncation <= 180 runes
	longNames := []string{
		strings.Repeat("documento-muy-largo-", 6) + ".pdf",
		strings.Repeat("respaldo-extra-largo-", 6) + ".tar.gz",
	}
	truncated := formatTransferAuditTarget("copy", "CarpetaDestinoExtremadamenteLarga", longNames)
	if n := utf8.RuneCountInString(truncated); n > maxTransferAuditTargetRunes {
		t.Fatalf("truncated rune length = %d, want <= %d: %q", n, maxTransferAuditTargetRunes, truncated)
	}
	if !strings.HasSuffix(truncated, "...") {
		t.Fatalf("expected truncated string to end with '...', got %q", truncated)
	}
}

func TestTransferAutoDuplicatedSummaryCounting(t *testing.T) {
	state := &transferExecState{}
	id1, id2, id3 := uuid.New(), uuid.New(), uuid.New()

	state.addItem(id1, &id1, "Informe (copia).pdf", "auto_duplicated", "")
	if state.summary.Succeeded != 1 || state.summary.Renamed != 0 {
		t.Fatalf("after auto_duplicated: summary = %+v, want succeeded=1 renamed=0", state.summary)
	}

	state.addItem(id2, &id2, "Informe (1).pdf", "renamed", "")
	if state.summary.Succeeded != 2 || state.summary.Renamed != 1 {
		t.Fatalf("after renamed: summary = %+v, want succeeded=2 renamed=1", state.summary)
	}

	state.addItem(id3, &id3, "Notas.txt", "copied", "")
	if state.summary.Succeeded != 3 || state.summary.Renamed != 1 {
		t.Fatalf("after copied: summary = %+v, want succeeded=3 renamed=1", state.summary)
	}
}

func TestEnrichAuditLogsZeroRawUUIDs(t *testing.T) {
	uid := uuid.New().String()
	nid := uuid.New().String()
	lid := uuid.New().String()
	sid := uuid.New().String()
	jid := uuid.New().String()
	arb := uuid.New().String()

	logs := []models.SecurityAuditLog{
		{
			EventType:      security.EventNodesTransferred,
			TargetResource: "transfer:move",
			MetadataJSON: map[string]any{
				"operation":     "move",
				"target_folder": "06-Merge-Destino",
				"file_names":    []string{"Proyectos"},
			},
		},
		{
			EventType:      security.EventNodesTransferred,
			TargetResource: "transfer:copy",
			MetadataJSON: map[string]any{
				"operation":     "copy",
				"target_folder": "04-KeepBoth-Destino",
				"file_names":    []any{"doc.txt", "backup.tar.gz", "a.png", "b.png"},
			},
		},
		{
			EventType:      security.EventNodesTransferred,
			TargetResource: "transfer:move",
			MetadataJSON:   map[string]any{},
		},
		{
			EventType:      security.EventNodesTransferred,
			TargetResource: "Mover a «Fotos»: Verano.jpg",
			MetadataJSON: map[string]any{
				"target_folder": "Fotos",
			},
		},
		{
			TargetResource: "user:" + uid,
			MetadataJSON:   map[string]any{},
		},
		{
			TargetResource: "user:" + uid,
			MetadataJSON:   map[string]any{"email": "ana@nexdrive.local"},
		},
		{
			TargetResource: "node:" + nid,
			MetadataJSON:   map[string]any{},
		},
		{
			TargetResource: "node:" + nid,
			MetadataJSON:   map[string]any{"name": "Presupuesto.xlsx"},
		},
		{
			TargetResource: "public_link:" + lid,
			MetadataJSON:   map[string]any{},
		},
		{
			TargetResource: "session:" + sid,
			MetadataJSON:   map[string]any{},
		},
		{
			TargetResource: "job:" + jid,
			MetadataJSON:   map[string]any{},
		},
		{
			TargetResource: arb,
			MetadataJSON:   map[string]any{"name": arb},
		},
		{
			TargetResource: "",
			MetadataJSON:   map[string]any{},
		},
	}

	var h Handler // Pool == nil
	h.enrichAuditLogs(context.Background(), logs)

	wants := []string{
		"Mover a «06-Merge-Destino»: Proyectos",
		"Copiar a «04-KeepBoth-Destino»: doc.txt, backup.tar.gz, a.png (+1 más)",
		"Mover a «Mi Unidad»",
		"Mover a «Fotos»: Verano.jpg",
		"Usuario eliminado",
		"ana@nexdrive.local",
		"Archivo eliminado",
		"Presupuesto.xlsx",
		"Enlace público",
		"Sesión",
		"Tarea",
		"Recurso del sistema",
		"Recurso del sistema",
	}

	for i, want := range wants {
		got := logs[i].TargetLabel
		if got != want {
			t.Errorf("logs[%d] (%q) TargetLabel = %q, want %q", i, logs[i].TargetResource, got, want)
		}
		if got == "" {
			t.Errorf("logs[%d] (%q) TargetLabel must not be empty", i, logs[i].TargetResource)
		}
		if auditUUIDRe.MatchString(got) {
			t.Errorf("logs[%d] (%q) TargetLabel contains raw UUID: %q", i, logs[i].TargetResource, got)
		}
	}
}

func TestFormatTransferAuditTargetWithMergeAndAdminActionLabels(t *testing.T) {
	gotMoveMerge := formatTransferAuditTargetWithMerge("move", "06-Merge-Destino", []string{"Proyectos"}, 1)
	if gotMoveMerge != "Mover (fusión) a «06-Merge-Destino»: Proyectos" {
		t.Fatalf("got %q", gotMoveMerge)
	}
	gotCopyMerge := formatTransferAuditTargetWithMerge("copy", "07-Lote-Destino", []string{"CarpetaMix", "ArchivoA.txt"}, 1)
	if gotCopyMerge != "Copiar (fusión) a «07-Lote-Destino»: CarpetaMix, ArchivoA.txt" {
		t.Fatalf("got %q", gotCopyMerge)
	}

	uid := uuid.New().String()
	logs := []models.SecurityAuditLog{
		{
			EventType:      security.EventAdminAction,
			TargetResource: "user:" + uid,
			MetadataJSON:   map[string]any{"action": "admin_delete_user"},
		},
		{
			EventType:      security.EventAdminAction,
			TargetResource: "user:" + uid,
			MetadataJSON:   map[string]any{"action": "admin_delete_user", "email": "viejo@ejemplo.com"},
		},
		{
			EventType:      security.EventNodesTransferred,
			TargetResource: "transfer:move",
			MetadataJSON: map[string]any{
				"operation":     "move",
				"target_folder": "06-Merge-Destino",
				"file_names":    []string{"Proyectos"},
				"merged":        float64(1),
			},
		},
	}

	var h Handler // Pool == nil
	h.enrichAuditLogs(context.Background(), logs)

	if logs[0].TargetLabel != "Eliminar usuario" {
		t.Errorf("logs[0] = %q, want %q", logs[0].TargetLabel, "Eliminar usuario")
	}
	if logs[1].TargetLabel != "Eliminar usuario (viejo@ejemplo.com)" {
		t.Errorf("logs[1] = %q, want %q", logs[1].TargetLabel, "Eliminar usuario (viejo@ejemplo.com)")
	}
	if logs[2].TargetLabel != "Mover (fusión) a «06-Merge-Destino»: Proyectos" {
		t.Errorf("logs[2] = %q, want %q", logs[2].TargetLabel, "Mover (fusión) a «06-Merge-Destino»: Proyectos")
	}
}
