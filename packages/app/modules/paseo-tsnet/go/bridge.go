package tsnetbridge

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"
)

type dialFunc func(ctx context.Context, network, address string) (net.Conn, error)

// loopbackBridge exposes an authenticated 127.0.0.1 HTTP + WebSocket bridge
// so Paseo JS/Native clients can reach Tailnet daemons without touching Android's
// VpnService or leaking 100.x.y.z traffic to third-party phone VPNs.
type loopbackBridge struct {
	listener  net.Listener
	server    *http.Server
	token     string
	port      int
	dial      dialFunc
	isTailnet func(host string) bool
}

func newLoopbackBridge(dial dialFunc, isTailnet func(host string) bool) (*loopbackBridge, error) {
	tokenBytes := make([]byte, 24)
	if _, err := rand.Read(tokenBytes); err != nil {
		return nil, fmt.Errorf("generate bridge token: %w", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen loopback bridge: %w", err)
	}
	b := &loopbackBridge{
		listener:  ln,
		token:     hex.EncodeToString(tokenBytes),
		port:      ln.Addr().(*net.TCPAddr).Port,
		dial:      dial,
		isTailnet: isTailnet,
	}
	b.server = &http.Server{
		Handler:           b,
		ReadHeaderTimeout: 15 * time.Second,
	}
	go func() {
		_ = b.server.Serve(ln)
	}()
	return b, nil
}

func (b *loopbackBridge) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = b.server.Shutdown(ctx)
	return b.listener.Close()
}

func (b *loopbackBridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	target, ok := parseBridgePath(r.URL.Path)
	if !ok {
		http.Error(w, "invalid tsnet bridge path", http.StatusBadRequest)
		return
	}
	if subtle.ConstantTimeCompare([]byte(target.Token), []byte(b.token)) != 1 {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	host, _, err := net.SplitHostPort(target.HostPort)
	if err != nil {
		host = target.HostPort
		target.HostPort = net.JoinHostPort(host, defaultPortForScheme(target.Scheme))
	}
	if b.isTailnet != nil && !b.isTailnet(host) {
		http.Error(w, "target host is not on tailnet", http.StatusForbidden)
		return
	}

	if isWebSocketUpgrade(r) {
		b.serveWebSocket(w, r, target, host)
		return
	}
	b.serveHTTP(w, r, target)
}

func (b *loopbackBridge) serveWebSocket(
	w http.ResponseWriter,
	r *http.Request,
	target parsedBridgeTarget,
	host string,
) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return
	}

	dialCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	upstreamConn, err := b.dial(dialCtx, "tcp", target.HostPort)
	if err != nil {
		http.Error(w, fmt.Sprintf("tsnet dial failed: %v", err), http.StatusBadGateway)
		return
	}

	if target.Scheme == "wss" || target.Scheme == "https" {
		tlsConn := tls.Client(upstreamConn, &tls.Config{
			ServerName: host,
			MinVersion: tls.VersionTLS12,
		})
		if err := tlsConn.HandshakeContext(dialCtx); err != nil {
			_ = upstreamConn.Close()
			http.Error(w, fmt.Sprintf("tsnet tls handshake failed: %v", err), http.StatusBadGateway)
			return
		}
		upstreamConn = tlsConn
	}

	clientConn, clientBuf, err := hj.Hijack()
	if err != nil {
		_ = upstreamConn.Close()
		return
	}

	// Reconstruct the HTTP/1.1 Upgrade request with the real upstream path & Host header.
	reqURI := target.UpstreamPath
	if r.URL.RawQuery != "" {
		reqURI += "?" + r.URL.RawQuery
	}
	outReq := r.Clone(context.Background())
	outReq.URL = &url.URL{Path: target.UpstreamPath, RawQuery: r.URL.RawQuery}
	outReq.RequestURI = reqURI
	outReq.Host = target.HostPort
	rewriteLoopbackOriginHeader(outReq.Header, target)

	if err := writeRawUpgradeRequest(upstreamConn, outReq, reqURI); err != nil {
		_ = upstreamConn.Close()
		_ = clientConn.Close()
		return
	}

	spliceBidirectional(clientConn, clientBuf, upstreamConn)
}

