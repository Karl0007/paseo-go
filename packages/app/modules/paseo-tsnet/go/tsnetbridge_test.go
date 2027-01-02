package tsnetbridge

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestParsePlatformInterfaces(t *testing.T) {
	raw := `[
		{"name":"lo","index":1,"mtu":65536,"up":true,"loopback":true,"addrs":["127.0.0.1/8","::1/128"]},
		{"name":"wlan0","index":5,"mtu":1500,"up":true,"broadcast":true,"multicast":true,"defaultRoute":true,"gateway":"192.168.1.1","addrs":["192.168.1.42/24"]}
	]`
	ifaces, defIf, defGw, err := parsePlatformInterfaces(raw)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(ifaces) != 2 {
		t.Fatalf("expected 2 interfaces, got %d", len(ifaces))
	}
	if defIf != "wlan0" || defGw != "192.168.1.1" {
		t.Fatalf("unexpected default route: if=%q gw=%q", defIf, defGw)
	}
	addrs, err := ifaces[1].Addrs()
	if err != nil || len(addrs) != 1 || addrs[0].String() != "192.168.1.42/24" {
		t.Fatalf("unexpected wlan0 addrs: %v (err=%v)", addrs, err)
	}
}

func TestRouteMatcher(t *testing.T) {
	m := &routeMatcher{
		MagicDNSSuffix: "tail07ded5.ts.net",
		ExtraDomains:   []string{"home.lan"},
		ExtraCIDRs:     parseExtraCIDRs([]string{"192.168.50.0/24"}),
		PeerHostnames:  map[string]struct{}{"desktop-qhargh6": {}},
	}

	cases := []struct {
		host string
		want bool
	}{
		{"100.89.111.70", true},
		{"100.64.0.1", true},
		{"100.127.255.254", true},
		{"100.63.255.254", false},
		{"100.128.0.1", false},
		{"fd7a:115c:a1e0::1", true},
		{"[fd7a:115c:a1e0::1]", true},
		{"laptop.tail07ded5.ts.net", true},
		{"nas.ts.net.", true},
		{"desktop-qhargh6", true},
		{"router.home.lan", true},
		{"192.168.50.10", true},
		{"192.168.1.10", false},
		{"cdn.jsdelivr.net", false},
		{"google.com", false},
	}
	for _, tc := range cases {
		if got := m.IsTailnetHost(tc.host); got != tc.want {
			t.Errorf("IsTailnetHost(%q) = %v, want %v", tc.host, got, tc.want)
		}
	}
}

func TestParseBridgePath(t *testing.T) {
	parsed, ok := parseBridgePath("/_tsnet/secret123/ws/100.79.101.62:6767/ws")
	if !ok {
		t.Fatal("expected valid bridge path")
	}
	if parsed.Token != "secret123" || parsed.Scheme != "ws" || parsed.HostPort != "100.79.101.62:6767" || parsed.UpstreamPath != "/ws" {
		t.Fatalf("unexpected parse result: %+v", parsed)
	}

	if _, ok := parseBridgePath("/_tsnet/secret123/ftp/100.79.101.62:21/file"); ok {
		t.Fatal("expected unsupported scheme to fail")
	}
	if _, ok := parseBridgePath("/wrong/path"); ok {
		t.Fatal("expected invalid prefix to fail")
	}
}

