package handlers

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

func TestResolveGeoLocation(t *testing.T) {
	cases := []struct {
		ip   string
		want string
	}{
		{"127.0.0.1", "Red local"},
		{"127.0.0.1:8080", "Red local"},
		{"::1", "Red local"},
		{"[::1]:443", "Red local"},
		{"10.0.0.42", "Red local"},
		{"172.16.5.10", "Red local"},
		{"192.168.1.100", "Red local"},
		{"169.254.169.254", "Red local"},
		{"0.0.0.0", "Red local"},
		{"8.8.8.8", ""},
		{"1.1.1.1:443", ""},
		{"2606:4700:4700::1111", ""},
		{"", ""},
		{"not-an-ip", ""},
	}
	for _, tc := range cases {
		if got := resolveGeoLocation(tc.ip); got != tc.want {
			t.Errorf("resolveGeoLocation(%q) = %q, want %q", tc.ip, got, tc.want)
		}
	}
}

func TestValidateExternalWebhookURLAntiSSRF(t *testing.T) {
	bad := []string{
		"",
		"ftp://example.com/hook",
		"http://localhost:8080/hook",
		"http://127.0.0.1/hook",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/hook",
		"http://192.168.1.10/hook",
		"http://172.16.0.5/hook",
		"http://[::1]/hook",
		"https://internal.localhost/hook",
	}
	for _, u := range bad {
		if err := validateExternalWebhookURL(u); err == nil {
			t.Errorf("expected SSRF rejection for %q, got nil", u)
		}
	}
	good := []string{
		"https://discord.com/api/webhooks/123/abc",
		"https://ntfy.sh/nexdrive-alerts",
		"https://api.telegram.org/bot123:abc/sendMessage",
	}
	for _, u := range good {
		if err := validateExternalWebhookURL(u); err != nil {
			t.Errorf("expected valid webhook URL %q, got err: %v", u, err)
		}
	}
}

func TestVaultTokenRoundtrip(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef")
	uid := uuid.New()

	tok, jti, exp, err := signVaultToken(secret, uid, 5*time.Minute)
	if err != nil {
		t.Fatalf("signVaultToken failed: %v", err)
	}
	if jti == "" {
		t.Fatal("expected non-empty jti")
	}
	if time.Until(exp) < 4*time.Minute {
		t.Fatalf("unexpected expiry %v", exp)
	}

	gotUID, gotJTI, _, err := parseVaultToken(secret, tok)
	if err != nil {
		t.Fatalf("parseVaultToken failed: %v", err)
	}
	if gotUID != uid || gotJTI != jti {
		t.Fatalf("roundtrip mismatch: got (%v, %s), want (%v, %s)", gotUID, gotJTI, uid, jti)
	}

	// Wrong secret must fail
	if _, _, _, err := parseVaultToken([]byte("wrong-secret-0123456789abcdef0123"), tok); err == nil {
		t.Fatal("expected error with wrong secret")
	}

	// Expired token must fail
	past := time.Now().UTC().Add(-5 * time.Minute)
	expiredClaims := vaultClaims{
		Typ: vaultTokenTyp,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    vaultTokenIssuer,
			Subject:   uid.String(),
			ID:        uuid.NewString(),
			IssuedAt:  jwt.NewNumericDate(past.Add(-5 * time.Minute)),
			ExpiresAt: jwt.NewNumericDate(past),
		},
	}
	expiredTok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, expiredClaims).SignedString(secret)
	if err != nil {
		t.Fatalf("sign expired token failed: %v", err)
	}
	if _, _, _, err := parseVaultToken(secret, expiredTok); err == nil {
		t.Fatal("expected error for expired vault token")
	}
	if _, _, _, err := parseVaultToken(secret, ""); err == nil {
		t.Fatal("expected error for empty token")
	}

	// Wrong typ claim must fail
	wrongTypClaims := expiredClaims
	wrongTypClaims.Typ = "access"
	wrongTypClaims.ExpiresAt = jwt.NewNumericDate(time.Now().UTC().Add(5 * time.Minute))
	wrongTypTok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, wrongTypClaims).SignedString(secret)
	if err != nil {
		t.Fatalf("sign wrong-typ token failed: %v", err)
	}
	if _, _, _, err := parseVaultToken(secret, wrongTypTok); err == nil {
		t.Fatal("expected error for wrong token typ")
	}
}

