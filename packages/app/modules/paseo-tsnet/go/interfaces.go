package tsnetbridge

import (
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"sync"

	"tailscale.com/net/netmon"
)

var (
	platformBridgeMu     sync.RWMutex
	activePlatformBridge PlatformBridge
	registerGetterOnce   sync.Once
)

// setActivePlatformBridge installs the active mobile PlatformBridge and
// registers a netmon interface getter once so Android 11+ never calls
// restricted NETLINK_ROUTE sockets via net.Interfaces().
func setActivePlatformBridge(bridge PlatformBridge) {
	platformBridgeMu.Lock()
	activePlatformBridge = bridge
	platformBridgeMu.Unlock()

	if bridge == nil {
		return
	}
	registerGetterOnce.Do(func() {
		netmon.RegisterInterfaceGetter(getAndroidSafeInterfaces)
	})
}

func getActivePlatformBridge() PlatformBridge {
	platformBridgeMu.RLock()
	defer platformBridgeMu.RUnlock()
	return activePlatformBridge
}

func getAndroidSafeInterfaces() ([]netmon.Interface, error) {
	bridge := getActivePlatformBridge()
	if bridge == nil {
		return fallbackStdInterfaces()
	}
	raw := strings.TrimSpace(bridge.GetInterfacesJSON())
	if raw == "" {
		return fallbackStdInterfaces()
	}
	ifaces, defIf, defGw, err := parsePlatformInterfaces(raw)
	if err != nil {
		return fallbackStdInterfaces()
	}
	if defIf != "" || defGw != "" {
		updatePlatformDefaultRoute(defIf, defGw)
	}
	return ifaces, nil
}

func fallbackStdInterfaces() ([]netmon.Interface, error) {
	stdIfs, err := net.Interfaces()
	if err != nil {
		// Never fail tsnet startup hard on restricted sandboxes; return loopback.
		return []netmon.Interface{syntheticLoopbackInterface()}, nil
	}
	out := make([]netmon.Interface, 0, len(stdIfs))
	for i := range stdIfs {
		ifi := stdIfs[i]
		addrs, _ := ifi.Addrs()
		out = append(out, netmon.Interface{
			Interface: &ifi,
			AltAddrs:  addrs,
		})
	}
	return out, nil
}

func syntheticLoopbackInterface() netmon.Interface {
	return netmon.Interface{
		Interface: &net.Interface{
			Index: 1,
			MTU:   65536,
			Name:  "lo",
			Flags: net.FlagUp | net.FlagLoopback | net.FlagRunning,
		},
		AltAddrs: []net.Addr{
			&net.IPNet{IP: net.IPv4(127, 0, 0, 1), Mask: net.CIDRMask(8, 32)},
		},
	}
}

// parsePlatformInterfaces converts Kotlin/Swift interface JSON into netmon.Interface
// slices, along with the active default route interface name and gateway if marked.
func parsePlatformInterfaces(raw string) ([]netmon.Interface, string, string, error) {
	var specs []interfaceSpec
	if err := json.Unmarshal([]byte(raw), &specs); err != nil {
		return nil, "", "", fmt.Errorf("decode interfaces json: %w", err)
	}
	out := make([]netmon.Interface, 0, len(specs))
	var defaultIf, defaultGw string
	for i, spec := range specs {
		name := strings.TrimSpace(spec.Name)
		if name == "" {
			continue
		}
		var flags net.Flags
		if spec.Up {
			flags |= net.FlagUp | net.FlagRunning
		}
		if spec.Loopback {
			flags |= net.FlagLoopback
		}
		if spec.Broadcast {
			flags |= net.FlagBroadcast
		}
		if spec.PointToPoint {
			flags |= net.FlagPointToPoint
		}
		if spec.Multicast {
			flags |= net.FlagMulticast
		}
		idx := spec.Index
		if idx <= 0 {
			idx = i + 1
		}
		mtu := spec.MTU
		if mtu <= 0 {
			mtu = 1500
		}
		addrs := make([]net.Addr, 0, len(spec.Addrs))
		for _, rawAddr := range spec.Addrs {
			rawAddr = strings.TrimSpace(rawAddr)
			if rawAddr == "" {
				continue
			}
			if pfx, err := netip.ParsePrefix(rawAddr); err == nil {
				ip := pfx.Addr().Unmap()
				bits := ip.BitLen()
				addrs = append(addrs, &net.IPNet{
					IP:   net.IP(ip.AsSlice()),
					Mask: net.CIDRMask(pfx.Bits(), bits),
				})
				continue
			}
			if addr, err := netip.ParseAddr(rawAddr); err == nil {
				ip := addr.Unmap()
				bits := ip.BitLen()
				addrs = append(addrs, &net.IPNet{
					IP:   net.IP(ip.AsSlice()),
					Mask: net.CIDRMask(bits, bits),
				})
			}
		}
		ifi := &net.Interface{
			Index: idx,
			MTU:   mtu,
			Name:  name,
			Flags: flags,
		}
		out = append(out, netmon.Interface{
			Interface: ifi,
			AltAddrs:  addrs,
		})
		if spec.DefaultRoute && defaultIf == "" {
			defaultIf = name
			defaultGw = strings.TrimSpace(spec.Gateway)
		}
	}
	if len(out) == 0 {
		out = append(out, syntheticLoopbackInterface())
	}
	return out, defaultIf, defaultGw, nil
}
