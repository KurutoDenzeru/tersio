// Package tui is the interactive Tersio app: one Bubble Tea state machine for the
// menu, install/update/uninstall/doctor flows, and the dashboard.
package tui

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/codegraph"
	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/dashboard"
	"github.com/KurutoDenzeru/tersio/internal/doctor"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/install"
	"github.com/KurutoDenzeru/tersio/internal/litellm"
	"github.com/KurutoDenzeru/tersio/internal/mcpconfig"
	"github.com/KurutoDenzeru/tersio/internal/qr"
	"github.com/KurutoDenzeru/tersio/internal/tokenfold"
	"github.com/KurutoDenzeru/tersio/internal/tree"
	"github.com/KurutoDenzeru/tersio/internal/ui"
	"github.com/KurutoDenzeru/tersio/internal/update"
	"github.com/charmbracelet/bubbles/spinner"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/x/ansi"
)

type item struct{ key, label, hint string }
type binaryStatus struct{ name, current, latest string }
type bodyMsg struct{ text string }
type statusMsg struct{ rows []binaryStatus }
type startupMsg struct{ latest string }
type doctorMsg struct {
	text   string
	warn   bool
	prompt bool
}
type startedMsg struct {
	server *http.Server
	text   string
}

type Model struct {
	version, page      string
	cursor, homeCursor int
	width, height      int
	body               string
	busy               bool
	latest             string
	statuses           []binaryStatus
	spinner            spinner.Model
	server             *http.Server
	target             hosts.Host
	targetAll          bool
	binaryTarget       string
	combo, tokenfold   string
	codegraph          string
	mcp                bool
}

func newModel(version string) Model {
	s := spinner.New()
	s.Spinner = spinner.Dot
	settings := readPluginSettings()
	return Model{
		version: version, page: "startup-check", spinner: s,
		combo:     settings.String("comboDefault", "", "lite"),
		tokenfold: settings.String("tokenfoldDefault", "", "off"),
		codegraph: settings.String("codegraphDefault", "", "on"),
		mcp:       true,
	}
}

// startupCheckDelay keeps the update-check screen visible long enough to read
// even when the network answers instantly; a slow probe can extend it to ~5s.
var startupCheckDelay = 3 * time.Second

func (m Model) Init() tea.Cmd {
	return tea.Batch(m.spinner.Tick, func() tea.Msg {
		start := time.Now()
		latest := update.Latest()
		if remaining := startupCheckDelay - time.Since(start); remaining > 0 {
			time.Sleep(remaining)
		}
		return startupMsg{latest: latest}
	})
}

func capture(run func()) string {
	old := os.Stdout
	reader, writer, err := os.Pipe()
	if err != nil {
		run()
		return ""
	}
	os.Stdout = writer
	run()
	_ = writer.Close()
	os.Stdout = old
	out, _ := io.ReadAll(reader)
	_ = reader.Close()
	return ui.FormatOutput(strings.TrimRight(string(out), "\n"))
}

func runCmd(run func()) tea.Cmd {
	return func() tea.Msg { return bodyMsg{text: capture(run)} }
}

func reinstallHost(h hosts.Host) string {
	total := len(tree.FilesFor(h.ID))
	before := 0
	if h.ExtensionsDir() != "" {
		before = total - len(tree.Missing(h))
	}
	mcpFile := mcpconfig.File(h)
	mcpBefore := mcpFile != "" && mcpconfig.Present(h)
	uninstallCode := 0
	removed := capture(func() { uninstallCode = install.RunUninstall([]string{"--host", h.ID, "--yes"}) })
	installCode := 0
	installed := capture(func() { installCode = install.Run([]string{"--host", h.ID, "--yes"}) })
	after := 0
	if h.ExtensionsDir() != "" {
		after = total - len(tree.Missing(h))
	}
	mcpAfter := mcpFile != "" && mcpconfig.Present(h)
	status := "ok"
	if uninstallCode != 0 || installCode != 0 {
		status = "failed"
	}
	summary := []string{fmt.Sprintf("Reinstalled %s — %s", h.Label, status)}
	if h.ExtensionsDir() != "" {
		summary = append(summary, fmt.Sprintf("  Removed: %d files · Installed: %d/%d files", before, after, total))
	} else {
		summary = append(summary, "  Reinstalled with the host's plugin manager")
	}
	if mcpFile != "" {
		state := "missing"
		switch {
		case mcpBefore && mcpAfter:
			state = "present"
		case !mcpBefore && mcpAfter:
			state = "added"
		case mcpBefore && !mcpAfter:
			state = "removed"
		}
		summary = append(summary, "  MCP entry: "+state)
	}
	if installCode == 0 {
		summary = append(summary, "  Session defaults: saved")
	}
	parts := []string{strings.Join(summary, "\n")}
	if removed != "" {
		parts = append(parts, removed)
	}
	if installed != "" {
		parts = append(parts, installed)
	}
	return strings.Join(parts, "\n\n")
}

func uninstallHosts() {
	for _, h := range hosts.InstalledHosts() {
		install.RunUninstall([]string{"--host", h.ID, "--yes"})
	}
}

