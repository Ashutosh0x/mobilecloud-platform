// Package api wires the control plane HTTP surface: node registry, heartbeats,
// topology, health and the authoritative ledger intent endpoint.
//
// Every /v1/* route requires mutual TLS. The node id in the request body must
// match the Common Name of the presented client certificate, so a stolen
// certificate cannot impersonate a different node.
package api

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/furlpay/mobilecloud/control-plane/internal/jwtutil"
	"github.com/furlpay/mobilecloud/control-plane/internal/ledger"
	"github.com/furlpay/mobilecloud/control-plane/internal/registry"
	"github.com/furlpay/mobilecloud/control-plane/internal/scopes"
)

type ctxKey int

const ctxKeyClientCN ctxKey = iota

const maxBodyBytes = 1 << 20 // 1 MiB

// Server is the control-plane HTTP handler set.
type Server struct {
	reg      *registry.Registry
	ledger   *ledger.Store
	signer   *jwtutil.Signer
	log      *slog.Logger
	headSeq  func() int64
	tokenTTL time.Duration
}

// New builds a Server.
func New(reg *registry.Registry, led *ledger.Store, signer *jwtutil.Signer, log *slog.Logger) *Server {
	if log == nil {
		log = slog.Default()
	}
	return &Server{
		reg:      reg,
		ledger:   led,
		signer:   signer,
		log:      log,
		headSeq:  led.HeadSeq,
		tokenTTL: 5 * time.Minute,
	}
}

// Handler returns the routed HTTP handler.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", s.handleHealthz)
	mux.Handle("/v1/nodes/register", s.mtls(http.HandlerFunc(s.handleRegister)))
	mux.Handle("/v1/nodes/heartbeat", s.mtls(http.HandlerFunc(s.handleHeartbeat)))
	mux.Handle("/v1/nodes/topology", s.mtls(http.HandlerFunc(s.handleTopology)))
	mux.Handle("/v1/ledger/intents", s.mtls(http.HandlerFunc(s.handleIntents)))
	return mux
}

// mtls enforces a verified client certificate and injects its CN into context.
func (s *Server) mtls(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil || len(r.TLS.PeerCertificates) == 0 {
			writeJSON(w, http.StatusUnauthorized, map[string]any{
				"error": "client_certificate_required",
			})
			return
		}
		cn := r.TLS.PeerCertificates[0].Subject.CommonName
		if strings.TrimSpace(cn) == "" {
			writeJSON(w, http.StatusUnauthorized, map[string]any{
				"error": "client_certificate_missing_cn",
			})
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ctxKeyClientCN, cn)))
	})
}

func clientCN(r *http.Request) string {
	if v, ok := r.Context().Value(ctxKeyClientCN).(string); ok {
		return v
	}
	return ""
}

// --- Request/response payloads ---

type registerRequest struct {
	NodeID   string `json:"node_id"`
	Platform string `json:"platform"`
	Role     string `json:"role"`
}

type heartbeatRequest struct {
	NodeID       string `json:"node_id"`
	Platform     string `json:"platform"`
	Role         string `json:"role"`
	Healthy      bool   `json:"healthy"`
	CFTunnelUp   bool   `json:"cf_tunnel_up"`
	BatteryPct   *int   `json:"battery_pct,omitempty"`
	ThermalState string `json:"thermal_state,omitempty"`
	TunnelRTTMS  *int   `json:"tunnel_rtt_ms,omitempty"`
	Timestamp    int64  `json:"timestamp"`
}

// --- Handlers ---

