package tsnetbridge

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// smartProxy is a 127.0.0.1 HTTP / HTTPS-CONNECT proxy consumed by Android
// WebView's ProxyController (and future iOS WKWebsiteDataStore proxy config).
// Tailnet destinations dial via tsnet; public internet destinations (CDNs,
// fonts, scripts embedded in intranet apps) dial via the system network (so
// they flow naturally through whatever phone VPN the user has enabled).
type smartProxy struct {
	listener       net.Listener
	server         *http.Server
	port           int
	dialTailnet    dialFunc
	dialDirect     dialFunc
	getSystemProxy func() string
	isTailnet      func(host string) bool
}

func newSmartProxy(
	dialTailnet dialFunc,
	dialDirect dialFunc,
	getSystemProxy func() string,
	isTailnet func(host string) bool,
) (*smartProxy, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen smart proxy: %w", err)
	}
	if dialDirect == nil {
		d := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
		dialDirect = d.DialContext
	}
	p := &smartProxy{
		listener:       ln,
		port:           ln.Addr().(*net.TCPAddr).Port,
		dialTailnet:    dialTailnet,
		dialDirect:     dialDirect,
		getSystemProxy: getSystemProxy,
		isTailnet:      isTailnet,
	}
	p.server = &http.Server{
		Handler:           p,
		ReadHeaderTimeout: 15 * time.Second,
	}
	go func() {
		_ = p.server.Serve(ln)
	}()
	return p, nil
}

func (p *smartProxy) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = p.server.Shutdown(ctx)
	return p.listener.Close()
}

func (p *smartProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodConnect {
		p.handleConnect(w, r)
		return
	}
	p.handleHTTP(w, r)
}

func (p *smartProxy) dialTarget(ctx context.Context, hostPort string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(hostPort)
	if err != nil {
		host = hostPort
		port = "80"
		hostPort = net.JoinHostPort(host, port)
	}
	if p.isTailnet != nil && p.isTailnet(host) {
		return p.dialTailnet(ctx, "tcp", hostPort)
	}
	// Non-tailnet destination: honor OS HTTP proxy if the active phone VPN runs
	// in proxy mode; otherwise dial directly (which Android routes through any
	// active TUN VpnService automatically).
	if p.getSystemProxy != nil {
		if sysProxy := strings.TrimSpace(p.getSystemProxy()); sysProxy != "" && !isLoopbackProxy(sysProxy, p.port) {
			return p.dialViaUpstreamHTTPProxy(ctx, sysProxy, hostPort)
		}
	}
	return p.dialDirect(ctx, "tcp", hostPort)
}

func (p *smartProxy) dialViaUpstreamHTTPProxy(ctx context.Context, proxyAddr, targetHostPort string) (net.Conn, error) {
	conn, err := p.dialDirect(ctx, "tcp", proxyAddr)
	if err != nil {
		return nil, err
	}
	connectReq := fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", targetHostPort, targetHostPort)
	if _, err := io.WriteString(conn, connectReq); err != nil {
		_ = conn.Close()
		return nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_ = conn.Close()
		return nil, fmt.Errorf("upstream proxy CONNECT %s returned %s", targetHostPort, resp.Status)
	}
	return conn, nil
}

func (p *smartProxy) handleConnect(w http.ResponseWriter, r *http.Request) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return
	}

	target := r.Host
	if _, _, err := net.SplitHostPort(target); err != nil {
		target = net.JoinHostPort(target, "443")
	}

	dialCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	upstreamConn, err := p.dialTarget(dialCtx, target)
	if err != nil {
		http.Error(w, fmt.Sprintf("proxy connect failed: %v", err), http.StatusBadGateway)
		return
	}

	clientConn, clientBuf, err := hj.Hijack()
	if err != nil {
		_ = upstreamConn.Close()
		return
	}

	if _, err := io.WriteString(clientConn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		_ = upstreamConn.Close()
		_ = clientConn.Close()
		return
	}

	spliceBidirectional(clientConn, clientBuf, upstreamConn)
}

func (p *smartProxy) handleHTTP(w http.ResponseWriter, r *http.Request) {
	targetURL := r.URL
	if targetURL.Scheme == "" {
		targetURL = &url.URL{
			Scheme:   "http",
			Host:     r.Host,
			Path:     r.URL.Path,
			RawQuery: r.URL.RawQuery,
		}
	}
	hostPort := targetURL.Host
	if hostPort == "" {
		hostPort = r.Host
	}
	if hostPort == "" {
		http.Error(w, "missing target host", http.StatusBadRequest)
		return
	}
	if _, _, err := net.SplitHostPort(hostPort); err != nil {
		hostPort = net.JoinHostPort(hostPort, defaultPortForScheme(targetURL.Scheme))
	}

	// Plain HTTP WebSocket upgrade over HTTP proxy (e.g. ws://100.x.y.z:3000/ws).
	if isWebSocketUpgrade(r) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
			return
		}
		dialCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		upstreamConn, err := p.dialTarget(dialCtx, hostPort)
		if err != nil {
			http.Error(w, fmt.Sprintf("proxy ws dial failed: %v", err), http.StatusBadGateway)
			return
		}
		clientConn, clientBuf, err := hj.Hijack()
		if err != nil {
			_ = upstreamConn.Close()
			return
		}
		reqURI := targetURL.RequestURI()
		outReq := r.Clone(context.Background())
		outReq.Host = targetURL.Host
		outReq.Header.Del("Proxy-Connection")
		outReq.Header.Del("Proxy-Authorization")
		if err := writeRawUpgradeRequest(upstreamConn, outReq, reqURI); err != nil {
			_ = upstreamConn.Close()
			_ = clientConn.Close()
			return
		}
		spliceBidirectional(clientConn, clientBuf, upstreamConn)
		return
	}

	outReq := r.Clone(r.Context())
	outReq.RequestURI = ""
	outReq.URL = targetURL
	outReq.Host = targetURL.Host
	stripHopByHopHeaders(outReq.Header)

	tr := &http.Transport{
		DialContext: func(ctx context.Context, _ string, addr string) (net.Conn, error) {
			return p.dialTarget(ctx, addr)
		},
		DisableCompression:    true,
		ResponseHeaderTimeout: 30 * time.Second,
	}
	defer tr.CloseIdleConnections()

	resp, err := tr.RoundTrip(outReq)
	if err != nil {
		http.Error(w, fmt.Sprintf("proxy request failed: %v", err), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	copyHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func isLoopbackProxy(proxyAddr string, selfPort int) bool {
	h, portStr, err := net.SplitHostPort(proxyAddr)
	if err != nil {
		return false
	}
	if portStr != fmt.Sprintf("%d", selfPort) {
		return false
	}
	ip := net.ParseIP(strings.Trim(h, "[]"))
	return (ip != nil && ip.IsLoopback()) || strings.EqualFold(h, "localhost")
}

func stripHopByHopHeaders(h http.Header) {
	for _, k := range []string{
		"Proxy-Connection",
		"Proxy-Authenticate",
		"Proxy-Authorization",
		"Keep-Alive",
		"Te",
		"Trailers",
		"Transfer-Encoding",
	} {
		h.Del(k)
	}
}

func copyHeaders(dst, src http.Header) {
	for k, vals := range src {
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}