func updateAgents(ids []string, version string) {
	update.Run([]string{"--apply"}, version)
	for _, id := range ids {
		install.Run([]string{"--host", id, "--yes"})
	}
}

func doctorReport(version string, args []string) tea.Cmd {
	return func() tea.Msg {
		start := time.Now()
		code := 0
		text := capture(func() { code = doctor.Report(args, version, false) })
		if elapsed := time.Since(start); elapsed < 400*time.Millisecond {
			time.Sleep(400*time.Millisecond - elapsed)
		}
		return doctorMsg{text: text, warn: code != 0, prompt: len(args) == 0}
	}
}

func healthy(url string) bool {
	client := &http.Client{Timeout: 300 * time.Millisecond}
	response, err := client.Get(url + "/api/health")
	if err != nil {
		return false
	}
	defer response.Body.Close()
	return response.StatusCode == http.StatusOK
}

func dashboardPort() string {
	if port := strings.TrimSpace(os.Getenv("TERSIO_DASHBOARD_PORT")); port != "" {
		return port
	}
	_, port, err := net.SplitHostPort(dashboard.DefaultAddr())
	if err != nil {
		return "3456"
	}
	return port
}

func startDashboard() (*http.Server, string, int, error) {
	portText := dashboardPort()
	probe := "http://127.0.0.1:" + portText
	if healthy(probe) {
		port, _ := strconv.Atoi(portText)
		return nil, probe, port, nil
	}
	listenAddr := "0.0.0.0:" + portText
	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return nil, "", 0, err
	}
	port := listener.Addr().(*net.TCPAddr).Port
	server := dashboard.NewServer(listenAddr, "tui")
	go func() { _ = server.Serve(listener) }()
	return server, "http://127.0.0.1:" + strconv.Itoa(port), port, nil
}

func dashboardText(url string, port int) string {
	text := "Dashboard running at " + url
	for _, lan := range dashboard.LANURLs(port) {
		if !healthy(strings.TrimSuffix(lan, "/")) {
			continue
		}
		text += "\nOn your network: " + lan
		if os.Getenv("NO_COLOR") == "" {
			if code := qr.Terminal(strings.TrimSuffix(lan, "/")); code != "" {
				text += "\n" + code
			}
		}
	}
	return text
}

func dashboardAction() tea.Msg {
	server, url, port, err := startDashboard()
	if err != nil {
		return bodyMsg{text: err.Error()}
	}
	for i := 0; i < 40 && !healthy(url); i++ {
		time.Sleep(50 * time.Millisecond)
	}
	if !healthy(url) {
		if server != nil {
			_ = server.Close()
		}
		return bodyMsg{text: "Dashboard failed to start"}
	}
	openErr := dashboard.OpenBrowser(url)
	text := dashboardText(url, port)
	if openErr != nil {
		text += "\nCould not open browser: " + openErr.Error()
	} else {
		text += "\nOpened in your browser."
	}
	return startedMsg{server: server, text: text}
}

func commandAtVersion(path string) string {
	if path == "" {
		return ""
	}
	out, err := exec.Command(path, "--version").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(strings.SplitN(strings.TrimSpace(string(out)), "\n", 2)[0])
}

func commandVersion(name string) string {
	path, err := exec.LookPath(name)
	if err != nil {
		return ""
	}
	return commandAtVersion(path)
}

func normalizedVersion(name, value string) string {
	value = strings.TrimSpace(value)
	value = strings.TrimPrefix(value, name+" ")
	value = strings.TrimPrefix(value, "version ")
	return strings.TrimSpace(value)
}

func hostVersionRows(list []hosts.Host, version string) []item {
	hint := "version unknown"
	if version != "" {
		hint = "installed " + version
	}
	rows := make([]item, 0, len(list))
	for _, h := range list {
		rows = append(rows, item{h.ID, h.Label, hint})
	}
	return rows
}

func versionFromPackage(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var body map[string]json.RawMessage
	if json.Unmarshal(data, &body) != nil {
		return ""
	}
	var version string
	if json.Unmarshal(body["version"], &version) != nil {
		return ""
	}
	return strings.TrimPrefix(strings.TrimSpace(version), "v")
}

func ompPluginDirs(home, configHome, piConfigDir, profile string) []string {
	root := piConfigDir
	if root == "" {
		root = ".omp"
	}
	if !filepath.IsAbs(root) {
		root = filepath.Join(home, root)
	}
	if configHome == "" {
		configHome = filepath.Join(home, ".config")
	}
	var out []string
	for _, base := range []string{root, filepath.Join(configHome, "omp")} {
		out = append(out, filepath.Join(base, "plugins"))
		if profile != "" && profile != "default" {
			out = append(out, filepath.Join(base, "profiles", profile, "plugins"))
		}
	}
	return out
}

func activeOMPPluginDirs() []string {
	home, _ := os.UserHomeDir()
	profile := strings.TrimSpace(os.Getenv("OMP_PROFILE"))
	if profile == "" {
		profile = strings.TrimSpace(os.Getenv("PI_PROFILE"))
	}
	return ompPluginDirs(home, os.Getenv("XDG_CONFIG_HOME"), os.Getenv("PI_CONFIG_DIR"), profile)
}

