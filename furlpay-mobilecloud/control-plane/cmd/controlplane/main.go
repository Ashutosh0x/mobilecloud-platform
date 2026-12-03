// Command controlplane runs the FurlPay MobileCloud durable control plane.
//
// It exposes an mTLS-only HTTP API that:
//   - registers and tracks edge nodes (heartbeats + topology),
//   - issues short-lived scoped JWTs to authenticated nodes,
//   - authorizes idempotent financial intents (the ONLY ledger writer).
//
// Signing keys, settlement logic and the authoritative ledger live here and
// never on the Windows PC or Android node.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/furlpay/mobilecloud/control-plane/internal/api"
	"github.com/furlpay/mobilecloud/control-plane/internal/config"
	"github.com/furlpay/mobilecloud/control-plane/internal/jwtutil"
	"github.com/furlpay/mobilecloud/control-plane/internal/ledger"
	"github.com/furlpay/mobilecloud/control-plane/internal/registry"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(log)

	cfg := config.FromEnv()

	caPEM, err := os.ReadFile(cfg.ClientCAFile)
	if err != nil {
		log.Error("failed to read client CA", "file", cfg.ClientCAFile, "err", err)
		os.Exit(1)
	}
	clientCAs, err := api.ClientCAPool(caPEM)
	if err != nil {
		log.Error("invalid client CA bundle", "err", err)
		os.Exit(1)
	}

	priv, err := loadOrCreateSigningKey(cfg.SigningKeyFile, log)
	if err != nil {
		log.Error("failed to resolve signing key", "err", err)
		os.Exit(1)
	}
	signer := jwtutil.NewSigner(priv, cfg.SigningKeyID, cfg.TokenTTL)

	reg := registry.New(cfg.NodeTTL)
	led := ledger.New()

	srv := api.New(reg, led, signer, log)
	srv.SetTokenTTL(cfg.TokenTTL)

	// Background reaper marks silent nodes STALE then UNHEALTHY.
	reaperCtx, stopReaper := context.WithCancel(context.Background())
	defer stopReaper()
	go runReaper(reaperCtx, reg, cfg.ReapInterval, log)

	httpServer := &http.Server{
		Addr: cfg.ListenAddr,
		TLSConfig: &tls.Config{
			MinVersion: tls.VersionTLS13,
			ClientAuth: tls.RequireAndVerifyClientCert,
			ClientCAs:  clientCAs,
		},
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		log.Info("control plane listening", "addr", cfg.ListenAddr, "node_ttl", cfg.NodeTTL.String())
		if err := httpServer.ListenAndServeTLS(cfg.TLSCertFile, cfg.TLSKeyFile); err != nil &&
			!errors.Is(err, http.ErrServerClosed) {
			log.Error("server error", "err", err)
			os.Exit(1)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	stopReaper()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(shutdownCtx); err != nil {
		log.Error("graceful shutdown failed", "err", err)
	}
	log.Info("control plane stopped")
}

func runReaper(ctx context.Context, reg *registry.Registry, interval time.Duration, log *slog.Logger) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			for _, c := range reg.Reap() {
				log.Warn("node status transition", "node_id", c.NodeID, "from", c.From, "to", c.To)
			}
		}
	}
}

// loadOrCreateSigningKey reads a PKCS#8 ECDSA key from path, or generates an
// ephemeral key when path is empty (development bootstrap).
func loadOrCreateSigningKey(path string, log *slog.Logger) (*ecdsa.PrivateKey, error) {
	if path == "" {
		log.Warn("SIGNING_KEY_FILE not set; generating an ephemeral signing key")
		return jwtutil.GenerateKey()
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		return nil, errors.New("signing key: no PEM block found")
	}
	keyAny, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	priv, ok := keyAny.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("signing key: not an ECDSA private key")
	}
	return priv, nil
}
