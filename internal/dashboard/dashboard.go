// Package dashboard serves the built dashboard bundle and a small JSON API.
package dashboard

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/qr"

	"github.com/KurutoDenzeru/tersio/internal/backup"
	"github.com/KurutoDenzeru/tersio/internal/codegraph"
	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/install"
	"github.com/KurutoDenzeru/tersio/internal/litellm"
	"github.com/KurutoDenzeru/tersio/internal/tokenfold"
	"github.com/KurutoDenzeru/tersio/internal/tree"
	"github.com/KurutoDenzeru/tersio/internal/ui"
	"github.com/KurutoDenzeru/tersio/internal/update"
	"github.com/KurutoDenzeru/tersio/internal/usage"
)

// DistDir finds the built dashboard bundle: $TERSIO_DASHBOARD_DIST, else ./dashboard/dist.
func DistDir() string {
	if dir := os.Getenv("TERSIO_DASHBOARD_DIST"); dir != "" {
		return dir
	}
	source, err := tree.SourceDir()
	if err != nil {
		return ""
	}
	return filepath.Join(source, "dashboard", "dist")
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// Run is the tersio dashboard command. Flags mirror the TS entry: --port (0 picks an
// available port, $TERSIO_DASHBOARD_PORT is the fallback), --bind/--local/--lan,
// --open, --currency, --export <file>, --watch (the Go server serves dist fresh per
// request, so no supervisor child is needed).
func Run(args []string, version string) int {
	port := 3456
	if envPort, err := strconv.Atoi(os.Getenv("TERSIO_DASHBOARD_PORT")); err == nil && envPort > 0 {
		port = envPort
	}
	bind := "127.0.0.1"
	open, watch := false, false
	exportFile, currency := "", ""
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--port":
			if i+1 < len(args) {
				if parsed, err := strconv.Atoi(args[i+1]); err == nil {
					port = parsed
				}
				i++
			}
		case "--bind":
			if i+1 < len(args) {
				bind = args[i+1]
				i++
			}
		case "--local":
			bind = "127.0.0.1"
		case "--lan":
			bind = "0.0.0.0"
		case "--open":
			open = true
		case "--watch":
			watch = true
		case "--export":
			if i+1 < len(args) {
				exportFile = args[i+1]
				i++
			}
		case "--currency":
			if i+1 < len(args) {
				currency = args[i+1]
				i++
			}
		}
	}
	if strings.EqualFold(bind, "lan") {
		bind = "0.0.0.0"
	}
	if currency != "" {
		settings := config.Load()
		settings.Set("currency", currency, "")
		_ = settings.Save()
	}
	if exportFile != "" {
		if err := exportDashboard(exportFile, currency, version); err != nil {
			fmt.Println("[fail] " + err.Error())
			return 1
		}
		fmt.Printf("  [ok] Dashboard exported → %s\n", exportFile)
		return 0
	}
	if port == 0 {
		listener, err := net.Listen("tcp", bind+":0")
		if err != nil {
			fmt.Println("[fail] " + err.Error())
			return 1
		}
		port = listener.Addr().(*net.TCPAddr).Port
		_ = listener.Close()
	}
	if DistDir() == "" {
		fmt.Println("  [note] dashboard bundle not found; serving the API only (run: bun run build:dashboard)")
	}
	if watch {
		fmt.Println("  [note] --watch: the Go binary serves dist fresh per request, so no supervisor is needed")
	}
	addr := bind + ":" + strconv.Itoa(port)
	fmt.Printf("  [ok] Dashboard live → http://127.0.0.1:%d (Ctrl-C to stop)\n", port)
	if bind == "0.0.0.0" {
		for _, lan := range LANURLs(port) {
			fmt.Printf("  [ok] LAN → %s\n", lan)
			if ui.TTY() && os.Getenv("NO_COLOR") == "" {
				if code := qr.Terminal(strings.TrimSuffix(lan, "/")); code != "" {
					fmt.Println(code)
				}
			}
		}
	}
	if open {
		go func() {
			time.Sleep(100 * time.Millisecond)
			_ = OpenBrowser(fmt.Sprintf("http://127.0.0.1:%d/", port))
		}()
	}
	if err := Serve(addr, version); err != nil && !strings.Contains(err.Error(), "Server closed") {
		fmt.Println("[fail] " + err.Error())
		return 1
	}
	return 0
}

