package jwtutil

import (
	"strings"
	"testing"
	"time"
)

func newTestSigner(t *testing.T, ttl time.Duration) (*Signer, *time.Time) {
	t.Helper()
	key, err := GenerateKey()
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	clock := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	cur := &clock
	s := NewSigner(key, "test-key", ttl)
	s.SetClock(func() time.Time { return *cur })
	return s, cur
}

func TestIssueAndVerify(t *testing.T) {
	s, _ := newTestSigner(t, 5*time.Minute)
	tok, err := s.Issue("pc-win11-primary-01", "primary", []string{"edge:serve", "cache:read", "health:report"})
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	if strings.Count(tok, ".") != 2 {
		t.Fatalf("expected 3 JWT segments, got %q", tok)
	}
	claims, err := s.Verify(tok)
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if claims.NodeID != "pc-win11-primary-01" || claims.Role != "primary" {
		t.Fatalf("unexpected claims: %+v", claims)
	}
	if !claims.HasScope("edge:serve") || claims.HasScope("ledger:intent:create") {
		t.Fatalf("scope isolation broken: %+v", claims.Scopes)
	}
}

func TestTamperedRejected(t *testing.T) {
	s, _ := newTestSigner(t, 5*time.Minute)
	tok, _ := s.Issue("pc-1", "primary", []string{"edge:serve"})
	parts := strings.Split(tok, ".")
	parts[1] = parts[1] + "x" // corrupt the payload
	if _, err := s.Verify(strings.Join(parts, ".")); err == nil {
		t.Fatal("expected tampered token to be rejected")
	}
}

func TestExpiredRejected(t *testing.T) {
	s, cur := newTestSigner(t, 5*time.Minute)
	tok, err := s.Issue("pc-1", "primary", []string{"edge:serve"})
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	*cur = cur.Add(6 * time.Minute)
	if _, err := s.Verify(tok); err == nil {
		t.Fatal("expected expired token to be rejected")
	}
}

func TestWrongKeyRejected(t *testing.T) {
	a, _ := newTestSigner(t, time.Minute)
	b, _ := newTestSigner(t, time.Minute)
	tok, _ := a.Issue("pc-1", "primary", []string{"edge:serve"})
	if _, err := b.Verify(tok); err == nil {
		t.Fatal("expected token signed by another key to be rejected")
	}
}
