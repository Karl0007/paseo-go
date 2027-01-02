package tsnetbridge

// PlatformBridge is implemented by native mobile hosts (Kotlin on Android,
// Swift on iOS) so the Go core stays platform-neutral and gomobile-bindable.
type PlatformBridge interface {
	// GetInterfacesJSON returns a JSON array of interfaceSpec entries describing
	// active OS network interfaces, avoiding restricted NETLINK_ROUTE calls on
	// Android 11+.
	GetInterfacesJSON() string
	// GetSystemProxy returns the current OS HTTP proxy as "host:port" or "" if
	// no system HTTP proxy is configured.
	GetSystemProxy() string
	// OnStatusChange is invoked asynchronously whenever the engine status
	// changes (login URL ready, connected, network epoch changed, error, etc.).
	OnStatusChange(statusJSON string)
}

type startConfig struct {
	Hostname            string   `json:"hostname"`
	AuthKey             string   `json:"authKey,omitempty"`
	ControlURL          string   `json:"controlUrl,omitempty"`
	ExtraTailnetDomains []string `json:"extraTailnetDomains,omitempty"`
	ExtraTailnetCIDRs   []string `json:"extraTailnetCidrs,omitempty"`
}

type interfaceSpec struct {
	Name         string   `json:"name"`
	Index        int      `json:"index"`
	MTU          int      `json:"mtu"`
	Up           bool     `json:"up"`
	Loopback     bool     `json:"loopback"`
	Broadcast    bool     `json:"broadcast"`
	PointToPoint bool     `json:"pointToPoint"`
	Multicast    bool     `json:"multicast"`
	Addrs        []string `json:"addrs"`
	DefaultRoute bool     `json:"defaultRoute,omitempty"`
	Gateway      string   `json:"gateway,omitempty"`
}

type statusSnapshot struct {
	State          string   `json:"state"`
	Running        bool     `json:"running"`
	NeedsLogin     bool     `json:"needsLogin"`
	AuthURL        string   `json:"authUrl,omitempty"`
	TailnetIP4     string   `json:"tailnetIp4,omitempty"`
	TailnetIP6     string   `json:"tailnetIp6,omitempty"`
	Hostname       string   `json:"hostname,omitempty"`
	DNSName        string   `json:"dnsName,omitempty"`
	MagicDNSSuffix string   `json:"magicDnsSuffix,omitempty"`
	DERPRegion     string   `json:"derpRegion,omitempty"`
	PeerCount      int      `json:"peerCount"`
	OnlinePeers    int      `json:"onlinePeers"`
	BridgePort     int      `json:"bridgePort"`
	BridgeToken    string   `json:"bridgeToken,omitempty"`
	ProxyPort      int      `json:"proxyPort"`
	NetworkEpoch   int      `json:"networkEpoch"`
	LastError      string   `json:"lastError,omitempty"`
	RecentLogs     []string `json:"recentLogs,omitempty"`
}

type peerInfo struct {
	ID           string   `json:"id"`
	HostName     string   `json:"hostName"`
	DNSName      string   `json:"dnsName"`
	TailscaleIPs []string `json:"tailscaleIps"`
	Online       bool     `json:"online"`
	Active       bool     `json:"active"`
	CurAddr      string   `json:"curAddr,omitempty"`
	Relay        string   `json:"relay,omitempty"`
	OS           string   `json:"os,omitempty"`
}

type dialTestResult struct {
	OK        bool   `json:"ok"`
	HostPort  string `json:"hostPort"`
	LatencyMs int64  `json:"latencyMs"`
	CurAddr   string `json:"curAddr,omitempty"`
	Relay     string `json:"relay,omitempty"`
	Error     string `json:"error,omitempty"`
}