func ponytailCurrent() string {
	paths := []string{
		filepath.Join("extensions", "ponytail", "package.json"),
		filepath.Join(config.Home(), "ponytail", "package.json"),
		filepath.Join(config.Home(), "plugins", "node_modules", "@krtclcdy", "tersio", "extensions", "ponytail", "package.json"),
		filepath.Join(config.Home(), "node_modules", "@krtclcdy", "tersio", "extensions", "ponytail", "package.json"),
	}
	for _, dir := range activeOMPPluginDirs() {
		paths = append(paths, filepath.Join(dir, "node_modules", "@krtclcdy", "tersio", "extensions", "ponytail", "package.json"))
	}
	for _, h := range hosts.All {
		if dir := h.AgentDir(); dir != "" {
			paths = append(paths,
				filepath.Join(dir, "extensions", "ponytail", "package.json"),
				filepath.Join(dir, "node_modules", "@dietrichgebert", "ponytail", "package.json"))
		}
	}
	for _, path := range paths {
		if v := versionFromPackage(path); v != "" {
			return v
		}
	}
	return ""
}

func cavemanCurrent() string {
	readRule := func(path string) bool {
		data, err := os.ReadFile(path)
		return err == nil && len(data) > 0
	}
	installed := readRule(filepath.Join("extensions", "caveman", "rule.md"))
	for _, h := range hosts.All {
		if dir := h.AgentDir(); dir != "" && readRule(filepath.Join(dir, "extensions", "caveman", "rule.md")) {
			installed = true
			break
		}
	}
	if !installed {
		return ""
	}
	current := "v5.1.0"
	if stateData, err := os.ReadFile(filepath.Join(config.Home(), "state.json")); err == nil {
		var state struct {
			CavemanUpstream struct {
				Tag string `json:"tag"`
			} `json:"cavemanUpstream"`
		}
		if json.Unmarshal(stateData, &state) == nil && strings.TrimSpace(state.CavemanUpstream.Tag) != "" {
			current = strings.TrimSpace(state.CavemanUpstream.Tag)
		}
	}
	return current
}

func localBinaryRows() []binaryStatus {
	_, cgVersion := codegraph.Status()
	return []binaryStatus{
		{name: "tokenfold", current: normalizedVersion("tokenfold", commandAtVersion(litellm.ResolveTokenfoldBinary()))},
		{name: "codegraph", current: cgVersion},
		{name: "ponytail", current: ponytailCurrent()},
		{name: "rtk", current: normalizedVersion("rtk", commandVersion("rtk"))},
		{name: "caveman", current: cavemanCurrent()},
	}
}

func binaryRows(version string) []binaryStatus {
	sources := map[string][2]string{
		"Tersio CLI": {"", ""},
		"tokenfold":  {tokenfold.ReleaseAPI(), "tag_name"},
		"codegraph":  {codegraph.Registry() + "/@colbymchenry/codegraph/latest", "version"},
		"ponytail":   {"https://registry.npmjs.org/@dietrichgebert/ponytail/latest", "version"},
		"rtk":        {"https://api.github.com/repos/rtk-ai/rtk/releases/latest", "tag_name"},
		"caveman":    {"https://api.github.com/repos/JuliusBrussee/caveman/releases/latest", "tag_name"},
	}
	latest := make(map[string]string, len(sources))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for name, source := range sources {
		wg.Add(1)
		go func(name, url, field string) {
			defer wg.Done()
			value := ""
			if url == "" {
				value = update.Latest()
			} else {
				value = update.FetchVersion(url, field)
			}
			mu.Lock()
			latest[name] = value
			mu.Unlock()
		}(name, source[0], source[1])
	}
	wg.Wait()
	out := []binaryStatus{{name: "Tersio CLI", current: version, latest: latest["Tersio CLI"]}}
	for _, row := range localBinaryRows() {
		row.latest = latest[row.name]
		out = append(out, row)
	}
	return out
}

func binaryHint(row binaryStatus, ok bool) string {
	if !ok || row.current == "" {
		return "not installed"
	}
	current := strings.TrimPrefix(row.current, "v")
	if row.latest == "" {
		return "latest unknown"
	}
	if update.Newer(row.latest, row.current) {
		return current + " -> " + strings.TrimPrefix(row.latest, "v")
	}
	return "up to date " + current
}

func binaryStates(settings config.Settings) map[string]string {
	rtk := "OFF"
	if settings.Bool("rtkDefault", "", false) {
		rtk = "ON"
	}
	return map[string]string{
		"caveman":   strings.ToUpper(settings.String("cavemanDefault", "", "off")),
		"rtk":       rtk,
		"tokenfold": strings.ToUpper(settings.String("tokenfoldDefault", "", "off")),
		"ponytail":  strings.ToUpper(settings.String("ponytailDefault", "", "off")),
		"codegraph": strings.ToUpper(settings.String("codegraphDefault", "", "on")),
	}
}