// LANURLs lists the non-loopback IPv4 addresses the dashboard is reachable on.
func LANURLs(port int) []string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	var out []string
	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if !ok || ipNet.IP.IsLoopback() || ipNet.IP.To4() == nil {
			continue
		}
		out = append(out, fmt.Sprintf("http://%s:%d/", ipNet.IP.String(), port))
	}
	return out
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

// RequestAllowed rejects DNS rebinding and allows state changes only from same-origin
// loopback clients, so a LAN bind stays read-only for phones on the network.
func RequestAllowed(r *http.Request) bool {
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(strings.ToLower(host), "[]")
	if local, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr); ok && local != nil {
		localHost := local.String()
		if h, _, err := net.SplitHostPort(localHost); err == nil {
			localHost = h
		}
		localHost = strings.TrimPrefix(localHost, "::ffff:")
		if host != localHost && !(host == "localhost" && isLoopbackHost(localHost)) {
			return false
		}
	}
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return true
	}
	remote := r.RemoteAddr
	if h, _, err := net.SplitHostPort(remote); err == nil {
		remote = h
	}
	if !isLoopbackHost(strings.TrimPrefix(remote, "::ffff:")) {
		return false
	}
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return false
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		parsed, err := url.Parse(origin)
		if err != nil {
			return false
		}
		target := "http://" + r.Host
		if parsed.Scheme+"://"+parsed.Host != target {
			return false
		}
	}
	return true
}

// exportDashboard writes a self-contained snapshot of the dashboard: the built bundle
// with the live agent stats, health, and currency inlined, and the brand inlined as a
// data URI (the TS export does the same, plus a doctor report the Go server does not
// have yet).
func exportDashboard(exportFile, currency, version string) error {
	dir := DistDir()
	index := filepath.Join(dir, "index.html")
	raw, err := os.ReadFile(index)
	if err != nil {
		return fmt.Errorf("dashboard bundle missing at %s; run: bun run build:dashboard", index)
	}
	if currency == "" {
		currency = config.Load().String("currency", "", "USD")
	}
	agent := usage.Agent("24h")
	if agent == nil {
		agent = map[string]any{"available": false}
	}
	snapshot := map[string]any{
		"currency": currency,
		"agent":    agent,
		"health":   map[string]any{"ok": true, "version": version},
	}
	body, _ := json.Marshal(snapshot)
	html := string(raw)
	html = strings.Replace(html, "window.__TERSIO_SNAP = null;",
		"window.__TERSIO_SNAP = "+string(body)+";", 1)
	if icon, err := os.ReadFile(filepath.Join(dir, "brand.webp")); err == nil {
		dataURI := "data:image/webp;base64," + base64Encode(icon)
		html = strings.ReplaceAll(html, `src="brand.webp"`, `src="`+dataURI+`"`)
		html = strings.ReplaceAll(html, `href="brand.webp"`, `href="`+dataURI+`"`)
	}
	return os.WriteFile(exportFile, []byte(html), 0o644)
}

func base64Encode(data []byte) string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	var sb strings.Builder
	for i := 0; i < len(data); i += 3 {
		var b [3]byte
		rem := copy(b[:], data[i:])
		sb.WriteByte(alphabet[b[0]>>2])
		sb.WriteByte(alphabet[((b[0]&0x03)<<4)|(b[1]>>4)])
		if rem > 1 {
			sb.WriteByte(alphabet[((b[1]&0x0f)<<2)|(b[2]>>6)])
		} else {
			sb.WriteByte('=')
		}
		if rem > 2 {
			sb.WriteByte(alphabet[b[2]&0x3f])
		} else {
			sb.WriteByte('=')
		}
	}
	return sb.String()
}