func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok"})
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	var req registerRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_body", "detail": err.Error()})
		return
	}
	if req.NodeID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "node_id_required"})
		return
	}
	if !scopes.Valid(req.Role) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "unknown_role"})
		return
	}
	if cn := clientCN(r); cn != req.NodeID {
		s.log.Warn("register CN mismatch", "cn", cn, "node_id", req.NodeID)
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "node_id_cn_mismatch", "cert_cn": cn, "node_id": req.NodeID,
		})
		return
	}
	n := s.reg.Register(req.NodeID, req.Platform, req.Role)
	writeJSON(w, http.StatusCreated, map[string]any{
		"node_id":       n.NodeID,
		"status":        n.Status,
		"role":          n.Role,
		"registered_at": n.RegisteredAt.UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleHeartbeat(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	var req heartbeatRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_body", "detail": err.Error()})
		return
	}
	if req.NodeID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "node_id_required"})
		return
	}
	if !scopes.Valid(req.Role) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "unknown_role"})
		return
	}
	if cn := clientCN(r); cn != req.NodeID {
		s.log.Warn("heartbeat CN mismatch", "cn", cn, "node_id", req.NodeID)
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "node_id_cn_mismatch", "cert_cn": cn, "node_id": req.NodeID,
		})
		return
	}

	node := s.reg.Heartbeat(registry.HeartbeatInput{
		NodeID:       req.NodeID,
		Platform:     req.Platform,
		Role:         req.Role,
		Healthy:      req.Healthy,
		CFTunnelUp:   req.CFTunnelUp,
		BatteryPct:   req.BatteryPct,
		ThermalState: req.ThermalState,
		TunnelRTTMS:  req.TunnelRTTMS,
	})

	granted := scopes.For(req.Role)
	token, err := s.signer.Issue(req.NodeID, req.Role, granted)
	if err != nil {
		s.log.Error("token issue failed", "err", err)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "token_issue_failed"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"node_id":        node.NodeID,
		"status":         node.Status,
		"ttl_sec":        int(s.tokenTTL.Seconds()),
		"allowed_scopes": granted,
		"token":          token,
		"head_seq":       s.headSeq(),
	})
}

func (s *Server) handleTopology(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"nodes":    s.reg.Topology(),
		"head_seq": s.headSeq(),
	})
}

func (s *Server) handleIntents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	claims, err := s.claimsFromRequest(r)
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized", "detail": err.Error()})
		return
	}
	if !claims.HasScope(scopes.LedgerIntentMake) {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "scope_denied", "required": scopes.LedgerIntentMake, "role": claims.Role,
		})
		return
	}

	var req ledger.Request
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_body", "detail": err.Error()})
		return
	}
	in, created, err := s.ledger.Authorize(req)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, ledger.ErrIdempotencyConflict) {
			status = http.StatusConflict
		}
		writeJSON(w, status, map[string]any{"error": err.Error()})
		return
	}
	code := http.StatusOK
	if created {
		code = http.StatusCreated
	}
	writeJSON(w, code, map[string]any{
		"intent_id":         in.IntentID,
		"status":            in.Status,
		"seq":               in.Seq,
		"settled_at":        in.SettledAt.UTC().Format(time.RFC3339),
		"idempotent_replay": !created,
	})
}

// claimsFromRequest extracts and verifies the Bearer scope token.
func (s *Server) claimsFromRequest(r *http.Request) (*jwtutil.Claims, error) {
	h := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if !strings.HasPrefix(h, prefix) {
		return nil, errors.New("missing bearer token")
	}
	return s.signer.Verify(strings.TrimSpace(h[len(prefix):]))
}

// SetTokenTTL overrides the advertised token lifetime (seconds reported in
// heartbeat responses). The signer lifetime is configured separately.
func (s *Server) SetTokenTTL(d time.Duration) { s.tokenTTL = d }

// --- helpers ---

func decodeJSON(r *http.Request, dst any) error {
	dec := json.NewDecoder(io.LimitReader(r.Body, maxBodyBytes))
	dec.DisallowUnknownFields()
	return dec.Decode(dst)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// ClientCAPool builds a certificate pool from PEM bytes.
func ClientCAPool(pem []byte) (*x509.CertPool, error) {
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pem) {
		return nil, errors.New("api: no certificates found in CA PEM")
	}
	return pool, nil
}