func binaryChoices(rows []binaryStatus, settings config.Settings) []item {
	byName := make(map[string]binaryStatus, len(rows))
	for _, row := range rows {
		byName[strings.ToLower(row.name)] = row
	}
	states := binaryStates(settings)
	choice := func(value, emoji string) item {
		row, ok := byName[value]
		label := emoji + " " + value
		if state := states[value]; state != "" {
			label += ":" + state
		}
		return item{value, label, binaryHint(row, ok)}
	}
	return []item{
		choice("caveman", "🪨"),
		choice("rtk", "🗜️"),
		choice("tokenfold", "🍃"),
		choice("ponytail", "🧠"),
		choice("codegraph", "🕸️"),
		{"everything", "Everything", "update all"},
	}
}

var managedBinaries = []struct{ key, label string }{
	{"tokenfold", "🍃 tokenfold"},
	{"codegraph", "🕸️ codegraph"},
	{"ponytail", "🧠 ponytail"},
	{"caveman", "🪨 caveman"},
}

func binaryLabel(key string) string {
	for _, b := range managedBinaries {
		if b.key == key {
			return b.label
		}
	}
	return key
}

func installedManagedBinaries() []item {
	byName := map[string]binaryStatus{}
	for _, row := range localBinaryRows() {
		byName[row.name] = row
	}
	var out []item
	for _, b := range managedBinaries {
		if row, ok := byName[b.key]; ok && row.current != "" {
			out = append(out, item{b.key, b.label, row.current})
		}
	}
	return out
}

func uninstallItems() []item {
	var list []item
	if installed := hosts.InstalledHosts(); len(installed) > 0 {
		labels := make([]string, 0, len(installed))
		for _, h := range installed {
			labels = append(labels, h.Label)
		}
		list = append(list, item{"agents", "AI Agent Harnesses", strings.Join(labels, ", ") + " — pick one next"})
	}
	if binaries := installedManagedBinaries(); len(binaries) > 0 {
		labels := make([]string, 0, len(binaries))
		for _, b := range binaries {
			labels = append(labels, b.label)
		}
		list = append(list, item{"binaries", "Managed binaries", strings.Join(labels, ", ")})
	}
	if len(list) == 0 {
		list = append(list, item{"back", "Back", "nothing installed"})
	}
	return list
}

func runBinaryAction(name string) {
	report := func(label, version string, err error) {
		if err != nil {
			fmt.Printf("[fail] %s: %v\n", label, err)
			return
		}
		fmt.Printf("[ok] %s %s installed\n", label, version)
	}
	run := func(name string) {
		switch name {
		case "tokenfold":
			version, err := tokenfold.InstallBundle()
			report("🍃 tokenfold", version, err)
		case "codegraph":
			version, err := codegraph.Install()
			report("🕸️ codegraph", version, err)
		case "rtk":
			fmt.Println("🗜️ RTK updates itself with its own installer; Tersio only binds it.")
		case "ponytail":
			version, err := update.UpdatePonytail()
			report("🧠 ponytail", version, err)
		case "caveman":
			version, err := update.UpdateCaveman()
			report("🪨 caveman", version, err)
		}
	}
	if name == "everything" {
		for _, n := range []string{"tokenfold", "codegraph", "ponytail", "caveman"} {
			run(n)
		}
		fmt.Println("🗜️ RTK updates itself with its own installer; Tersio only binds it.")
		return
	}
	run(name)
}

func checkUpdates(version string) tea.Cmd {
	return func() tea.Msg { return statusMsg{rows: binaryRows(version)} }
}

func confirmItems() []item { return []item{{"yes", "Yes", ""}, {"no", "No", ""}} }

func yesNoIndex(v bool) int {
	if v {
		return 0
	}
	return 1
}

func comboIndex(v string) int {
	for i, level := range []string{"off", "lite", "balanced", "max"} {
		if level == v {
			return i
		}
	}
	return 1
}

func firstStale(rows []binaryStatus) int {
	for i, row := range rows {
		if row.current != "" && row.latest != "" && update.Newer(row.latest, row.current) {
			return i
		}
	}
	return 0
}

func agentRows(verb, version string) []item {
	installed := hosts.InstalledHosts()
	list := []item{{"all", "All installed agents", fmt.Sprintf("%s every installed agent (%d)", verb, len(installed))}}
	return append(list, hostVersionRows(installed, version)...)
}

