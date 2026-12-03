package api

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/furlpay/mobilecloud/control-plane/internal/jwtutil"
	"github.com/furlpay/mobilecloud/control-plane/internal/ledger"
	"github.com/furlpay/mobilecloud/control-plane/internal/registry"
)

// --- test PKI helpers ---

type testCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

func newTestCA(t *testing.T) *testCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("ca key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "furlpay-test-ca"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IsCA:                  true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("ca cert: %v", err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("parse ca: %v", err)
	}
	return &testCA{cert: cert, key: key}
}

func (ca *testCA) issue(t *testing.T, cn string, server bool) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("client key: %v", err)
	}
	eku := []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}
	if server {
		eku = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: cn},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  eku,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatalf("issue cert: %v", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		t.Fatalf("keypair: %v", err)
	}
	return pair
}

func startServer(t *testing.T, ca *testCA, clientCN string) (*httptest.Server, *http.Client, *registry.Registry) {
	t.Helper()
	reg := registry.New(35 * time.Second)
	led := ledger.New()
	key, err := jwtutil.GenerateKey()
	if err != nil {
		t.Fatalf("signing key: %v", err)
	}
	signer := jwtutil.NewSigner(key, "test-key", 5*time.Minute)
	srv := New(reg, led, signer, slog.New(slog.NewTextHandler(io.Discard, nil)))

	pool := x509.NewCertPool()
	pool.AddCert(ca.cert)

	ts := httptest.NewUnstartedServer(srv.Handler())
	ts.TLS = &tls.Config{
		MinVersion: tls.VersionTLS13,
		ClientAuth: tls.RequireAndVerifyClientCert,
		ClientCAs:  pool,
	}
	ts.StartTLS()

	client := ts.Client()
	tr := client.Transport.(*http.Transport)
	tc := tr.TLSClientConfig.Clone()
	tc.MinVersion = tls.VersionTLS13
	if clientCN != "" {
		tc.Certificates = []tls.Certificate{ca.issue(t, clientCN, false)}
	}
	tr.TLSClientConfig = tc
	return ts, client, reg
}

func doJSON(t *testing.T, client *http.Client, method, url, token string, body any) (int, map[string]any, error) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, rdr)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	out := map[string]any{}
	_ = json.Unmarshal(raw, &out)
	return res.StatusCode, out, nil
}

// --- tests ---

func TestHeartbeatSuccessAndTokenScopes(t *testing.T) {
	ca := newTestCA(t)
	ts, client, _ := startServer(t, ca, "pc-1")
	defer ts.Close()

	code, out, err := doJSON(t, client, http.MethodPost, ts.URL+"/v1/nodes/heartbeat", "", map[string]any{
		"node_id": "pc-1", "platform": "windows-11", "role": "primary",
		"healthy": true, "cf_tunnel_up": true, "timestamp": time.Now().Unix(),
	})
	if err != nil {
		t.Fatalf("heartbeat: %v", err)
	}
	if code != http.StatusOK {
		t.Fatalf("expected 200, got %d (%v)", code, out)
	}
	if out["ttl_sec"].(float64) != 300 {
		t.Fatalf("expected ttl_sec 300, got %v", out["ttl_sec"])
	}
	tok, _ := out["token"].(string)
	if tok == "" {
		t.Fatalf("expected a token, got %v", out)
	}
	scopes, _ := out["allowed_scopes"].([]any)
	if len(scopes) != 3 {
		t.Fatalf("expected 3 scopes for primary, got %v", scopes)
	}
	if _, hasLedger := out["ledger"]; hasLedger {
		t.Fatal("unexpected ledger field")
	}
}

func TestHeartbeatCNMismatchRejected(t *testing.T) {
	ca := newTestCA(t)
	ts, client, _ := startServer(t, ca, "attacker")
	defer ts.Close()

	code, out, err := doJSON(t, client, http.MethodPost, ts.URL+"/v1/nodes/heartbeat", "", map[string]any{
		"node_id": "pc-1", "platform": "windows-11", "role": "primary",
		"healthy": true, "cf_tunnel_up": true, "timestamp": time.Now().Unix(),
	})
	if err != nil {
		t.Fatalf("heartbeat: %v", err)
	}
	if code != http.StatusForbidden {
		t.Fatalf("expected 403 on CN mismatch, got %d (%v)", code, out)
	}
	if out["error"] != "node_id_cn_mismatch" {
		t.Fatalf("expected node_id_cn_mismatch, got %v", out)
	}
}

func TestHeartbeatUnknownRoleRejected(t *testing.T) {
	ca := newTestCA(t)
	ts, client, _ := startServer(t, ca, "pc-1")
	defer ts.Close()

	code, out, _ := doJSON(t, client, http.MethodPost, ts.URL+"/v1/nodes/heartbeat", "", map[string]any{
		"node_id": "pc-1", "platform": "windows-11", "role": "superuser",
		"healthy": true, "cf_tunnel_up": true,
	})
	if code != http.StatusBadRequest || out["error"] != "unknown_role" {
		t.Fatalf("expected unknown_role 400, got %d (%v)", code, out)
	}
}