func TestLoopbackBridgeHTTPAndSecurity(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Upstream-Host", r.Host)
		w.Header().Set("X-Upstream-Origin", r.Header.Get("Origin"))
		_, _ = fmt.Fprintf(w, "path=%s&q=%s", r.URL.Path, r.URL.RawQuery)
	}))
	defer upstream.Close()
	upstreamAddr := strings.TrimPrefix(upstream.URL, "http://")

	var dialedHost string
	bridge, err := newLoopbackBridge(
		func(ctx context.Context, network, addr string) (net.Conn, error) {
			dialedHost = addr
			return (&net.Dialer{}).DialContext(ctx, network, upstreamAddr)
		},
		func(host string) bool { return host == "100.79.101.62" },
	)
	if err != nil {
		t.Fatalf("newLoopbackBridge: %v", err)
	}
	defer bridge.Close()

	// 1. Valid token + tailnet host succeeds and rewrites loopback Origin to target host.
	reqURL := fmt.Sprintf("http://127.0.0.1:%d/_tsnet/%s/http/100.79.101.62:6767/api/files/download?token=abc", bridge.port, bridge.token)
	req, err := http.NewRequest(http.MethodGet, reqURL, nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Origin", fmt.Sprintf("http://127.0.0.1:%d", bridge.port))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET through bridge: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, body)
	}
	if string(body) != "path=/api/files/download&q=token=abc" {
		t.Fatalf("unexpected body: %q", string(body))
	}
	if dialedHost != "100.79.101.62:6767" {
		t.Fatalf("dialedHost=%q, want 100.79.101.62:6767", dialedHost)
	}
	if got := resp.Header.Get("X-Upstream-Origin"); got != "http://100.79.101.62:6767" {
		t.Fatalf("X-Upstream-Origin=%q, want http://100.79.101.62:6767", got)
	}

	// 1b. Non-loopback Origin is preserved verbatim.
	req2, _ := http.NewRequest(http.MethodGet, reqURL, nil)
	req2.Header.Set("Origin", "https://console.example.com")
	resp, err = http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("GET custom origin: %v", err)
	}
	_ = resp.Body.Close()
	if got := resp.Header.Get("X-Upstream-Origin"); got != "https://console.example.com" {
		t.Fatalf("X-Upstream-Origin=%q, want https://console.example.com", got)
	}

	// 2. Bad token is rejected with 403.
	badTokURL := fmt.Sprintf("http://127.0.0.1:%d/_tsnet/wrongtoken/http/100.79.101.62:6767/api/files/download", bridge.port)
	resp, err = http.Get(badTokURL)
	if err != nil {
		t.Fatalf("GET bad token: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for bad token, got %d", resp.StatusCode)
	}

	// 3. Non-tailnet host is rejected with 403.
	nonTsURL := fmt.Sprintf("http://127.0.0.1:%d/_tsnet/%s/http/example.com:80/", bridge.port, bridge.token)
	resp, err = http.Get(nonTsURL)
	if err != nil {
		t.Fatalf("GET non-tailnet: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-tailnet host, got %d", resp.StatusCode)
	}
}

func TestLoopbackBridgeWebSocketSplice(t *testing.T) {
	// Raw TCP echo server that completes HTTP 101 Switching Protocols then echoes payload.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen upstream: %v", err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		br := bufio.NewReader(conn)
		req, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		_, _ = fmt.Fprintf(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Seen-Path: %s\r\nX-Seen-Host: %s\r\nX-Seen-Origin: %s\r\n\r\n", req.URL.RequestURI(), req.Host, req.Header.Get("Origin"))
		_, _ = io.Copy(conn, br)
	}()

	bridge, err := newLoopbackBridge(
		func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, ln.Addr().String())
		},
		func(host string) bool { return host == "100.89.111.70" },
	)
	if err != nil {
		t.Fatalf("newLoopbackBridge: %v", err)
	}
	defer bridge.Close()

	conn, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", bridge.port))
	if err != nil {
		t.Fatalf("dial bridge: %v", err)
	}
	defer conn.Close()

	upgradeReq := fmt.Sprintf("GET /_tsnet/%s/ws/100.89.111.70:6767/ws?v=1 HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nOrigin: http://127.0.0.1:%d\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\r\n", bridge.token, bridge.port, bridge.port)
	if _, err := io.WriteString(conn, upgradeReq); err != nil {
		t.Fatalf("write upgrade: %v", err)
	}

	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		t.Fatalf("read upgrade resp: %v", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get("X-Seen-Path"); got != "/ws?v=1" {
		t.Fatalf("X-Seen-Path=%q, want /ws?v=1", got)
	}
	if got := resp.Header.Get("X-Seen-Host"); got != "100.89.111.70:6767" {
		t.Fatalf("X-Seen-Host=%q, want 100.89.111.70:6767", got)
	}
	if got := resp.Header.Get("X-Seen-Origin"); got != "http://100.89.111.70:6767" {
		t.Fatalf("X-Seen-Origin=%q, want http://100.89.111.70:6767", got)
	}

	if _, err := io.WriteString(conn, "ping-over-tsnet"); err != nil {
		t.Fatalf("write payload: %v", err)
	}
	buf := make([]byte, len("ping-over-tsnet"))
	if _, err := io.ReadFull(br, buf); err != nil {
		t.Fatalf("read echoed payload: %v", err)
	}
	if string(buf) != "ping-over-tsnet" {
		t.Fatalf("echoed=%q", string(buf))
	}
}