func (m Model) items() []item {
	switch m.page {
	case "home":
		label := "Update"
		if m.latest != "" && update.Newer(m.latest, m.version) {
			label = "Update (" + m.latest + " available)"
		}
		return []item{
			{"install", "Install plugin", "choose one agent"},
			{"reinstall", "Reinstall", "rewrite an agent tree"},
			{"update", label, "update CLI, harness, or binaries"},
			{"uninstall", "Uninstall", "remove packages or agent trees"},
			{"doctor", "Doctor", "check hosts, trees, and add-ons"},
			{"dashboard", "Dashboard", "open dashboard and QR"},
			{"quit", "Quit", "exit"},
		}
	case "install", "reinstall":
		list := hosts.All
		if m.page == "reinstall" {
			list = hosts.InstalledHosts()
		}
		return hostVersionRows(list, m.version)
	case "install-confirm", "uninstall-confirm", "uninstall-binary-confirm", "update-binary-confirm", "update-prompt", "doctor-confirm",
		"install-tokenfold", "install-codegraph", "install-mcp":
		return confirmItems()
	case "install-combo":
		return []item{
			{"off", "off", ""},
			{"lite", "lite (recommended)", "🪨 caveman=lite, 🗜️ rtk=on, 🧠 ponytail=lite"},
			{"balanced", "balanced", "🪨 caveman=full, 🗜️ rtk=on, 🧠 ponytail=full"},
			{"max", "max", "🪨 caveman=ultra, 🗜️ rtk=on, 🧠 ponytail=ultra"},
		}
	case "update":
		return []item{
			{"cli", "Tersio CLI", "download and install the latest release"},
			{"agents", "AI Agent Harnesses", "update the CLI and rewrite installed agent trees"},
			{"binaries", "Select binaries", "choose one binary action"},
		}
	case "update-agents":
		return agentRows("update", m.version)
	case "update-binaries":
		return binaryChoices(m.statuses, readPluginSettings())
	case "uninstall":
		return uninstallItems()
	case "uninstall-agents":
		return agentRows("remove", m.version)
	case "uninstall-binaries":
		if binaries := installedManagedBinaries(); len(binaries) > 0 {
			return binaries
		}
		return []item{{"back", "Back", "nothing installed"}}
	case "doctor":
		return []item{{"back", "Back", "return to menu"}}
	}
	return nil
}

var pageTitles = map[string]string{
	"install-confirm":          "INSTALL",
	"install-combo":            "INSTALL",
	"install-tokenfold":        "INSTALL",
	"install-codegraph":        "INSTALL",
	"install-mcp":              "INSTALL",
	"update-prompt":            "UPDATE",
	"update-agents":            "UPDATE AI AGENT HARNESSES",
	"update-binaries":          "SELECT BINARY ACTION",
	"update-binary-confirm":    "UPDATE",
	"uninstall-confirm":        "UNINSTALL",
	"uninstall-agents":         "UNINSTALL AI AGENT HARNESSES",
	"uninstall-binaries":       "UNINSTALL BINARIES",
	"uninstall-binary-confirm": "UNINSTALL",
	"update-checking":          "UPDATE",
	"update":                   "UPDATE",
	"doctor-confirm":           "DOCTOR",
	"doctor-run":               "DOCTOR",
	"doctor":                   "DOCTOR",
	"dashboard":                "DASHBOARD",
	"result":                   "RESULT",
}

func (m Model) pageTitle() string {
	if title, ok := pageTitles[m.page]; ok {
		return title
	}
	return strings.ToUpper(m.page)
}

func (m Model) question() string {
	switch m.page {
	case "install-confirm":
		return "Install Tersio into " + m.target.Label + "?"
	case "install-combo":
		return "Session-start defaults — Combo preset"
	case "install-tokenfold":
		return "🍃 Tokenfold — optional token-saver. Enable it for new sessions?"
	case "install-codegraph":
		return "🕸️ CodeGraph — optional code intelligence. Enable it?"
	case "install-mcp":
		return "Add the Tersio MCP server to " + m.target.Label + "?"
	case "update-prompt":
		return fmt.Sprintf("tersio %s is available (installed %s). Update now?", m.latest, m.version)
	case "uninstall-confirm":
		if m.targetAll {
			return "Remove Tersio from all installed agents?"
		}
		return "Remove Tersio from " + m.target.Label + "?"
	case "uninstall-binary-confirm":
		return "Remove " + binaryLabel(m.binaryTarget) + " from Tersio?"
	case "update-binary-confirm":
		return "Update " + binaryLabel(m.binaryTarget) + "?"
	case "doctor-confirm":
		return "Doctor found problems — repair them now?"
	}
	return ""
}

func (m Model) footer() string {
	switch m.page {
	case "dashboard":
		return "Esc/q stops the dashboard and returns to menu"
	case "result":
		return "Enter/Esc back to menu"
	}
	if len(m.items()) > 0 {
		return "↑/↓ move · Enter select · Esc back"
	}
	return ""
}

func (m Model) busyLabel() string {
	switch m.page {
	case "update-checking":
		return "Checking npm and GitHub for updates…"
	case "doctor-run":
		return "Checking installation…"
	case "dashboard":
		return "Starting the dashboard…"
	}
	return "Working…"
}

func (m Model) stop() Model {
	if m.server != nil {
		_ = m.server.Close()
		m.server = nil
	}
	return m
}

func (m Model) home() Model {
	if m.page == "dashboard" {
		m = m.stop()
	}
	m.page, m.cursor, m.body = "home", m.homeCursor, ""
	return m
}

func (m Model) start(page string, cmd tea.Cmd) (tea.Model, tea.Cmd) {
	m.page, m.busy = page, true
	return m, cmd
}

