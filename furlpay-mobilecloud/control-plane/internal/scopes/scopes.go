// Package scopes defines the capability model for MobileCloud nodes.
//
// A node's role determines the (deliberately narrow) set of scopes it may hold.
// Only the "cloud-ledger" role can ever mutate the financial ledger; personal
// edge nodes (primary PC / secondary mobile) can at most serve edges, read
// caches and report health.
package scopes

// Well-known scopes.
const (
	EdgeServe        = "edge:serve"
	CacheRead        = "cache:read"
	HealthReport     = "health:report"
	LedgerIntentMake = "ledger:intent:create"
)

// Roles.
const (
	RolePrimary     = "primary"
	RoleSecondary   = "secondary"
	RoleCloudLedger = "cloud-ledger"
)

var byRole = map[string][]string{
	RolePrimary:     {EdgeServe, CacheRead, HealthReport},
	RoleSecondary:   {EdgeServe, CacheRead, HealthReport},
	RoleCloudLedger: {LedgerIntentMake, HealthReport},
}

// For returns a copy of the scopes granted to a role. Unknown roles get none.
func For(role string) []string {
	s, ok := byRole[role]
	if !ok {
		return []string{}
	}
	out := make([]string, len(s))
	copy(out, s)
	return out
}

// Valid reports whether role is a known MobileCloud role.
func Valid(role string) bool {
	_, ok := byRole[role]
	return ok
}

// Has reports whether scopes contains want.
func Has(scopes []string, want string) bool {
	for _, s := range scopes {
		if s == want {
			return true
		}
	}
	return false
}