func writeRawUpgradeRequest(dst io.Writer, req *http.Request, requestURI string) error {
	bw := bufio.NewWriter(dst)
	if _, err := fmt.Fprintf(bw, "%s %s HTTP/1.1\r\n", req.Method, requestURI); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(bw, "Host: %s\r\n", req.Host); err != nil {
		return err
	}
	if err := req.Header.WriteSubset(bw, map[string]bool{"Host": true}); err != nil {
		return err
	}
	if _, err := bw.WriteString("\r\n"); err != nil {
		return err
	}
	return bw.Flush()
}

func spliceBidirectional(clientConn net.Conn, clientBuf *bufio.ReadWriter, upstreamConn net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)

	// Flush any bytes already buffered by net/http before copying the rest.
	go func() {
		defer wg.Done()
		if clientBuf != nil && clientBuf.Reader.Buffered() > 0 {
			_, _ = io.CopyN(upstreamConn, clientBuf.Reader, int64(clientBuf.Reader.Buffered()))
		}
		_, _ = io.Copy(upstreamConn, clientConn)
		closeWrite(upstreamConn)
	}()

	go func() {
		defer wg.Done()
		_, _ = io.Copy(clientConn, upstreamConn)
		closeWrite(clientConn)
	}()

	wg.Wait()
	_ = clientConn.Close()
	_ = upstreamConn.Close()
}

func closeWrite(c net.Conn) {
	type halfCloser interface{ CloseWrite() error }
	if hc, ok := c.(halfCloser); ok {
		_ = hc.CloseWrite()
	}
}

func (b *loopbackBridge) serveHTTP(w http.ResponseWriter, r *http.Request, target parsedBridgeTarget) {
	httpScheme := "http"
	if target.Scheme == "https" || target.Scheme == "wss" {
		httpScheme = "https"
	}
	transport := &http.Transport{
		DialContext:           b.dial,
		ForceAttemptHTTP2:     false,
		ResponseHeaderTimeout: 30 * time.Second,
	}
	defer transport.CloseIdleConnections()

	proxy := &httputil.ReverseProxy{
		Transport: transport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme = httpScheme
			pr.Out.URL.Host = target.HostPort
			pr.Out.URL.Path = target.UpstreamPath
			pr.Out.URL.RawPath = ""
			pr.Out.URL.RawQuery = r.URL.RawQuery
			pr.Out.Host = target.HostPort
			rewriteLoopbackOriginHeader(pr.Out.Header, target)
		},
		ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, err error) {
			http.Error(rw, fmt.Sprintf("tsnet http bridge error: %v", err), http.StatusBadGateway)
		},
	}
	proxy.ServeHTTP(w, r)
}

func isWebSocketUpgrade(r *http.Request) bool {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return false
	}
	for _, v := range r.Header.Values("Connection") {
		for _, part := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), "upgrade") {
				return true
			}
		}
	}
	return false
}

func defaultPortForScheme(scheme string) string {
	switch scheme {
	case "https", "wss":
		return "443"
	default:
		return "80"
	}
}

// rewriteLoopbackOriginHeader rewrites a loopback Origin (e.g. "http://127.0.0.1:41241"
// auto-synthesized by React Native / OkHttp from our loopback bridge URL) to match the
// real Tailnet target Host so Paseo's same-origin WebSocket/CORS validation succeeds.
// Non-loopback origins are preserved verbatim.
func rewriteLoopbackOriginHeader(h http.Header, target parsedBridgeTarget) {
	rawOrigin := strings.TrimSpace(h.Get("Origin"))
	if rawOrigin == "" {
		return
	}
	u, err := url.Parse(rawOrigin)
	if err != nil {
		return
	}
	if !isLoopbackOriginHost(u.Hostname()) {
		return
	}
	httpScheme := "http"
	if target.Scheme == "https" || target.Scheme == "wss" {
		httpScheme = "https"
	}
	h.Set("Origin", httpScheme+"://"+target.HostPort)
}

func isLoopbackOriginHost(host string) bool {
	h := strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	if h == "localhost" {
		return true
	}
	ip, err := netip.ParseAddr(h)
	return err == nil && ip.IsLoopback()
}