func (m Model) Update(message tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := message.(type) {
	case tea.WindowSizeMsg:
		m.width, m.height = msg.Width, msg.Height
		return m, nil
	case spinner.TickMsg:
		var cmd tea.Cmd
		m.spinner, cmd = m.spinner.Update(msg)
		return m, cmd
	case startupMsg:
		m.latest = msg.latest
		if msg.latest != "" && update.Newer(msg.latest, m.version) {
			m.homeCursor, m.cursor, m.page = 0, 0, "update-prompt"
		} else {
			m.page, m.cursor = "home", m.homeCursor
		}
	case statusMsg:
		if m.page == "update-checking" {
			m.statuses, m.busy, m.page, m.cursor = msg.rows, false, "update", 0
		}
	case doctorMsg:
		m.body, m.busy, m.cursor = msg.text, false, 0
		if msg.warn && msg.prompt {
			m.page = "doctor-confirm"
		} else {
			m.page = "doctor"
		}
	case bodyMsg:
		m.body, m.busy = msg.text, false
		if m.page != "dashboard" {
			m.page = "result"
		}
	case startedMsg:
		if msg.server != nil {
			m.server = msg.server
		}
		m.body, m.busy, m.page = msg.text, false, "dashboard"
	case tea.KeyMsg:
		key := msg.String()
		if key == "ctrl+c" || (key == "q" && (m.page == "home" || m.page == "startup-check")) {
			return m.stop(), tea.Quit
		}
		if key == "esc" || key == "q" {
			if m.page == "dashboard" {
				m = m.stop()
			}
			m.page, m.cursor, m.body = "home", m.homeCursor, ""
			return m, nil
		}
		switch key {
		case "up", "k":
			if m.cursor > 0 {
				m.cursor--
			}
		case "down", "j":
			if m.cursor+1 < len(m.items()) {
				m.cursor++
			}
		case "enter":
			return m.enter()
		}
	}
	return m, nil
}

func (m Model) enter() (tea.Model, tea.Cmd) {
	items := m.items()
	key := ""
	if m.cursor >= 0 && m.cursor < len(items) {
		key = items[m.cursor].key
	}
	switch m.page {
	case "home":
		m.homeCursor, m.cursor, m.body = m.cursor, 0, ""
		switch key {
		case "quit":
			return m.stop(), tea.Quit
		case "install", "reinstall":
			m.page = key
			return m, nil
		case "update":
			return m.start("update-checking", checkUpdates(m.version))
		case "uninstall":
			m.page, m.statuses = key, localBinaryRows()
			return m, nil
		case "doctor":
			return m.start("doctor-run", doctorReport(m.version, nil))
		case "dashboard":
			return m.start("dashboard", func() tea.Msg { return dashboardAction() })
		}
	case "install", "reinstall":
		list := hosts.All
		if m.page == "reinstall" {
			list = hosts.InstalledHosts()
		}
		if m.cursor >= len(list) {
			return m, nil
		}
		m.target = list[m.cursor]
		if m.page == "reinstall" {
			return m.start("result", runCmd(func() { fmt.Print(reinstallHost(m.target)) }))
		}
		m.page, m.cursor = "install-confirm", 0
	case "install-confirm":
		if key != "yes" {
			return m.home(), nil
		}
		m.page, m.cursor = "install-combo", comboIndex(m.combo)
	case "install-combo":
		m.combo = key
		m.page, m.cursor = "install-tokenfold", yesNoIndex(m.tokenfold == "on")
	case "install-tokenfold":
		m.tokenfold = map[bool]string{true: "on", false: "off"}[key == "yes"]
		m.page, m.cursor = "install-codegraph", yesNoIndex(m.codegraph == "on")
	case "install-codegraph":
		m.codegraph = map[bool]string{true: "on", false: "off"}[key == "yes"]
		m.page, m.cursor = "install-mcp", 0
	case "install-mcp":
		m.mcp = key == "yes"
		args := []string{"--host", m.target.ID, "--yes", "--combo-default", m.combo,
			"--tokenfold-default", m.tokenfold, "--codegraph-default", m.codegraph}
		if !m.mcp {
			args = append(args, "--no-mcp")
		}
		return m.start("result", runCmd(func() { install.Run(args) }))
	case "update-prompt":
		if key != "yes" {
			return m.home(), nil
		}
		return m.start("result", runCmd(func() { update.Run([]string{"--apply"}, m.version) }))
	case "update":
		switch key {
		case "cli":
			return m.start("result", runCmd(func() { update.Run([]string{"--apply"}, m.version) }))
		case "agents":
			m.page, m.cursor = "update-agents", 0
		case "binaries":
			if len(m.statuses) == 0 {
				m.statuses = localBinaryRows()
			}
			m.page, m.cursor = "update-binaries", firstStale(m.statuses)
		}
	case "update-agents":
		var ids []string
		if key == "all" {
			for _, h := range hosts.InstalledHosts() {
				ids = append(ids, h.ID)
			}
		} else if key != "" {
			ids = append(ids, key)
		}
		return m.start("result", runCmd(func() { updateAgents(ids, m.version) }))
	case "update-binaries":
		if key == "back" || key == "" {
			m.page, m.cursor = "update", 0
			return m, nil
		}
		m.binaryTarget = key
		m.page, m.cursor = "update-binary-confirm", 0
	case "update-binary-confirm":
		if key != "yes" {
			m.page, m.cursor = "update-binaries", 0
			return m, nil
		}
		target := m.binaryTarget
		return m.start("result", runCmd(func() { runBinaryAction(target) }))
	case "uninstall":
		switch key {
		case "agents":
			m.page, m.cursor = "uninstall-agents", 0
		case "binaries":
			m.page, m.cursor = "uninstall-binaries", 0
		case "back":
			return m.home(), nil
		}
	case "uninstall-agents":
		m.targetAll = key == "all"
		if !m.targetAll {
			if h, ok := hosts.Find(key); ok {
				m.target = h
			}
		}
		m.page, m.cursor = "uninstall-confirm", 0
	case "uninstall-confirm":
		if key != "yes" {
			m.page, m.cursor = "uninstall", 0
			return m, nil
		}
		return m.start("result", runCmd(func() {
			if m.targetAll {
				uninstallHosts()
				return
			}
			install.RunUninstall([]string{"--host", m.target.ID, "--yes"})
		}))
	case "uninstall-binaries":
		if key == "back" || key == "" {
			m.page, m.cursor = "uninstall", 0
			return m, nil
		}
		m.binaryTarget = key
		m.page, m.cursor = "uninstall-binary-confirm", 0
	case "uninstall-binary-confirm":
		if key != "yes" {
			m.page, m.cursor = "uninstall-binaries", 0
			return m, nil
		}
		target := m.binaryTarget
		return m.start("result", runCmd(func() {
			install.RunUninstall([]string{"--binary", target, "--yes"})
		}))
	case "doctor":
		if key == "back" {
			return m.home(), nil
		}
	case "doctor-confirm":
		if key == "yes" {
			return m.start("doctor-run", doctorReport(m.version, []string{"--fix", "all"}))
		}
		m.page, m.cursor = "doctor", 0
	case "result", "dashboard":
		return m.home(), nil
	}
	return m, nil
}

