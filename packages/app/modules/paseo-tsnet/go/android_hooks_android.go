//go:build android

package tsnetbridge

import "tailscale.com/net/netmon"

func updatePlatformDefaultRoute(ifName, gateway string) {
	netmon.UpdateLastKnownDefaultRouteInterface(ifName)
	netmon.UpdateLastKnownDefaultGateway(gateway)
}
