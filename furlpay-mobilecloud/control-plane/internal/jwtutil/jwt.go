// Package jwtutil implements a dependency-free ES256 (ECDSA P-256 + SHA-256)
// JWT issuer/verifier used for short-lived node scope tokens.
//
// Tokens are deliberately minimal: they carry the node identity, its role and
// the exact scope list granted by the control plane. They are *capability*
// tokens only and never grant ledger mutation on their own.
package jwtutil

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"time"
)

// Issuer is the fixed `iss` claim.
const Issuer = "furlpay-control-plane"

// Claims is the decoded JWT payload.
type Claims struct {
	Issuer    string   `json:"iss"`
	Subject   string   `json:"sub"`
	NodeID    string   `json:"node_id"`
	Role      string   `json:"role"`
	Scopes    []string `json:"scope"`
	IssuedAt  int64    `json:"iat"`
	ExpiresAt int64    `json:"exp"`
}

// HasScope reports whether the token grants the requested scope.
func (c *Claims) HasScope(scope string) bool {
	for _, s := range c.Scopes {
		if s == scope {
			return true
		}
	}
	return false
}

type header struct {
	Alg string `json:"alg"`
	Typ string `json:"typ"`
	Kid string `json:"kid"`
}

// Signer issues and verifies ES256 tokens.
type Signer struct {
	priv *ecdsa.PrivateKey
	kid  string
	ttl  time.Duration
	now  func() time.Time
}

// GenerateKey creates a fresh ECDSA P-256 key.
func GenerateKey() (*ecdsa.PrivateKey, error) {
	return ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
}

// NewSigner builds a Signer. ttl is the token lifetime.
func NewSigner(priv *ecdsa.PrivateKey, kid string, ttl time.Duration) *Signer {
	return &Signer{priv: priv, kid: kid, ttl: ttl, now: time.Now}
}

// SetClock overrides the clock (used in tests).
func (s *Signer) SetClock(now func() time.Time) { s.now = now }

// Public returns the public key (for JWKS-style distribution).
func (s *Signer) Public() *ecdsa.PublicKey { return &s.priv.PublicKey }

// KeyID returns the configured key id.
func (s *Signer) KeyID() string { return s.kid }

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// Issue mints a signed token for nodeID/role with the given scopes.
func (s *Signer) Issue(nodeID, role string, scopes []string) (string, error) {
	now := s.now().UTC()
	c := Claims{
		Issuer:    Issuer,
		Subject:   nodeID,
		NodeID:    nodeID,
		Role:      role,
		Scopes:    scopes,
		IssuedAt:  now.Unix(),
		ExpiresAt: now.Add(s.ttl).Unix(),
	}
	if c.Scopes == nil {
		c.Scopes = []string{}
	}
	hb, err := json.Marshal(header{Alg: "ES256", Typ: "JWT", Kid: s.kid})
	if err != nil {
		return "", err
	}
	cb, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	signingInput := b64(hb) + "." + b64(cb)
	digest := sha256.Sum256([]byte(signingInput))
	r, sv, err := ecdsa.Sign(rand.Reader, s.priv, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	sv.FillBytes(sig[32:])
	return signingInput + "." + b64(sig), nil
}

// Verify validates the signature, issuer and expiry, returning the claims.
func (s *Signer) Verify(token string) (*Claims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, errors.New("jwtutil: malformed token")
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sig) != 64 {
		return nil, errors.New("jwtutil: malformed signature")
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(sig[:32])
	sv := new(big.Int).SetBytes(sig[32:])
	if !ecdsa.Verify(&s.priv.PublicKey, digest[:], r, sv) {
		return nil, errors.New("jwtutil: invalid signature")
	}
	cb, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, errors.New("jwtutil: malformed claims")
	}
	var c Claims
	if err := json.Unmarshal(cb, &c); err != nil {
		return nil, errors.New("jwtutil: malformed claims json")
	}
	if c.Issuer != Issuer {
		return nil, errors.New("jwtutil: unexpected issuer")
	}
	if s.now().UTC().Unix() >= c.ExpiresAt {
		return nil, errors.New("jwtutil: token expired")
	}
	return &c, nil
}
