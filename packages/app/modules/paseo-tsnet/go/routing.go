package tsnetbridge

import (
	"net/netip"
	"strings"

	"tailscale.com/net/tsaddr"
)

// RouteMatcher decides whether a destination host should be dialed through tsnet
// versus the device's normal system network (which honors any active phone VPN).
type routeMatcher struct {
	MagicDNSSuffix string
	ExtraDomains   []string
	ExtraCIDRs     []netip.Prefix
	PeerHostnames  map[string]struct{}
}

func (m *routeMatcher) IsTailnetHost(host string) bool {
	h := normalizeHost(host)
	if h == "" {
		return false
	}

	if addr, err := netip.ParseAddr(h); err == nil {
		unmapped := addr.Unmap()
		if tsaddr.IsTailscaleIP(unmapped) {
			return true
		}
		if m != nil {
			for _, pfx := range m.ExtraCIDRs {
				if pfx.Contains(unmapped) {
					return true
				}
			}
		}
		return false
	}

	if h == "ts.net" || strings.HasSuffix(h, ".ts.net") {
		return true
	}

	if m == nil {
		return false
	}

	if suffix := normalizeDomain(m.MagicDNSSuffix); suffix != "" {
		if h == suffix || strings.HasSuffix(h, "."+suffix) {
			return true
		}
	}

	for _, dom := range m.ExtraDomains {
		d := normalizeDomain(dom)
		if d != "" && (h == d || strings.HasSuffix(h, "."+d)) {
			return true
		}
	}

	// Support Tailscale MagicDNS short peer names (e.g. "desktop-qhargh6").
	if !strings.Contains(h, ".") {
		if _, ok := m.PeerHostnames[h]; ok {
			return true
		}
	}

	return false
}

func normalizeHost(host string) string {
	h := strings.TrimSpace(strings.ToLower(host))
	h = strings.TrimPrefix(h, "[")
	h = strings.TrimSuffix(h, "]")
	h = strings.TrimSuffix(h, ".")
	return h
}

func normalizeDomain(domain string) string {
	d := strings.TrimSpace(strings.ToLower(domain))
	d = strings.TrimPrefix(d, ".")
	d = strings.TrimSuffix(d, ".")
	return d
}

func parseExtraCIDRs(raw []string) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(raw))
	for _, s := range raw {
		if pfx, err := netip.ParsePrefix(strings.TrimSpace(s)); err == nil {
			out = append(out, pfx)
		}
	}
	return out
}

type parsedBridgeTarget struct {
	Token        string
	Scheme       string // "ws", "wss", "http", "https"
	HostPort     string
	UpstreamPath string
}

func parseBridgePath(rawPath string) (parsedBridgeTarget, bool) {
	const prefix = "/_tsnet/"
	if !strings.HasPrefix(rawPath, prefix) {
		return parsedBridgeTarget{}, false
	}
	rest := rawPath[len(prefix):]

	// 1. token
	slash := strings.IndexByte(rest, '/')
	if slash <= 0 {
		return parsedBridgeTarget{}, false
	}
	token := rest[:slash]
	rest = rest[slash+1:]

	// 2. scheme
	slash = strings.IndexByte(rest, '/')
	if slash <= 0 {
		return parsedBridgeTarget{}, false
	}
	scheme := strings.ToLower(rest[:slash])
	switch scheme {
	case "ws", "wss", "http", "https":
	default:
		return parsedBridgeTarget{}, false
	}
	rest = rest[slash+1:]

	// 3. hostport and optional upstream path
	var hostPort, upstreamPath string
	slash = strings.IndexByte(rest, '/')
	if slash < 0 {
		hostPort = rest
		upstreamPath = "/"
	} else {
		hostPort = rest[:slash]
		upstreamPath = rest[slash:]
	}
	if hostPort == "" {
		return parsedBridgeTarget{}, false
	}

	return parsedBridgeTarget{
		Token:        token,
		Scheme:       scheme,
		HostPort:     hostPort,
		UpstreamPath: upstreamPath,
	}, true
}
