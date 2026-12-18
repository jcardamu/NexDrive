package jobs

import (
	"context"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

type stubProcessor struct {
	typ     string
	enabled bool
}

func (s *stubProcessor) Type() string { return s.typ }
func (s *stubProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               s.typ,
		Name:               s.typ,
		Description:        "stub",
		SupportedMimeTypes: []string{"*/*"},
		Enabled:            s.enabled,
	}
}
func (s *stubProcessor) Process(_ context.Context, _ ProcessRequest) (ProcessResult, error) {
	return ProcessResult{}, nil
}

func TestProcessorRegistry(t *testing.T) {
	reg := NewProcessorRegistry()
	reg.Register(&stubProcessor{typ: "z.last", enabled: true})
	reg.Register(&stubProcessor{typ: "a.first", enabled: false})

	list := reg.List()
	if len(list) != 2 {
		t.Fatalf("expected 2 processors, got %d", len(list))
	}
	if list[0].Type != "a.first" || list[1].Type != "z.last" {
		t.Fatalf("expected sorted processors, got %+v", list)
	}
	if _, ok := reg.Get("a.first"); !ok {
		t.Fatal("expected to find a.first")
	}
	if _, ok := reg.Get("missing"); ok {
		t.Fatal("expected missing processor lookup to return false")
	}
}

func TestIsPreviewableMimeAndResizeFit(t *testing.T) {
	for _, mt := range []string{"image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp", "image/tiff", "application/pdf"} {
		if !IsPreviewableMime(mt) {
			t.Fatalf("expected %s to be previewable", mt)
		}
	}
	for _, mt := range []string{"text/plain", "video/mp4", "application/zip"} {
		if IsPreviewableMime(mt) {
			t.Fatalf("expected %s not to be previewable", mt)
		}
	}

	landscape := image.NewRGBA(image.Rect(0, 0, 1200, 600))
	r1 := ResizeFit(landscape, 300)
	if r1.Bounds().Dx() != 300 || r1.Bounds().Dy() != 150 {
		t.Fatalf("unexpected landscape resize: %v", r1.Bounds())
	}

	portrait := image.NewRGBA(image.Rect(0, 0, 400, 800))
	r2 := ResizeFit(portrait, 300)
	if r2.Bounds().Dx() != 150 || r2.Bounds().Dy() != 300 {
		t.Fatalf("unexpected portrait resize: %v", r2.Bounds())
	}

	small := image.NewRGBA(image.Rect(0, 0, 120, 90))
	r3 := ResizeFit(small, 300)
	if r3.Bounds().Dx() != 120 || r3.Bounds().Dy() != 90 {
		t.Fatalf("small image should not be upscaled: %v", r3.Bounds())
	}
}

func TestThumbnailGenerateFromFile(t *testing.T) {
	dir := t.TempDir()
	srcPNG := filepath.Join(dir, "input.png")
	dstWebP := filepath.Join(dir, "out.webp")

	img := image.NewRGBA(image.Rect(0, 0, 900, 450))
	for y := 0; y < 450; y++ {
		for x := 0; x < 900; x++ {
			img.Set(x, y, color.RGBA{R: 20, G: 120, B: 220, A: 255})
		}
	}
	f, err := os.Create(srcPNG)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, img); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	var encodedLen int
	gen := &ThumbnailGenerator{
		MaxDim: 300,
		EncodeWebP: func(_ context.Context, pngBytes []byte, dstPath string) error {
			encodedLen = len(pngBytes)
			return os.WriteFile(dstPath, pngBytes, 0o644)
		},
	}

	if err := gen.GenerateFromFile(context.Background(), srcPNG, "image/png", dstWebP); err != nil {
		t.Fatalf("GenerateFromFile: %v", err)
	}
	if encodedLen == 0 {
		t.Fatal("expected resized PNG bytes to be passed to WebP encoder")
	}
	if _, err := os.Stat(dstWebP); err != nil {
		t.Fatalf("expected output thumbnail file: %v", err)
	}
}
