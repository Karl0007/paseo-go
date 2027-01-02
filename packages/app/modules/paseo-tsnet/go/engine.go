package tsnetbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

const (
	maxRecentLogs           = 40
	defaultNetDebounceDelay = 450 * time.Millisecond
)

// Engine manages an embedded userspace Tailscale node (tsnet.Server) plus the
// loopback Paseo bridge and WebView smart proxy. All exported methods follow
// gomobile bind constraints (primitive types / strings / errors).
type Engine struct {
	stateDir string
	bridge   PlatformBridge

	mu               sync.Mutex
	started          bool
	srv              *tsnet.Server
	localClient      *local.Client
	wsBridge         *loopbackBridge
	httpProxy        *smartProxy
	watchCancel      context.CancelFunc
	status           statusSnapshot
	matcher          routeMatcher
	peers            []peerInfo
	netDebounceTimer *time.Timer
	netDebounceDelay time.Duration
}

// NewEngine creates an Engine whose persistent Tailscale node state lives under stateDir.
func NewEngine(stateDir string, bridge PlatformBridge) *Engine {
	setActivePlatformBridge(bridge)
	return &Engine{
		stateDir: stateDir,
		bridge:   bridge,
		status: statusSnapshot{
			State: "Stopped",
		},
		matcher: routeMatcher{
			PeerHostnames: make(map[string]struct{}),
		},
		netDebounceDelay: defaultNetDebounceDelay,
	}
}

// Start starts the embedded tsnet node, loopback Paseo bridge, and WebView smart proxy.
// Calling Start while already running returns the current status JSON without restarting.
func (e *Engine) Start(configJSON string) (string, error) {
	var cfg startConfig
	if strings.TrimSpace(configJSON) != "" {
		if err := json.Unmarshal([]byte(configJSON), &cfg); err != nil {
			return "", fmt.Errorf("parse start config: %w", err)
		}
	}

	e.mu.Lock()
	if e.started {
		snap := e.snapshotLocked()
		e.mu.Unlock()
		return marshalJSON(snap), nil
	}
	hostname := strings.TrimSpace(cfg.Hostname)
	if hostname == "" {
		hostname = "paseo-go-mobile"
	}
	e.matcher = routeMatcher{
		ExtraDomains:  cfg.ExtraTailnetDomains,
		ExtraCIDRs:    parseExtraCIDRs(cfg.ExtraTailnetCIDRs),
		PeerHostnames: make(map[string]struct{}),
	}
	e.status = statusSnapshot{
		State:        "Starting",
		Hostname:     hostname,
		NetworkEpoch: e.status.NetworkEpoch,
		RecentLogs:   e.status.RecentLogs,
	}
	e.mu.Unlock()

	if e.bridge != nil {
		setActivePlatformBridge(e.bridge)
		// Seed initial Android default route before tsnet starts.
		_, _ = getAndroidSafeInterfaces()
	}

	if err := os.MkdirAll(e.stateDir, 0o700); err != nil {
		e.setError(fmt.Sprintf("create state dir: %v", err))
		return "", err
	}

	srv := &tsnet.Server{
		Dir:        e.stateDir,
		Hostname:   hostname,
		AuthKey:    strings.TrimSpace(cfg.AuthKey),
		ControlURL: strings.TrimSpace(cfg.ControlURL),
		Ephemeral:  false,
		Logf:       e.appendLog,
		UserLogf:   e.appendLog,
	}

	if err := srv.Start(); err != nil {
		_ = srv.Close()
		e.setError(fmt.Sprintf("tsnet start failed: %v", err))
		return "", err
	}

	lc, err := srv.LocalClient()
	if err != nil {
		_ = srv.Close()
		e.setError(fmt.Sprintf("tsnet local client failed: %v", err))
		return "", err
	}

	wsBridge, err := newLoopbackBridge(srv.Dial, e.isTailnetHost)
	if err != nil {
		_ = srv.Close()
		e.setError(fmt.Sprintf("loopback bridge failed: %v", err))
		return "", err
	}

	var sysProxyFn func() string
	if e.bridge != nil {
		sysProxyFn = e.bridge.GetSystemProxy
	}
	httpProxy, err := newSmartProxy(srv.Dial, nil, sysProxyFn, e.isTailnetHost)
	if err != nil {
		_ = wsBridge.Close()
		_ = srv.Close()
		e.setError(fmt.Sprintf("smart proxy failed: %v", err))
		return "", err
	}

	watchCtx, watchCancel := context.WithCancel(context.Background())

	e.mu.Lock()
	e.started = true
	e.srv = srv
	e.localClient = lc
	e.wsBridge = wsBridge
	e.httpProxy = httpProxy
	e.watchCancel = watchCancel
	e.status.BridgePort = wsBridge.port
	e.status.BridgeToken = wsBridge.token
	e.status.ProxyPort = httpProxy.port
	e.status.LastError = ""
	initialSnap := e.snapshotLocked()
	e.mu.Unlock()

	e.emitStatus(initialSnap)
	go e.watchIPNLoop(watchCtx, lc, srv)

	return marshalJSON(initialSnap), nil
}

