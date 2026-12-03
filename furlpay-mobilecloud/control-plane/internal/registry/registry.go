// Package registry tracks the live cluster of MobileCloud nodes via heartbeats.
package registry

import (
	"errors"
	"sort"
	"sync"
	"time"
)

// Status is the liveness classification of a node.
type Status string

const (
	StatusHealthy   Status = "HEALTHY"
	StatusStale     Status = "STALE"
	StatusUnhealthy Status = "UNHEALTHY"
)

// ErrNotFound is returned when a node id is unknown.
var ErrNotFound = errors.New("registry: node not found")

// Node is the stored state for a single edge node.
type Node struct {
	NodeID        string
	Platform      string
	Role          string
	Status        Status
	Healthy       bool
	CFTunnelUp    bool
	BatteryPct    *int
	ThermalState  string
	TunnelRTTMS   *int
	RegisteredAt  time.Time
	LastHeartbeat time.Time
}

// Change records a status transition produced by the reaper.
type Change struct {
	NodeID string
	From   Status
	To     Status
}

// Registry is a concurrency-safe in-memory node store.
type Registry struct {
	mu    sync.Mutex
	nodes map[string]*Node
	ttl   time.Duration
	now   func() time.Time
}

// New creates a Registry. ttl is the window after which a silent node becomes
// STALE (twice this marks it UNHEALTHY).
func New(ttl time.Duration) *Registry {
	if ttl <= 0 {
		ttl = 35 * time.Second
	}
	return &Registry{nodes: make(map[string]*Node), ttl: ttl, now: time.Now}
}

// SetClock overrides the clock (used in tests).
func (r *Registry) SetClock(now func() time.Time) { r.now = now }

// TTL returns the configured stale window.
func (r *Registry) TTL() time.Duration { return r.ttl }

// Register creates or resets a node entry, marking it healthy immediately.
func (r *Registry) Register(nodeID, platform, role string) *Node {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	n, ok := r.nodes[nodeID]
	if !ok {
		n = &Node{NodeID: nodeID, RegisteredAt: now}
		r.nodes[nodeID] = n
	}
	n.Platform = platform
	n.Role = role
	n.Status = StatusHealthy
	n.LastHeartbeat = now
	return n
}

// HeartbeatInput carries the metrics reported by a node.
type HeartbeatInput struct {
	NodeID       string
	Platform     string
	Role         string
	Healthy      bool
	CFTunnelUp   bool
	BatteryPct   *int
	ThermalState string
	TunnelRTTMS  *int
}

// Heartbeat records a node heartbeat, auto-registering unknown nodes.
func (r *Registry) Heartbeat(in HeartbeatInput) *Node {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	n, ok := r.nodes[in.NodeID]
	if !ok {
		n = &Node{NodeID: in.NodeID, RegisteredAt: now}
		r.nodes[in.NodeID] = n
	}
	n.Platform = in.Platform
	n.Role = in.Role
	n.Healthy = in.Healthy
	n.CFTunnelUp = in.CFTunnelUp
	n.BatteryPct = in.BatteryPct
	n.ThermalState = in.ThermalState
	n.TunnelRTTMS = in.TunnelRTTMS
	n.LastHeartbeat = now
	n.Status = StatusHealthy
	return n
}

// Reap transitions silent nodes to STALE then UNHEALTHY and returns the
// transitions that occurred.
func (r *Registry) Reap() []Change {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	var changes []Change
	for _, n := range r.nodes {
		age := now.Sub(n.LastHeartbeat)
		prev := n.Status
		switch {
		case age >= 2*r.ttl:
			n.Status = StatusUnhealthy
		case age >= r.ttl:
			if n.Status != StatusUnhealthy {
				n.Status = StatusStale
			}
		}
		if n.Status != prev {
			changes = append(changes, Change{NodeID: n.NodeID, From: prev, To: n.Status})
		}
	}
	return changes
}

// Get returns a copy of a node.
func (r *Registry) Get(nodeID string) (Node, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	n, ok := r.nodes[nodeID]
	if !ok {
		return Node{}, ErrNotFound
	}
	return *n, nil
}

// TopologyView is the public representation of a node.
type TopologyView struct {
	NodeID          string `json:"node_id"`
	Platform        string `json:"platform"`
	Role            string `json:"role"`
	Status          Status `json:"status"`
	Healthy         bool   `json:"healthy"`
	CFTunnelUp      bool   `json:"cf_tunnel_up"`
	BatteryPct      *int   `json:"battery_pct,omitempty"`
	ThermalState    string `json:"thermal_state,omitempty"`
	TunnelRTTMS     *int   `json:"tunnel_rtt_ms,omitempty"`
	LastHeartbeatMS int64  `json:"last_heartbeat_ms"`
}

// Topology returns a stable, sorted snapshot of all known nodes.
func (r *Registry) Topology() []TopologyView {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	out := make([]TopologyView, 0, len(r.nodes))
	for _, n := range r.nodes {
		out = append(out, TopologyView{
			NodeID:          n.NodeID,
			Platform:        n.Platform,
			Role:            n.Role,
			Status:          n.Status,
			Healthy:         n.Healthy,
			CFTunnelUp:      n.CFTunnelUp,
			BatteryPct:      n.BatteryPct,
			ThermalState:    n.ThermalState,
			TunnelRTTMS:     n.TunnelRTTMS,
			LastHeartbeatMS: now.Sub(n.LastHeartbeat).Milliseconds(),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].NodeID < out[j].NodeID })
	return out
}