func TestAppPasswordHashAndFormat(t *testing.T) {
	pw1, err := generateAppPassword()
	if err != nil {
		t.Fatalf("generateAppPassword failed: %v", err)
	}
	pw2, err := generateAppPassword()
	if err != nil {
		t.Fatalf("generateAppPassword 2 failed: %v", err)
	}
	if len(pw1) != appPasswordLen {
		t.Fatalf("expected length %d, got %d", appPasswordLen, len(pw1))
	}
	if pw1 == pw2 {
		t.Fatal("expected distinct random app passwords")
	}
	h1 := hashAppPassword(pw1)
	h2 := hashAppPassword(pw2)
	if len(h1) != 64 || h1 == h2 || h1 != hashAppPassword(pw1) {
		t.Fatalf("unexpected SHA-256 hash behavior: %s vs %s", h1, h2)
	}
}

func TestCleanWebDAVPath(t *testing.T) {
	cases := []struct {
		raw     string
		want    []string
		wantErr bool
	}{
		{"/webdav", []string{}, false},
		{"/webdav/", []string{}, false},
		{"/webdav/Docs/Report.pdf", []string{"Docs", "Report.pdf"}, false},
		{"/webdav/My%20Folder/file%201.txt", []string{"My Folder", "file 1.txt"}, false},
		{"/webdav/../secret", nil, true},
		{"/webdav/a/../../etc/passwd", nil, true},
		{"/webdav/a/./b", nil, true},
		{"/webdav/a%2f..%2fb", nil, true},
		{"/webdav/foo\\bar", nil, true},
		{"/webdav/foo\x00bar", nil, true},
		{"/webdav/foo%00bar", nil, true},
	}
	for _, tc := range cases {
		got, err := cleanWebDAVPath(tc.raw)
		if tc.wantErr {
			if err == nil {
				t.Errorf("cleanWebDAVPath(%q) expected error, got %v", tc.raw, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("cleanWebDAVPath(%q) unexpected error: %v", tc.raw, err)
			continue
		}
		if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("cleanWebDAVPath(%q) = %v, want %v", tc.raw, got, tc.want)
		}
	}
}

// buildMinimalCOSEEC2P256 encodes a P-256 public key into minimal CBOR COSE_Key format:
// { 1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x (32B), -3: y (32B) }
func buildMinimalCOSEEC2P256(pub *ecdsa.PublicKey) []byte {
	pad32 := func(b []byte) []byte {
		out := make([]byte, 32)
		copy(out[32-len(b):], b)
		return out
	}
	cborNeg := func(v int64) byte {
		return byte(0x20 | (-1 - v))
	}
	cborBytes32 := func(b []byte) []byte {
		out := []byte{0x58, 32} // major 2, len in next byte = 32
		return append(out, pad32(b)...)
	}

	var buf []byte
	buf = append(buf, 0xa5)          // map(5)
	buf = append(buf, 0x01, 0x02)    // 1: 2 (kty=EC2)
	buf = append(buf, 0x03, cborNeg(-7)) // 3: -7 (alg=ES256)
	buf = append(buf, cborNeg(-1), 0x01) // -1: 1 (crv=P-256)
	buf = append(buf, cborNeg(-2))
	buf = append(buf, cborBytes32(pub.X.Bytes())...)
	buf = append(buf, cborNeg(-3))
	buf = append(buf, cborBytes32(pub.Y.Bytes())...)
	return buf
}

func TestCOSEEC2P256AndWebAuthnSignatureVerification(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey failed: %v", err)
	}

	coseBytes := buildMinimalCOSEEC2P256(&priv.PublicKey)
	parsedPub, alg, err := parseCOSEPublicKey(coseBytes)
	if err != nil {
		t.Fatalf("parseCOSEPublicKey failed: %v", err)
	}
	if alg != -7 {
		t.Fatalf("expected ES256 alg -7, got %d", alg)
	}
	ecPub, ok := parsedPub.(*ecdsa.PublicKey)
	if !ok || !ecPub.Equal(&priv.PublicKey) {
		t.Fatal("parsed COSE public key does not match generated P-256 key")
	}

	challenge := base64.RawURLEncoding.EncodeToString([]byte("test-webauthn-challenge-12345678"))
	cdJSON, _ := json.Marshal(map[string]string{
		"type":      "webauthn.get",
		"challenge": challenge,
		"origin":    "https://drive.example.com",
	})
	if _, err := verifyClientDataJSON(cdJSON, "webauthn.get", challenge, []string{"https://drive.example.com"}); err != nil {
		t.Fatalf("verifyClientDataJSON failed: %v", err)
	}
	if _, err := verifyClientDataJSON(cdJSON, "webauthn.get", challenge, []string{"https://evil.example.com"}); err == nil {
		t.Fatal("expected origin mismatch rejection")
	}

	rpIDHash := sha256.Sum256([]byte("drive.example.com"))
	authData := make([]byte, 37)
	copy(authData[0:32], rpIDHash[:])
	authData[32] = 0x05 // UP | UV
	binary.BigEndian.PutUint32(authData[33:37], 42)

	ad, err := parseAuthenticatorData(authData)
	if err != nil {
		t.Fatalf("parseAuthenticatorData failed: %v", err)
	}
	if ad.signCount != 42 || ad.flags != 0x05 {
		t.Fatalf("unexpected authenticatorData fields: %+v", ad)
	}

	cdHash := sha256.Sum256(cdJSON)
	signed := append(append([]byte(nil), authData...), cdHash[:]...)
	digest := sha256.Sum256(signed)
	sig, err := ecdsa.SignASN1(rand.Reader, priv, digest[:])
	if err != nil {
		t.Fatalf("SignASN1 failed: %v", err)
	}

	if err := verifyWebAuthnSignature(coseBytes, authData, cdJSON, sig); err != nil {
		t.Fatalf("verifyWebAuthnSignature failed: %v", err)
	}

	// Tampered clientDataJSON must fail signature verification
	tamperedCD := append([]byte(nil), cdJSON...)
	tamperedCD[len(tamperedCD)-2] = 'X'
	if err := verifyWebAuthnSignature(coseBytes, authData, tamperedCD, sig); err == nil {
		t.Fatal("expected signature verification failure on tampered clientDataJSON")
	}
}

