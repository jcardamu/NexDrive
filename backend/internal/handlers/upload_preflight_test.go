package handlers

import (
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestExtractUploadFolderSegments(t *testing.T) {
	tests := []struct {
		name     string
		relPath  string
		filename string
		want     []string
		wantErr  bool
	}{
		{"empty relative path", "", "foto.jpg", []string{}, false},
		{"nested folder including filename", "CASA/EMASESA AGUA/foto.jpg", "foto.jpg", []string{"CASA", "EMASESA AGUA"}, false},
		{"case insensitive filename tail", "CASA/EMASESA AGUA/FOTO.JPG", "foto.jpg", []string{"CASA", "EMASESA AGUA"}, false},
		{"folder path without filename", "CASA/EMASESA AGUA", "foto.jpg", []string{"CASA", "EMASESA AGUA"}, false},
		{"single filename only in relPath", "foto.jpg", "foto.jpg", []string{}, false},
		{"windows separators", "CASA\\EMASESA AGUA\\foto.jpg", "foto.jpg", []string{"CASA", "EMASESA AGUA"}, false},
		{"reject parent traversal", "CASA/../secret.txt", "secret.txt", nil, true},
		{"reject leading slash", "/CASA/foto.jpg", "foto.jpg", nil, true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := extractUploadFolderSegments(tc.relPath, tc.filename)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for %q, got nil", tc.relPath)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error for %q: %v", tc.relPath, err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("extractUploadFolderSegments(%q, %q) = %v, want %v", tc.relPath, tc.filename, got, tc.want)
			}
		})
	}
}

func TestUploadPathKey(t *testing.T) {
	if got := uploadPathKey(nil); got != "" {
		t.Fatalf("nil path key = %q, want empty", got)
	}
	if got := uploadPathKey([]string{" CASA ", "EmasEsa Agua"}); got != "casa/emasesa agua" {
		t.Fatalf("path key = %q, want %q", got, "casa/emasesa agua")
	}
}

func TestClassifyUploadConflict(t *testing.T) {
	sha := "abcdef123456"
	now := time.Now().UTC()

	t.Run("identical file sha256", func(t *testing.T) {
		node := uploadExistingNode{
			ID:        uuid.New(),
			Name:      "contrato.pdf",
			IsFolder:  false,
			SizeBytes: 2048,
			Sha256:    &sha,
			UpdatedAt: now,
		}
		cType, reason, identical, allowed := classifyUploadConflict(node, 2048, "ABCDEF123456")
		if cType != "file_vs_file" || reason != "name_collision" || !identical {
			t.Fatalf("got (%q, %q, %v), want file_vs_file/name_collision/true", cType, reason, identical)
		}
		want := []string{"replace_version", "keep_both", "skip"}
		if !reflect.DeepEqual(allowed, want) {
			t.Fatalf("allowed = %v, want %v", allowed, want)
		}
	})

	t.Run("different content same size", func(t *testing.T) {
		node := uploadExistingNode{
			ID:        uuid.New(),
			Name:      "contrato.pdf",
			IsFolder:  false,
			SizeBytes: 2048,
			Sha256:    &sha,
			UpdatedAt: now,
		}
		_, _, identical, _ := classifyUploadConflict(node, 2048, "999999")
		if identical {
			t.Fatal("expected identical=false when sha differs")
		}
	})

	t.Run("different size ignores sha match", func(t *testing.T) {
		node := uploadExistingNode{
			ID:        uuid.New(),
			Name:      "contrato.pdf",
			IsFolder:  false,
			SizeBytes: 2048,
			Sha256:    &sha,
			UpdatedAt: now,
		}
		_, _, identical, _ := classifyUploadConflict(node, 1024, sha)
		if identical {
			t.Fatal("expected identical=false when size differs")
		}
	})

	t.Run("missing sha stays non-identical", func(t *testing.T) {
		node := uploadExistingNode{
			ID:        uuid.New(),
			Name:      "contrato.pdf",
			IsFolder:  false,
			SizeBytes: 2048,
			Sha256:    nil,
			UpdatedAt: now,
		}
		_, _, identical, _ := classifyUploadConflict(node, 2048, sha)
		if identical {
			t.Fatal("expected identical=false when target sha is nil")
		}
	})

	t.Run("target is folder", func(t *testing.T) {
		node := uploadExistingNode{
			ID:        uuid.New(),
			Name:      "fotos",
			IsFolder:  true,
			UpdatedAt: now,
		}
		cType, reason, identical, allowed := classifyUploadConflict(node, 123, "")
		if cType != "type_mismatch" || reason != "target_is_folder" || identical {
			t.Fatalf("got (%q, %q, %v), want type_mismatch/target_is_folder/false", cType, reason, identical)
		}
		want := []string{"keep_both", "skip"}
		if !reflect.DeepEqual(allowed, want) {
			t.Fatalf("allowed = %v, want %v", allowed, want)
		}
	})
}
