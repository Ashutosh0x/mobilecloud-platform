package registry

import (
	"testing"
	"time"
)

func withClock(t *testing.T, ttl time.Duration) (*Registry, func(time.Duration)) {
	t.Helper()
	base := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	cur := base
	r := New(ttl)
	r.SetClock(func() time.Time { return cur })
	return r, func(d time.Duration) { cur = cur.Add(d) }
}

func TestHeartbeatTTLExpiration(t *testing.T) {
	r, advance := withClock(t, 35*time.Second)

	r.Heartbeat(HeartbeatInput{NodeID: "pc-1", Platform: "windows-11", Role: "primary", Healthy: true})
	if n, _ := r.Get("pc-1"); n.Status != StatusHealthy {
		t.Fatalf("expected HEALTHY right after heartbeat, got %s", n.Status)
	}

	// Just under the TTL: still healthy.
	advance(34 * time.Second)
	if changes := r.Reap(); len(changes) != 0 {
		t.Fatalf("expected no transitions before TTL, got %+v", changes)
	}

	// Past TTL: STALE.
	advance(2 * time.Second)
	changes := r.Reap()
	if len(changes) != 1 || changes[0].To != StatusStale {
		t.Fatalf("expected STALE transition, got %+v", changes)
	}

	// Past 2x TTL: UNHEALTHY.
	advance(35 * time.Second)
	changes = r.Reap()
	if len(changes) != 1 || changes[0].To != StatusUnhealthy {
		t.Fatalf("expected UNHEALTHY transition, got %+v", changes)
	}
}

func TestHeartbeatRecoversFromUnhealthy(t *testing.T) {
	r, advance := withClock(t, 35*time.Second)
	r.Heartbeat(HeartbeatInput{NodeID: "pc-1", Role: "primary", Healthy: true})
	advance(80 * time.Second)
	r.Reap()
	if n, _ := r.Get("pc-1"); n.Status != StatusUnhealthy {
		t.Fatalf("expected UNHEALTHY, got %s", n.Status)
	}
	r.Heartbeat(HeartbeatInput{NodeID: "pc-1", Role: "primary", Healthy: true})
	if n, _ := r.Get("pc-1"); n.Status != StatusHealthy {
		t.Fatalf("expected recovery to HEALTHY, got %s", n.Status)
	}
}

func TestTopologySortedAndMetrics(t *testing.T) {
	r, _ := withClock(t, 35*time.Second)
	batt := 82
	rtt := 41
	r.Heartbeat(HeartbeatInput{NodeID: "zz-node", Role: "secondary", Healthy: true})
	r.Heartbeat(HeartbeatInput{
		NodeID: "aa-node", Platform: "windows-11", Role: "primary",
		Healthy: true, CFTunnelUp: true, BatteryPct: &batt, TunnelRTTMS: &rtt,
	})
	topo := r.Topology()
	if len(topo) != 2 || topo[0].NodeID != "aa-node" {
		t.Fatalf("expected sorted topology starting with aa-node, got %+v", topo)
	}
	if topo[0].BatteryPct == nil || *topo[0].BatteryPct != 82 || !topo[0].CFTunnelUp {
		t.Fatalf("metrics not propagated: %+v", topo[0])
	}
}

func TestGetUnknown(t *testing.T) {
	r, _ := withClock(t, 35*time.Second)
	if _, err := r.Get("missing"); err != ErrNotFound {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
}
