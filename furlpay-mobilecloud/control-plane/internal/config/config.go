// Package config holds the runtime configuration for the FurlPay control plane.
//
// The control plane is the *only* place where authoritative financial ledgers,
// signing keys and settlement logic live. Edge nodes (Windows PC / Android)
// never receive ledger-write privileges; they only receive short-lived scoped
// JWTs returned from heartbeats.
package config

import (
	"os"
	"time"
)

// Config is the fully-resolved runtime configuration.
type Config struct {
	// ListenAddr is the mTLS listener address (host:port).
	ListenAddr string
	// TLSCertFile / TLSKeyFile are the server certificate/key (PEM).
	TLSCertFile string
	TLSKeyFile  string
	// ClientCAFile is the CA bundle used to verify node client certificates.
	ClientCAFile string
	// SigningKeyFile is an optional PKCS#8 PEM ECDSA P-256 key used to sign
	// node scope tokens. When empty an ephemeral key is generated at startup.
	SigningKeyFile string
	// SigningKeyID is the `kid` published in issued JWT headers.
	SigningKeyID string

	// TokenTTL is the lifetime of scope tokens handed out on heartbeats.
	TokenTTL time.Duration
	// NodeTTL is how long a node may go without a heartbeat before it is
	// considered STALE; twice this value marks it UNHEALTHY.
	NodeTTL time.Duration
	// ReapInterval is how often the background reaper sweeps the registry.
	ReapInterval time.Duration
}

// FromEnv resolves a Config from environment variables, applying safe defaults.
func FromEnv() Config {
	return Config{
		ListenAddr:     getenv("CONTROL_PLANE_ADDR", ":9443"),
		TLSCertFile:    os.Getenv("TLS_CERT_FILE"),
		TLSKeyFile:     os.Getenv("TLS_KEY_FILE"),
		ClientCAFile:   os.Getenv("CLIENT_CA_FILE"),
		SigningKeyFile: os.Getenv("SIGNING_KEY_FILE"),
		SigningKeyID:   getenv("SIGNING_KEY_ID", "cp-2026-01"),
		TokenTTL:       getdur("TOKEN_TTL", 5*time.Minute),
		NodeTTL:        getdur("NODE_TTL", 35*time.Second),
		ReapInterval:   getdur("REAP_INTERVAL", 10*time.Second),
	}
}

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func getdur(key string, fallback time.Duration) time.Duration {
	if v := os.Getenv(key); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			return d
		}
	}
	return fallback
}