// Stop shuts down the loopback servers and embedded Tailscale node cleanly.
func (e *Engine) Stop() error {
	e.mu.Lock()
	if !e.started {
		e.mu.Unlock()
		return nil
	}
	e.started = false
	cancel := e.watchCancel
	wsBridge := e.wsBridge
	httpProxy := e.httpProxy
	srv := e.srv
	if e.netDebounceTimer != nil {
		e.netDebounceTimer.Stop()
		e.netDebounceTimer = nil
	}
	e.watchCancel = nil
	e.wsBridge = nil
	e.httpProxy = nil
	e.srv = nil
	e.localClient = nil
	e.peers = nil
	e.status = statusSnapshot{
		State:        "Stopped",
		Hostname:     e.status.Hostname,
		NetworkEpoch: e.status.NetworkEpoch,
		RecentLogs:   e.status.RecentLogs,
	}
	snap := e.snapshotLocked()
	e.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if httpProxy != nil {
		_ = httpProxy.Close()
	}
	if wsBridge != nil {
		_ = wsBridge.Close()
	}
	var closeErr error
	if srv != nil {
		closeErr = srv.Close()
	}
	e.emitStatus(snap)
	return closeErr
}

// StartInteractiveLogin requests a fresh Tailscale interactive login URL.
// The resulting URL arrives via OnStatusChange in the status's authUrl field.
func (e *Engine) StartInteractiveLogin() error {
	e.mu.Lock()
	lc := e.localClient
	e.mu.Unlock()
	if lc == nil {
		return errors.New("tsnet engine is not started")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := lc.StartLoginInteractive(ctx); err != nil {
		e.setError(fmt.Sprintf("start login failed: %v", err))
		return err
	}
	return nil
}

// Logout logs this node out of the tailnet, stops the engine, and clears saved
// Tailscale state so the next Start begins cleanly in NeedsLogin.
func (e *Engine) Logout() error {
	e.mu.Lock()
	lc := e.localClient
	e.mu.Unlock()

	if lc != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		_ = lc.Logout(ctx)
		cancel()
	}
	_ = e.Stop()
	if e.stateDir != "" {
		_ = os.RemoveAll(e.stateDir)
	}
	return nil
}

// NotifyNetworkChanged is called by Android's ConnectivityManager.NetworkCallback
// (or iOS NWPathMonitor) whenever Wi-Fi/Cellular/VPN changes. It updates the
// platform default route and schedules a trailing-debounced link-change injection
// so rapid VPN toggle bursts settle cleanly on the final active network.
func (e *Engine) NotifyNetworkChanged(defaultIfName, defaultGateway string) error {
	updatePlatformDefaultRoute(strings.TrimSpace(defaultIfName), strings.TrimSpace(defaultGateway))

	e.mu.Lock()
	if !e.started {
		e.mu.Unlock()
		return nil
	}
	delay := e.netDebounceDelay
	if delay <= 0 {
		delay = defaultNetDebounceDelay
	}
	if e.netDebounceTimer != nil {
		e.netDebounceTimer.Stop()
	}
	e.netDebounceTimer = time.AfterFunc(delay, e.flushNetworkChange)
	e.mu.Unlock()
	return nil
}

func (e *Engine) flushNetworkChange() {
	// Re-read the final settled platform interfaces and default route once the
	// OS callback burst finishes.
	if e.bridge != nil {
		_, _ = getAndroidSafeInterfaces()
	}

	e.mu.Lock()
	if !e.started {
		e.mu.Unlock()
		return
	}
	e.netDebounceTimer = nil
	srv := e.srv
	lc := e.localClient
	e.status.NetworkEpoch++
	snap := e.snapshotLocked()
	e.mu.Unlock()

	if srv != nil {
		if sys := srv.Sys(); sys != nil {
			if nm, ok := sys.NetMon.GetOK(); ok && nm != nil {
				nm.InjectEvent()
			}
		}
	}
	e.emitStatus(snap)

	if lc != nil && srv != nil {
		go func() {
			time.Sleep(1500 * time.Millisecond)
			e.refreshFullStatus(context.Background(), lc, srv)
		}()
	}
}

// GetStatusJSON returns the latest status snapshot as JSON.
func (e *Engine) GetStatusJSON() string {
	e.mu.Lock()
	snap := e.snapshotLocked()
	e.mu.Unlock()
	return marshalJSON(snap)
}