// Handler is the dashboard mux: the API routes plus the built bundle when present.
func Handler(version string) *http.ServeMux {
	dir := DistDir()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "version": version})
	})
	mux.HandleFunc("/api/hosts", func(w http.ResponseWriter, _ *http.Request) {
		type row struct {
			ID        string `json:"id"`
			Label     string `json:"label"`
			Installed bool   `json:"installed"`
		}
		out := make([]row, 0, len(hosts.All))
		for _, h := range hosts.All {
			out = append(out, row{ID: h.ID, Label: h.Label, Installed: h.Installed()})
		}
		writeJSON(w, http.StatusOK, out)
	})
	// The dashboard reads its session defaults from /settings, not /api/settings.
	mux.HandleFunc("/settings", func(w http.ResponseWriter, r *http.Request) {
		settings := config.Load()
		if r.Method == http.MethodPost {
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err == nil {
				for key, value := range body {
					settings.Set(key, value, "")
				}
				_ = settings.Save()
			}
		}
		combo := settings.String("comboDefault", "", "off")
		writeJSON(w, http.StatusOK, map[string]any{
			"comboDefault":     combo,
			"comboLevel":       combo,
			"cavemanDefault":   settings.String("cavemanDefault", "", "off"),
			"rtkDefault":       settings.Bool("rtkDefault", "", false),
			"ponytailDefault":  settings.String("ponytailDefault", "", "off"),
			"tokenfoldDefault": settings.String("tokenfoldDefault", "", "off"),
			"codegraphDefault": settings.String("codegraphDefault", "", "on"),
			"codegraphSync":    settings.String("codegraphSync", "", "live"),
		})
	})
	// The usage pages read /api/agent, built from the shared usage database.
	mux.HandleFunc("/api/agent", func(w http.ResponseWriter, r *http.Request) {
		usage.Sync()
		if stats := usage.Agent(r.URL.Query().Get("range")); stats != nil {
			writeJSON(w, http.StatusOK, map[string]any{"agent": stats})
			return
		}
		empty := []any{}
		writeJSON(w, http.StatusOK, map[string]any{"agent": map[string]any{
			"available":   false,
			"range":       "24h",
			"bucketMs":    0,
			"cutoff":      0,
			"generatedAt": time.Now().UnixMilli(),
			"overall": map[string]any{
				"requests": 0, "failed": 0, "successful": 0, "errorRate": 0,
				"cacheRate": 0, "costUsd": 0, "unpricedRequests": 0,
				"avgDurationMs": 0, "avgTtftMs": 0, "avgTokensPerSecond": 0,
				"maxDurationMs": nil, "firstTs": nil, "lastTs": nil,
			},
			"byModel": empty, "byProvider": empty, "byProject": empty, "byAgentType": empty,
			"series": empty, "seriesByProvider": empty, "modelSeries": empty,
			"modelPerformance": empty, "hourOfDay": empty, "topModels": empty,
			"recent": empty, "errorGroups": empty, "errorModels": empty, "traces": empty,
			"tools": empty, "toolsByModel": empty, "toolSeries": empty,
			"usageSeries": empty, "windowInsights": empty, "providerHourly": empty,
			"errors":       empty,
			"rtk":          map[string]any{"measured": false},
			"tokenfold":    map[string]any{"measured": false},
			"requestStats": map[string]any{},
		}})
	})
	mux.HandleFunc("/api/logs", func(w http.ResponseWriter, r *http.Request) {
		raw, err := os.ReadFile(filepath.Join(config.Home(), "activity.jsonl"))
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"lines": []string{}})
			return
		}
		lines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
		if len(lines) > 500 {
			lines = lines[len(lines)-500:]
		}
		writeJSON(w, http.StatusOK, map[string]any{"lines": lines})
	})
	mux.HandleFunc("/api/data", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"dir": backup.Dir(), "keep": 14, "backups": backup.List(),
			"sources": []any{}, "schedule": "monthly", "bytes": 0, "reset": map[string]any{},
		})
	})
	mux.HandleFunc("/api/upstream", func(w http.ResponseWriter, _ *http.Request) {
		// The full upstream scorecard is not ported yet; report the CLI versions only.
		writeJSON(w, http.StatusOK, map[string]any{"version": update.Latest(), "current": version, "scorecard": false})
	})
	mux.HandleFunc("/api/tokenfold/route", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			var body struct {
				Name string `json:"name"`
				On   bool   `json:"on"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err == nil && body.Name != "" {
				if h, ok := hosts.Find(body.Name); ok {
					tokenfold.Route(h, body.On)
				}
			}
		}
		llSettings := litellm.Settings()
		llStatus := litellm.GatewayStatus()
		policy := config.Load().String("litellmCompression", "", "local")
		if policy != "local" && policy != "gateway" && policy != "off" {
			policy = "local"
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"targets": tokenfold.Targets(), "endpoint": tokenfold.ProxyURL + "/", "port": 8787,
			"litellm": map[string]any{
				"policy":       policy,
				"enabled":      llSettings.Enabled,
				"gatewayUp":    llStatus.GatewayUp,
				"compressorUp": llStatus.CompressorUp,
			},
		})
	})
	mux.HandleFunc("/api/tokenfold/runtime", func(w http.ResponseWriter, _ *http.Request) {
		client := &http.Client{Timeout: 500 * time.Millisecond}
		up := false
		if response, err := client.Get(tokenfold.ProxyURL + "/health"); err == nil {
			response.Body.Close()
			up = response.StatusCode == http.StatusOK
		}
		writeJSON(w, http.StatusOK, map[string]any{"up": up, "endpoint": tokenfold.ProxyURL + "/"})
	})
	mux.HandleFunc("/api/tokenfold/gain", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"tokenfold": map[string]any{"measured": false}})
	})
	mux.HandleFunc("/api/codegraph/status", func(w http.ResponseWriter, _ *http.Request) {
		installed, ver := codegraph.Status()
		writeJSON(w, http.StatusOK, map[string]any{"installed": installed, "version": ver, "sync": config.Load().String("codegraphSync", "", "live")})
	})
	mux.HandleFunc("/api/codegraph/sync", func(w http.ResponseWriter, _ *http.Request) {
		installed, _ := codegraph.Status()
		if !installed {
			writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "codegraph bundle is not installed"})
			return
		}
		root, err := os.Getwd()
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if _, err := codegraph.Sync(root); err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	mux.HandleFunc("/api/pipeline/positions", func(w http.ResponseWriter, r *http.Request) {
		settings := config.Load()
		if r.Method == http.MethodPost {
			var body struct {
				Positions map[string]any `json:"positions"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err == nil && body.Positions != nil {
				settings.Set("pipelinePositions", body.Positions, "")
				_ = settings.Save()
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
			return
		}
		positions, _ := settings.Get("pipelinePositions", "")
		writeJSON(w, http.StatusOK, map[string]any{"positions": positions})
	})
	mux.HandleFunc("/api/trim2", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"measured": false})
	})
	mux.HandleFunc("/api/benchmarks", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"rows": []any{}})
	})
	mux.HandleFunc("/api/sync/run", func(w http.ResponseWriter, _ *http.Request) {
		name, err := backup.Create()
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": name})
	})
	mux.HandleFunc("/api/sync/", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Name string `json:"name"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		ok := false
		switch {
		case strings.HasSuffix(r.URL.Path, "/restore"):
			ok = backup.Restore(body.Name)
		case strings.HasSuffix(r.URL.Path, "/delete"):
			ok = backup.Delete(body.Name)
		default:
			ok = true
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": ok, "backups": backup.List()})
	})
	mux.HandleFunc("/api/update/check", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"latest": update.Latest(), "current": version})
	})
	mux.HandleFunc("/api/update/apply", func(w http.ResponseWriter, _ *http.Request) {
		installed, err := update.Apply()
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "version": installed})
	})
	mux.HandleFunc("/api/hosts/action", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Host   string `json:"host"`
			Action string `json:"action"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Host == "" {
			writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "host and action are required"})
			return
		}
		args := []string{"--host", body.Host}
		code := 0
		if body.Action == "uninstall" || body.Action == "remove" {
			code = install.RunUninstall(args)
		} else {
			code = install.Run(args)
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": code == 0})
	})
	mux.HandleFunc("/api/vendor/update", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Tool string `json:"tool"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Tool == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "tool is required"})
			return
		}
		switch body.Tool {
		case "codegraph":
			installed, err := codegraph.Install()
			if err != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "detail": "CodeGraph " + installed + " installed"})
		case "tokenfold":
			bin, err := exec.LookPath("tokenfold")
			if err != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "tokenfold binary not found on PATH"})
				return
			}
			cmd := exec.Command(bin, "update", "--yes")
			cmd.Stdout = nil
			cmd.Stderr = nil
			if err := cmd.Start(); err != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
				return
			}
			go func() { _ = cmd.Wait() }()
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "detail": "tokenfold updates in the background"})
		case "ponytail":
			writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "ponytail updates are not ported to the Go CLI yet"})
		default:
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "unknown tool"})
		}
	})
	mux.HandleFunc("/api/vendor/uninstall", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Tool string `json:"tool"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Tool == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "tool is required"})
			return
		}
		if body.Tool != "tokenfold" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "only tokenfold uninstall is wired here"})
			return
		}
		if err := os.RemoveAll(filepath.Join(config.Home(), "tokenfold", "bundles")); err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "detail": "Tokenfold bundle removed"})
	})
	// The bundle's own build id: an open tab reloads itself after a rebuild,
	// and `tersio mcp --dashboard` probes this to reuse a live server.
	mux.HandleFunc("/api/build", func(w http.ResponseWriter, _ *http.Request) {
		id := "0"
		if info, err := os.Stat(filepath.Join(dir, "index.html")); err == nil {
			id = fmt.Sprintf("%d-%d", info.ModTime().UnixMilli(), info.Size())
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, map[string]any{"id": id, "service": "tersio-dashboard"})
	})
	// An unknown API route answers JSON, never the HTML bundle, so the page can tell "no route" from "old server".
	mux.HandleFunc("/api/", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown route"})
	})
	mux.HandleFunc("/api/modes", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			var body struct {
				Name  string `json:"name"`
				Value any    `json:"value"`
				Host  string `json:"host"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Name == "" {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "name and value are required"})
				return
			}
			settings := config.Load()
			settings.Set(body.Name, body.Value, body.Host)
			if err := settings.Save(); err != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
				return
			}
		}
		writeJSON(w, http.StatusOK, config.Load())
	})
	if dir != "" {
		if info, err := os.Stat(filepath.Join(dir, "index.html")); err == nil && !info.IsDir() {
			mux.Handle("/", http.FileServer(http.Dir(dir)))
		}
	}
	return mux
}

// NewServer constructs a dashboard server so callers can shut down only the instance they own.
func NewServer(addr, version string) *http.Server {
	handler := Handler(version)
	return &http.Server{Addr: addr, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !RequestAllowed(r) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "forbidden"})
			return
		}
		handler.ServeHTTP(w, r)
	})}
}

// Start binds addr synchronously and serves in the background. The listener is returned
// so callers can inspect the bound address and the server can be closed by its owner.
func Start(addr, version string) (*http.Server, net.Listener, error) {
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, nil, err
	}
	server := NewServer(addr, version)
	go func() { _ = server.Serve(listener) }()
	return server, listener, nil
}

// Serve runs the dashboard on addr until the process ends. It prints nothing.
func Serve(addr, version string) error {
	server := NewServer(addr, version)
	err := server.ListenAndServe()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// DefaultAddr is the address the dashboard listens on.
func DefaultAddr() string { return "127.0.0.1:3456" }

// OpenBrowser opens url in the platform browser, without waiting for it.
func OpenBrowser(url string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("cmd", "/c", "start", "", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
