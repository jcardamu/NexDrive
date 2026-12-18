package security

import (
	"net/http"
	"path/filepath"
	"strings"
)

var dangerousExtensions = map[string]bool{
	".svg":   true,
	".svgz":  true,
	".html":  true,
	".htm":   true,
	".xhtml": true,
	".xht":   true,
	".xml":   true,
	".xsl":   true,
	".xslt":  true,
	".js":    true,
	".mjs":   true,
	".cjs":   true,
	".swf":   true,
	".htc":   true,
	".mhtml": true,
	".mht":   true,
	".shtml": true,
	".shtm":  true,
	".wasm":  true,
}

var dangerousMimeTypes = map[string]bool{
	"image/svg+xml":                 true,
	"text/html":                     true,
	"application/xhtml+xml":         true,
	"text/xml":                      true,
	"application/xml":               true,
	"application/rss+xml":           true,
	"application/atom+xml":          true,
	"application/xslt+xml":          true,
	"text/javascript":               true,
	"application/javascript":        true,
	"application/x-javascript":      true,
	"text/ecmascript":               true,
	"application/ecmascript":        true,
	"application/x-shockwave-flash": true,
	"application/wasm":              true,
	"multipart/related":             true,
}

// IsDangerousInlineFile reports whether filename extension or mimeType can execute scripts
// or active content in a browser (svg, html, htm, xhtml, xml, js, mjs, swf, or matching MIME).
func IsDangerousInlineFile(filename, mimeType string) bool {
	ext := strings.ToLower(strings.TrimSpace(filepath.Ext(strings.TrimSpace(filename))))
	if dangerousExtensions[ext] {
		return true
	}

	baseMime := strings.ToLower(strings.TrimSpace(strings.SplitN(mimeType, ";", 2)[0]))
	if baseMime == "" {
		return false
	}
	if dangerousMimeTypes[baseMime] {
		return true
	}
	if strings.Contains(baseMime, "svg") || strings.HasSuffix(baseMime, "+xml") {
		return true
	}
	return false
}

// ApplySafeFileHeaders sets:
//   - X-Content-Type-Options: nosniff
//   - Content-Security-Policy: default-src 'none'; sandbox;
//
// and returns effectiveInline = false whenever IsDangerousInlineFile(filename, mimeType) is true,
// forcing Content-Disposition: attachment even if ?inline=true was requested.
// Preserves caller's Cache-Control (e.g. "no-cache" and ?v= version cache busting).
func ApplySafeFileHeaders(w http.ResponseWriter, filename, mimeType string, requestedInline bool) (effectiveInline bool) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox;")
	if IsDangerousInlineFile(filename, mimeType) {
		return false
	}
	return requestedInline
}

// SecurityHeadersMiddleware strips X-Powered-By and enforces baseline API security headers.
func SecurityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Del("X-Powered-By")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
		next.ServeHTTP(w, r)
	})
}