// GetPeersJSON returns the current tailnet peer list as JSON.
func (e *Engine) GetPeersJSON() string {
	e.mu.Lock()
	peers := append([]peerInfo(nil), e.peers...)
	e.mu.Unlock()
	if peers == nil {
		peers = []peerInfo{}
	}
	return marshalJSON(peers)
}

// TestDial performs a real TCP dial through tsnet to hostPort (e.g. "100.89.111.70:6767")
// and returns a JSON dialTestResult with latency and direct-vs-DERP peer info.
func (e *Engine) TestDial(hostPort string, timeoutMs int) (string, error) {
	e.mu.Lock()
	srv := e.srv
	lc := e.localClient
	e.mu.Unlock()
	if srv == nil {
		res := dialTestResult{OK: false, HostPort: hostPort, Error: "tsnet engine is not started"}
		return marshalJSON(res), nil
	}
	if timeoutMs <= 0 {
		timeoutMs = 8000
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	start := time.Now()
	conn, err := srv.Dial(ctx, "tcp", strings.TrimSpace(hostPort))
	elapsed := time.Since(start).Milliseconds()
	if err != nil {
		res := dialTestResult{
			OK:        false,
			HostPort:  hostPort,
			LatencyMs: elapsed,
			Error:     err.Error(),
		}
		return marshalJSON(res), nil
	}
	_ = conn.Close()

	res := dialTestResult{
		OK:        true,
		HostPort:  hostPort,
		LatencyMs: elapsed,
	}
	if lc != nil {
		if st, err := lc.Status(ctx); err == nil && st != nil {
			host, _, _ := net.SplitHostPort(strings.TrimSpace(hostPort))
			normHost := strings.TrimSuffix(strings.ToLower(strings.Trim(host, "[]")), ".")
			parsedIP, ipErr := netip.ParseAddr(normHost)
			for _, peer := range st.Peer {
				matched := false
				if ipErr == nil {
					for _, pip := range peer.TailscaleIPs {
						if pip == parsedIP {
							matched = true
							break
						}
					}
				} else if normHost != "" {
					peerHost := strings.ToLower(strings.TrimSpace(peer.HostName))
					peerDNS := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(peer.DNSName)), ".")
					shortDNS, _, _ := strings.Cut(peerDNS, ".")
					if normHost == peerHost || normHost == peerDNS || (shortDNS != "" && normHost == shortDNS) {
						matched = true
					}
				}
				if matched {
					res.CurAddr = peer.CurAddr
					res.Relay = peer.Relay
					break
				}
			}
		}
	}
	return marshalJSON(res), nil
}

func (e *Engine) watchIPNLoop(ctx context.Context, lc *local.Client, srv *tsnet.Server) {
	watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState|ipn.NotifyInitialStatus)
	if err != nil {
		if ctx.Err() == nil {
			e.setError(fmt.Sprintf("watch ipn bus: %v", err))
		}
		return
	}
	defer watcher.Close()

	// Periodically refresh peer online/DERP status while running.
	ticker := time.NewTicker(12 * time.Second)
	defer ticker.Stop()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				e.refreshFullStatus(ctx, lc, srv)
			}
		}
	}()

	for {
		n, err := watcher.Next()
		if err != nil {
			if ctx.Err() == nil {
				e.setError(fmt.Sprintf("ipn bus closed: %v", err))
			}
			return
		}
		changed := false
		e.mu.Lock()
		if n.State != nil {
			stateStr := n.State.String()
			e.status.State = stateStr
			e.status.Running = *n.State == ipn.Running
			e.status.NeedsLogin = *n.State == ipn.NeedsLogin || *n.State == ipn.NeedsMachineAuth
			if e.status.Running {
				e.status.AuthURL = ""
				e.status.LastError = ""
			}
			changed = true
		}
		if n.BrowseToURL != nil && *n.BrowseToURL != "" {
			e.status.AuthURL = *n.BrowseToURL
			e.status.NeedsLogin = true
			changed = true
		}
		if n.InitialStatus != nil {
			if n.InitialStatus.MagicDNSSuffix != "" {
				e.status.MagicDNSSuffix = n.InitialStatus.MagicDNSSuffix
				e.matcher.MagicDNSSuffix = n.InitialStatus.MagicDNSSuffix
			}
			if n.InitialStatus.Self != nil && n.InitialStatus.Self.DNSName != "" {
				e.status.DNSName = strings.TrimSuffix(n.InitialStatus.Self.DNSName, ".")
			}
			changed = true
		}
		if n.SelfChange != nil {
			if ip4, ip6 := srv.TailscaleIPs(); ip4.IsValid() || ip6.IsValid() {
				if ip4.IsValid() {
					e.status.TailnetIP4 = ip4.String()
				}
				if ip6.IsValid() {
					e.status.TailnetIP6 = ip6.String()
				}
			}
			if n.SelfChange.Name != "" {
				e.status.DNSName = strings.TrimSuffix(n.SelfChange.Name, ".")
			}
			changed = true
		}
		if n.ErrMessage != nil && *n.ErrMessage != "" {
			e.status.LastError = *n.ErrMessage
			changed = true
		}
		var snap statusSnapshot
		if changed {
			snap = e.snapshotLocked()
		}
		e.mu.Unlock()

		if changed {
			e.emitStatus(snap)
			e.refreshFullStatus(ctx, lc, srv)
		}
	}
}