func TestRegisterThenTopology(t *testing.T) {
	ca := newTestCA(t)
	ts, client, _ := startServer(t, ca, "pc-1")
	defer ts.Close()

	code, _, err := doJSON(t, client, http.MethodPost, ts.URL+"/v1/nodes/register", "", map[string]any{
		"node_id": "pc-1", "platform": "windows-11", "role": "primary",
	})
	if err != nil || code != http.StatusCreated {
		t.Fatalf("register: code=%d err=%v", code, err)
	}
	code, out, err := doJSON(t, client, http.MethodGet, ts.URL+"/v1/nodes/topology", "", nil)
	if err != nil || code != http.StatusOK {
		t.Fatalf("topology: code=%d err=%v", code, err)
	}
	nodes, _ := out["nodes"].([]any)
	if len(nodes) != 1 {
		t.Fatalf("expected 1 node, got %v", out["nodes"])
	}
}

func TestLedgerScopeIsolation(t *testing.T) {
	ca := newTestCA(t)
	ts, client, _ := startServer(t, ca, "pc-1")
	defer ts.Close()

	// Primary node gets a token WITHOUT the ledger scope.
	_, hb, err := doJSON(t, client, http.MethodPost, ts.URL+"/v1/nodes/heartbeat", "", map[string]any{
		"node_id": "pc-1", "platform": "windows-11", "role": "primary", "healthy": true, "cf_tunnel_up": true,
	})
	if err != nil {
		t.Fatalf("heartbeat: %v", err)
	}
	token := hb["token"].(string)

	code, out, err := doJSON(t, client, http.MethodPost, ts.URL+"/v1/ledger/intents", token, map[string]any{
		"idempotency_key": "idem-1", "kind": "PAYMENT_INTENT", "amount_cents": 2500, "currency": "USD", "origin_node": "pc-1",
	})
	if err != nil {
		t.Fatalf("intent: %v", err)
	}
	if code != http.StatusForbidden || out["error"] != "scope_denied" {
		t.Fatalf("expected scope_denied 403, got %d (%v)", code, out)
	}
}

func TestLedgerIntentIdempotent(t *testing.T) {
	ca := newTestCA(t)
	ts, client, _ := startServer(t, ca, "cloud-1")
	defer ts.Close()

	_, hb, err := doJSON(t, client, http.MethodPost, ts.URL+"/v1/nodes/heartbeat", "", map[string]any{
		"node_id": "cloud-1", "platform": "cloud", "role": "cloud-ledger", "healthy": true, "cf_tunnel_up": true,
	})
	if err != nil {
		t.Fatalf("heartbeat: %v", err)
	}
	token := hb["token"].(string)
	if token == "" {
		t.Fatal("expected a scoped token for cloud-ledger")
	}

	body := map[string]any{
		"idempotency_key": "idem-42", "kind": "PAYMENT_INTENT", "amount_cents": 1999, "currency": "EUR", "origin_node": "cloud-1",
	}
	code1, out1, err := doJSON(t, client, http.MethodPost, ts.URL+"/v1/ledger/intents", token, body)
	if err != nil {
		t.Fatalf("first intent: %v", err)
	}
	if code1 != http.StatusCreated || out1["status"] != "settled" {
		t.Fatalf("expected 201 settled, got %d (%v)", code1, out1)
	}

	code2, out2, err := doJSON(t, client, http.MethodPost, ts.URL+"/v1/ledger/intents", token, body)
	if err != nil {
		t.Fatalf("replay intent: %v", err)
	}
	if code2 != http.StatusOK {
		t.Fatalf("expected 200 on idempotent replay, got %d (%v)", code2, out2)
	}
	if out1["seq"] != out2["seq"] {
		t.Fatalf("expected identical seq, got %v vs %v", out1["seq"], out2["seq"])
	}
	if out2["idempotent_replay"] != true {
		t.Fatalf("expected idempotent_replay true, got %v", out2)
	}
}

func TestUnauthorizedWithoutBearer(t *testing.T) {
	ca := newTestCA(t)
	ts, client, _ := startServer(t, ca, "cloud-1")
	defer ts.Close()

	code, out, err := doJSON(t, client, http.MethodPost, ts.URL+"/v1/ledger/intents", "", map[string]any{
		"idempotency_key": "x", "kind": "PAYMENT_INTENT", "amount_cents": 1, "currency": "USD",
	})
	if err != nil {
		t.Fatalf("intent: %v", err)
	}
	if code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without bearer, got %d (%v)", code, out)
	}
}

func TestMutualTLSRequired(t *testing.T) {
	ca := newTestCA(t)
	ts, client, _ := startServer(t, ca, "") // no client certificate
	defer ts.Close()

	if _, _, err := doJSON(t, client, http.MethodGet, ts.URL+"/v1/nodes/topology", "", nil); err == nil {
		t.Fatal("expected TLS handshake to fail without a client certificate")
	}
}

func TestHealthz(t *testing.T) {
	ca := newTestCA(t)
	ts, client, _ := startServer(t, ca, "probe")
	defer ts.Close()

	code, out, err := doJSON(t, client, http.MethodGet, ts.URL+"/healthz", "", nil)
	if err != nil || code != http.StatusOK || out["status"] != "ok" {
		t.Fatalf("healthz: code=%d out=%v err=%v", code, out, err)
	}
}