func (m Model) View() string {
	var b strings.Builder
	b.WriteString(ui.Welcome(m.width, m.height) + "\n")
	if m.page == "startup-check" {
		fmt.Fprintf(&b, "Tersio %s\n", m.version)
		b.WriteString(m.spinner.View() + " Checking npm and GitHub for updates…\n")
		return fitView(b.String(), m.width, m.height)
	}
	status := formatCliStatus(readPluginSettings())
	if m.width > 0 {
		status = wrapPlain(status, m.width)
	}
	if m.page == "home" {
		fmt.Fprintf(&b, "Tersio %s — what next?\n%s\n\n", m.version, status)
		m.renderItems(&b, m.items(), "↑/↓ move · Enter open · q quit")
		return fitView(b.String(), m.width, m.height)
	}
	fmt.Fprintf(&b, "Tersio %s — %s\n%s\n\n", m.version, m.pageTitle(), status)
	question := m.question()
	if question != "" && m.width > 0 {
		question = wrapPlain(question, m.width)
	}
	if m.page == "doctor" || m.page == "doctor-confirm" {
		b.WriteString(m.body + "\n\n")
		if question != "" {
			b.WriteString(question + "\n\n")
		}
		m.renderItems(&b, m.items(), m.footer())
		return fitView(b.String(), m.width, m.height)
	}
	if m.busy {
		b.WriteString(m.spinner.View() + " " + m.busyLabel() + "\n")
	} else if len(m.items()) > 0 {
		if question != "" {
			b.WriteString(question + "\n\n")
		}
		m.renderItems(&b, m.items(), m.footer())
		return fitView(b.String(), m.width, m.height)
	} else {
		b.WriteString(m.body + "\n")
	}
	if footer := m.footer(); footer != "" {
		b.WriteString("\n" + footer)
	}
	return fitView(b.String(), m.width, m.height)
}

func (m Model) renderItems(b *strings.Builder, list []item, footer string) {
	for i, x := range list {
		mark := "○"
		if i == m.cursor {
			mark = "●"
		}
		if x.hint == "" {
			fmt.Fprintf(b, "%s %s\n", mark, x.label)
		} else {
			fmt.Fprintf(b, "%s %s (%s)\n", mark, x.label, x.hint)
		}
	}
	b.WriteString("\n" + footer)
}