func (e *Engine) refreshFullStatus(ctx context.Context, lc *local.Client, srv *tsnet.Server) {
	stCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	st, err := lc.Status(stCtx)
	if err != nil || st == nil {
		return
	}

	peers := make([]peerInfo, 0, len(st.Peer))
	hostnames := make(map[string]struct{}, len(st.Peer))
	onlineCount := 0
	for _, peer := range st.Peer {
		ips := make([]string, 0, len(peer.TailscaleIPs))
		for _, ip := range peer.TailscaleIPs {
			ips = append(ips, ip.String())
		}
		if peer.Online {
			onlineCount++
		}
		if h := strings.ToLower(strings.TrimSpace(peer.HostName)); h != "" {
			hostnames[h] = struct{}{}
		}
		dnsName := strings.TrimSuffix(peer.DNSName, ".")
		if short, _, ok := strings.Cut(dnsName, "."); ok && short != "" {
			hostnames[strings.ToLower(short)] = struct{}{}
		}
		peers = append(peers, peerInfo{
			ID:           string(peer.ID),
			HostName:     peer.HostName,
			DNSName:      dnsName,
			TailscaleIPs: ips,
			Online:       peer.Online,
			Active:       peer.Active,
			CurAddr:      peer.CurAddr,
			Relay:        peer.Relay,
			OS:           peer.OS,
		})
	}

	e.mu.Lock()
	if !e.started {
		e.mu.Unlock()
		return
	}
	e.peers = peers
	e.matcher.PeerHostnames = hostnames
	e.status.PeerCount = len(peers)
	e.status.OnlinePeers = onlineCount
	if st.BackendState != "" {
		e.status.State = st.BackendState
		e.status.Running = st.BackendState == "Running"
		e.status.NeedsLogin = st.BackendState == "NeedsLogin" || st.BackendState == "NeedsMachineAuth"
	}
	if st.AuthURL != "" && !e.status.Running {
		e.status.AuthURL = st.AuthURL
	}
	if st.Self != nil {
		if st.Self.Relay != "" {
			e.status.DERPRegion = st.Self.Relay
		}
		if st.Self.DNSName != "" {
			e.status.DNSName = strings.TrimSuffix(st.Self.DNSName, ".")
		}
	}
	if st.MagicDNSSuffix != "" {
		e.status.MagicDNSSuffix = st.MagicDNSSuffix
		e.matcher.MagicDNSSuffix = st.MagicDNSSuffix
	}
	if ip4, ip6 := srv.TailscaleIPs(); ip4.IsValid() || ip6.IsValid() {
		if ip4.IsValid() {
			e.status.TailnetIP4 = ip4.String()
		}
		if ip6.IsValid() {
			e.status.TailnetIP6 = ip6.String()
		}
	}
	snap := e.snapshotLocked()
	e.mu.Unlock()

	e.emitStatus(snap)
}

func (e *Engine) isTailnetHost(host string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.matcher.IsTailnetHost(host)
}

func (e *Engine) appendLog(format string, args ...any) {
	line := fmt.Sprintf(format, args...)
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}
	e.mu.Lock()
	if len(e.status.RecentLogs) >= maxRecentLogs {
		e.status.RecentLogs = append(e.status.RecentLogs[1:], line)
	} else {
		e.status.RecentLogs = append(e.status.RecentLogs, line)
	}
	e.mu.Unlock()
}

func (e *Engine) setError(msg string) {
	e.mu.Lock()
	e.status.LastError = msg
	snap := e.snapshotLocked()
	e.mu.Unlock()
	e.emitStatus(snap)
}

func (e *Engine) snapshotLocked() statusSnapshot {
	snap := e.status
	if len(e.status.RecentLogs) > 0 {
		snap.RecentLogs = append([]string(nil), e.status.RecentLogs...)
	}
	return snap
}

func (e *Engine) emitStatus(snap statusSnapshot) {
	if e.bridge == nil {
		return
	}
	e.bridge.OnStatusChange(marshalJSON(snap))
}

func marshalJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(b)
}