func TestSmartProxySplitRouting(t *testing.T) {
	tsServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "from-tailnet")
	}))
	defer tsServer.Close()
	pubServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "from-public")
	}))
	defer pubServer.Close()

	var tsDials, pubDials atomic.Int32
	proxy, err := newSmartProxy(
		func(ctx context.Context, network, _ string) (net.Conn, error) {
			tsDials.Add(1)
			return (&net.Dialer{}).DialContext(ctx, network, strings.TrimPrefix(tsServer.URL, "http://"))
		},
		func(ctx context.Context, network, _ string) (net.Conn, error) {
			pubDials.Add(1)
			return (&net.Dialer{}).DialContext(ctx, network, strings.TrimPrefix(pubServer.URL, "http://"))
		},
		nil,
		func(host string) bool { return host == "100.79.101.62" },
	)
	if err != nil {
		t.Fatalf("newSmartProxy: %v", err)
	}
	defer proxy.Close()

	proxyURL, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", proxy.port))
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}}

	// Tailnet request -> tsnet dialer
	resp, err := client.Get("http://100.79.101.62:3000/dashboard")
	if err != nil {
		t.Fatalf("tailnet proxy GET: %v", err)
	}
	b1, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(b1) != "from-tailnet" || tsDials.Load() != 1 {
		t.Fatalf("body=%q tsDials=%d", string(b1), tsDials.Load())
	}

	// Public request -> direct dialer
	resp, err = client.Get("http://cdn.example.com/app.js")
	if err != nil {
		t.Fatalf("public proxy GET: %v", err)
	}
	b2, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(b2) != "from-public" || pubDials.Load() != 1 {
		t.Fatalf("body=%q pubDials=%d", string(b2), pubDials.Load())
	}
}

type stubPlatformBridge struct {
	mu          sync.Mutex
	ifacesCalls int
	emissions   []statusSnapshot
}

func (s *stubPlatformBridge) GetInterfacesJSON() string {
	s.mu.Lock()
	s.ifacesCalls++
	s.mu.Unlock()
	return `[{"name":"lo","index":1,"mtu":65536,"up":true,"loopback":true,"addrs":["127.0.0.1/8"]}]`
}

func (s *stubPlatformBridge) GetSystemProxy() string { return "" }

func (s *stubPlatformBridge) OnStatusChange(statusJSON string) {
	var snap statusSnapshot
	if err := json.Unmarshal([]byte(statusJSON), &snap); err == nil {
		s.mu.Lock()
		s.emissions = append(s.emissions, snap)
		s.mu.Unlock()
	}
}

func TestEngineNotifyNetworkChangedTrailingDebounce(t *testing.T) {
	stub := &stubPlatformBridge{}
	eng := NewEngine(t.TempDir(), stub)
	eng.mu.Lock()
	eng.started = true
	eng.netDebounceDelay = 35 * time.Millisecond
	eng.mu.Unlock()
	defer func() { _ = eng.Stop() }()

	// Simulate an Android VPN toggle burst firing 5 callbacks within 10ms.
	for i := 0; i < 5; i++ {
		if err := eng.NotifyNetworkChanged(fmt.Sprintf("tun%d", i), ""); err != nil {
			t.Fatalf("NotifyNetworkChanged(%d): %v", i, err)
		}
		time.Sleep(2 * time.Millisecond)
	}

	// Wait past the trailing debounce window.
	time.Sleep(120 * time.Millisecond)

	stub.mu.Lock()
	defer stub.mu.Unlock()
	if len(stub.emissions) != 1 {
		t.Fatalf("expected 1 coalesced trailing status emission, got %d", len(stub.emissions))
	}
	if stub.emissions[0].NetworkEpoch != 1 {
		t.Fatalf("NetworkEpoch=%d, want 1", stub.emissions[0].NetworkEpoch)
	}
	if stub.ifacesCalls < 1 {
		t.Fatalf("expected flushNetworkChange to refresh interfaces, got %d calls", stub.ifacesCalls)
	}
}
