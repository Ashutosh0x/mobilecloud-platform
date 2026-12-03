package ledger

import (
	"errors"
	"testing"
)

func TestAuthorizeIdempotent(t *testing.T) {
	s := New()
	req := Request{IdempotencyKey: "idem-1", Kind: "PAYMENT_INTENT", AmountCents: 2500, Currency: "USD", OriginNode: "android-edge-01"}

	first, created, err := s.Authorize(req)
	if err != nil || !created {
		t.Fatalf("first authorize: created=%v err=%v", created, err)
	}
	if first.Seq != 1 || first.Status != "settled" {
		t.Fatalf("unexpected first intent: %+v", first)
	}

	second, created, err := s.Authorize(req)
	if err != nil {
		t.Fatalf("replay errored: %v", err)
	}
	if created {
		t.Fatal("expected replay to NOT create a new intent")
	}
	if second.Seq != first.Seq || second.IntentID != first.IntentID {
		t.Fatalf("replay produced a different intent: %+v vs %+v", second, first)
	}
	if s.HeadSeq() != 1 {
		t.Fatalf("expected head seq 1 after replay, got %d", s.HeadSeq())
	}
}

func TestAuthorizeValidation(t *testing.T) {
	s := New()
	cases := []struct {
		name string
		req  Request
		want error
	}{
		{"missing key", Request{Kind: "k", AmountCents: 1, Currency: "USD"}, ErrMissingIdempotencyKey},
		{"bad amount", Request{IdempotencyKey: "a", Kind: "k", AmountCents: 0, Currency: "USD"}, ErrInvalidAmount},
		{"missing currency", Request{IdempotencyKey: "b", Kind: "k", AmountCents: 1}, ErrInvalidCurrency},
		{"missing kind", Request{IdempotencyKey: "c", AmountCents: 1, Currency: "USD"}, ErrInvalidKind},
	}
	for _, tc := range cases {
		if _, _, err := s.Authorize(tc.req); !errors.Is(err, tc.want) {
			t.Fatalf("%s: expected %v, got %v", tc.name, tc.want, err)
		}
	}
}

func TestIdempotencyConflict(t *testing.T) {
	s := New()
	_, _, err := s.Authorize(Request{IdempotencyKey: "dup", Kind: "PAYMENT_INTENT", AmountCents: 100, Currency: "USD"})
	if err != nil {
		t.Fatalf("seed: %v", err)
	}
	_, _, err = s.Authorize(Request{IdempotencyKey: "dup", Kind: "PAYMENT_INTENT", AmountCents: 999, Currency: "USD"})
	if !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("expected conflict, got %v", err)
	}
}

func TestHeadSeqMonotonic(t *testing.T) {
	s := New()
	for i, k := range []string{"k1", "k2", "k3"} {
		in, _, err := s.Authorize(Request{IdempotencyKey: k, Kind: "PAYMENT_INTENT", AmountCents: int64(i + 1), Currency: "EUR"})
		if err != nil {
			t.Fatalf("authorize %s: %v", k, err)
		}
		if in.Seq != int64(i+1) {
			t.Fatalf("expected seq %d, got %d", i+1, in.Seq)
		}
	}
	if s.HeadSeq() != 3 {
		t.Fatalf("expected head seq 3, got %d", s.HeadSeq())
	}
}