func TestWebDAVRouterAcceptsWebDAVMethods(t *testing.T) {
	router := (&Handler{}).Router()

	for _, target := range []string{"/webdav", "/webdav/"} {
		req := httptest.NewRequest(http.MethodOptions, target, nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Errorf("OPTIONS %s: got status %d, want %d", target, rec.Code, http.StatusOK)
		}
		if got := rec.Header().Get("DAV"); got != "1" {
			t.Errorf("OPTIONS %s: DAV header = %q, want %q", target, got, "1")
		}
		allow := rec.Header().Get("Allow")
		for _, method := range []string{"PROPFIND", "MKCOL", "MOVE", "COPY", "PROPPATCH"} {
			if !strings.Contains(allow, method) {
				t.Errorf("OPTIONS %s: Allow header %q missing %s", target, allow, method)
			}
		}
	}

	unauthCases := []struct {
		method string
		target string
	}{
		{"PROPFIND", "/webdav"},
		{"PROPFIND", "/webdav/"},
		{"PROPPATCH", "/webdav/a.txt"},
		{"MKCOL", "/webdav/dir"},
		{"MOVE", "/webdav/a"},
		{"COPY", "/webdav/a"},
	}
	for _, tc := range unauthCases {
		req := httptest.NewRequest(tc.method, tc.target, nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s: got status %d, want %d", tc.method, tc.target, rec.Code, http.StatusUnauthorized)
		}
		if auth := rec.Header().Get("WWW-Authenticate"); !strings.HasPrefix(auth, "Basic ") {
			t.Errorf("%s %s: WWW-Authenticate = %q, want prefix %q", tc.method, tc.target, auth, "Basic ")
		}
	}
}