// wrapPlain word-wraps plain text to width, leaving ANSI-free lines intact.
func wrapPlain(text string, width int) string {
	if width <= 0 {
		return text
	}
	var out []string
	for _, paragraph := range strings.Split(text, "\n") {
		words := strings.Fields(paragraph)
		if len(words) == 0 {
			out = append(out, "")
			continue
		}
		line := words[0]
		for _, word := range words[1:] {
			if ansi.StringWidth(line)+1+ansi.StringWidth(word) > width {
				out = append(out, line)
				line = word
			} else {
				line += " " + word
			}
		}
		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

// fitView keeps every line within the terminal width and height. On overflow it
// scrolls the list window around the selected row and keeps the footer visible.
func fitView(text string, width, height int) string {
	lines := strings.Split(text, "\n")
	if width > 0 {
		for i, line := range lines {
			if ansi.StringWidth(line) <= width {
				continue
			}
			tail := ""
			if width > 1 {
				tail = "…"
			}
			lines[i] = ansi.Truncate(line, width, tail)
		}
	}
	if height > 0 && len(lines) > height {
		last := lines[len(lines)-1]
		content := lines[:len(lines)-1]
		room := height - 1
		if room < 1 {
			room = 1
		}
		start := 0
		for i, line := range content {
			if strings.Contains(line, "● ") {
				start = i - room/2
				break
			}
		}
		if start < 0 {
			start = 0
		}
		if start+room > len(content) {
			start = len(content) - room
		}
		if start < 0 {
			start = 0
		}
		end := start + room
		if end > len(content) {
			end = len(content)
		}
		lines = append(append([]string{}, content[start:end]...), last)
	}
	return strings.Join(lines, "\n")
}

func comboPreset(level string) (string, bool, string) {
	switch level {
	case "off":
		return "off", false, "off"
	case "lite":
		return "lite", true, "lite"
	case "balanced":
		return "full", true, "full"
	case "max":
		return "ultra", true, "ultra"
	default:
		return "", false, ""
	}
}

func mergePluginSettings(legacy, current config.Settings) config.Settings {
	merged := make(config.Settings, len(legacy)+len(current))
	for key, value := range legacy {
		merged[key] = value
	}
	for key, value := range current {
		if key != "hosts" {
			merged[key] = value
		}
	}
	legacyHosts, _ := legacy["hosts"].(map[string]any)
	currentHosts, _ := current["hosts"].(map[string]any)
	if len(legacyHosts) == 0 && len(currentHosts) == 0 {
		if value, ok := current["hosts"]; ok {
			merged["hosts"] = value
		}
		return merged
	}
	mergedHosts := make(map[string]any, len(legacyHosts)+len(currentHosts))
	for name, section := range legacyHosts {
		mergedHosts[name] = section
	}
	for name, raw := range currentHosts {
		section, ok := raw.(map[string]any)
		if !ok {
			mergedHosts[name] = raw
			continue
		}
		combined := make(map[string]any)
		if base, ok := mergedHosts[name].(map[string]any); ok {
			for key, value := range base {
				combined[key] = value
			}
		}
		for key, value := range section {
			combined[key] = value
		}
		mergedHosts[name] = combined
	}
	merged["hosts"] = mergedHosts
	return merged
}

func readPluginSettings() config.Settings {
	home, _ := os.UserHomeDir()
	configHome := os.Getenv("XDG_CONFIG_HOME")
	if configHome == "" {
		configHome = filepath.Join(home, ".config")
	} else if !filepath.IsAbs(configHome) {
		configHome = filepath.Join(home, configHome)
	}
	legacy := config.Settings{}
	for _, path := range []string{
		filepath.Join(home, ".omp", "plugins", "omp-plugins.lock.json"),
		filepath.Join(configHome, "omp", "plugins", "omp-plugins.lock.json"),
	} {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var lock struct {
			Settings map[string]config.Settings `json:"settings"`
		}
		if json.Unmarshal(data, &lock) == nil {
			if values := lock.Settings["@krtclcdy/tersio"]; values != nil {
				legacy = values
				break
			}
		}
	}
	return mergePluginSettings(legacy, config.Load())
}

func formatCliStatus(settings config.Settings) string {
	combo := settings.String("comboDefault", "", "off")
	caveman := settings.String("cavemanDefault", "", "off")
	rtk := settings.Bool("rtkDefault", "", false)
	ponytail := settings.String("ponytailDefault", "", "off")
	tokenfoldMode := settings.String("tokenfoldDefault", "", "off")
	codegraphMode := settings.String("codegraphDefault", "", "on")
	presetCaveman, presetRTK, presetPonytail := comboPreset(combo)
	label := strings.ToUpper(combo)
	if !presetRTK && combo != "off" || presetCaveman != caveman || presetRTK != rtk || presetPonytail != ponytail {
		label = "CUSTOM"
	}
	if label == "OFF" && caveman == "off" && !rtk && ponytail == "off" && tokenfoldMode == "off" && codegraphMode == "off" {
		return "🧩 OFF"
	}
	if label == "OFF" {
		label = "CUSTOM"
	}
	states := binaryStates(settings)
	return fmt.Sprintf("🧩 %s | 🪨 caveman:%s | 🗜️ rtk:%s | 🍃 tokenfold:%s | 🧠 ponytail:%s | 🕸️ codegraph:%s",
		label, states["caveman"], states["rtk"], states["tokenfold"], states["ponytail"], states["codegraph"])
}

func Run(version string) int {
	program := tea.NewProgram(newModel(version), tea.WithAltScreen())
	final, err := program.Run()
	if err != nil {
		fmt.Println("[fail] " + err.Error())
		return 1
	}
	if model, ok := final.(Model); ok && model.server != nil {
		_ = model.server.Close()
	}
	return 0
}
