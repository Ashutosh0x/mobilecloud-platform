// Package ledger holds the authoritative financial intent ledger.
//
// This package is intentionally isolated from the edge plane: only the control
// plane owns it. It implements idempotent intent authorization so that unsigned
// or replayed edge requests can never double-settle.
package ledger

import (
	"errors"
	"strings"
	"sync"
	"time"
)

// Errors returned by Authorize.
var (
	ErrMissingIdempotencyKey = errors.New("ledger: idempotency_key is required")
	ErrInvalidAmount         = errors.New("ledger: amount_cents must be positive")
	ErrInvalidCurrency       = errors.New("ledger: currency is required")
	ErrInvalidKind           = errors.New("ledger: kind is required")
	ErrIdempotencyConflict   = errors.New("ledger: idempotency_key reused with different payload")
)

// Request is an incoming payment/transfer intent.
type Request struct {
	IdempotencyKey string `json:"idempotency_key"`
	Kind           string `json:"kind"`
	AmountCents    int64  `json:"amount_cents"`
	Currency       string `json:"currency"`
	OriginNode     string `json:"origin_node"`
}

// Intent is a settled intent record.
type Intent struct {
	IntentID       string    `json:"intent_id"`
	IdempotencyKey string    `json:"idempotency_key"`
	Kind           string    `json:"kind"`
	AmountCents    int64     `json:"amount_cents"`
	Currency       string    `json:"currency"`
	OriginNode     string    `json:"origin_node"`
	Status         string    `json:"status"`
	Seq            int64     `json:"seq"`
	SettledAt      time.Time `json:"settled_at"`
}

// Store is an in-memory idempotent ledger (the durable backing store is a HA DB
// in production; the contract here is identical).
type Store struct {
	mu    sync.Mutex
	byKey map[string]*Intent
	seq   int64
	now   func() time.Time
}

// New creates an empty Store.
func New() *Store {
	return &Store{byKey: make(map[string]*Intent), now: time.Now}
}

// SetClock overrides the clock (used in tests).
func (s *Store) SetClock(now func() time.Time) { s.now = now }

// HeadSeq returns the highest allocated sequence number (0 when empty).
func (s *Store) HeadSeq() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.seq
}

func validate(req Request) error {
	if strings.TrimSpace(req.IdempotencyKey) == "" {
		return ErrMissingIdempotencyKey
	}
	if req.AmountCents <= 0 {
		return ErrInvalidAmount
	}
	if strings.TrimSpace(req.Currency) == "" {
		return ErrInvalidCurrency
	}
	if strings.TrimSpace(req.Kind) == "" {
		return ErrInvalidKind
	}
	return nil
}

// Authorize validates and (idempotently) settles an intent. The bool return is
// true when a new intent was created, false when an existing one was returned.
func (s *Store) Authorize(req Request) (*Intent, bool, error) {
	if err := validate(req); err != nil {
		return nil, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing, ok := s.byKey[req.IdempotencyKey]; ok {
		if existing.AmountCents != req.AmountCents ||
			existing.Currency != req.Currency ||
			existing.Kind != req.Kind {
			return nil, false, ErrIdempotencyConflict
		}
		return existing, false, nil
	}
	s.seq++
	in := &Intent{
		IntentID:       "intent_" + req.IdempotencyKey,
		IdempotencyKey: req.IdempotencyKey,
		Kind:           req.Kind,
		AmountCents:    req.AmountCents,
		Currency:       req.Currency,
		OriginNode:     req.OriginNode,
		Status:         "settled",
		Seq:            s.seq,
		SettledAt:      s.now().UTC(),
	}
	s.byKey[req.IdempotencyKey] = in
	return in, true, nil
}
