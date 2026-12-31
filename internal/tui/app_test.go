package tui

import (
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/dashboard"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/install"
	"github.com/KurutoDenzeru/tersio/internal/mcpconfig"
	"github.com/KurutoDenzeru/tersio/internal/tree"
	"github.com/KurutoDenzeru/tersio/internal/update"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/x/ansi"
)

func TestQuitReleasesDashboardPort(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().String()
	server := dashboard.NewServer(addr, "test")
	go func() { _ = server.Serve(listener) }()
	model := newModel("2.25.31")
	model.server = server
	_, cmd := model.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'q'}})
	if cmd == nil {
		t.Fatal("q should quit from home")
	}
	deadline := time.Now().Add(time.Second)
	for {
		conn, err := net.DialTimeout("tcp", addr, 100*time.Millisecond)
		if err != nil {
			return
		}
		conn.Close()
		if time.Now().After(deadline) {
			t.Fatalf("dashboard port %s still open after quit", addr)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestViewRendersMenuPagesWithoutCopyingBuilder(t *testing.T) {
	for _, tt := range []struct{ name, page, want string }{{"home", "home", "Install"}, {"update", "update", "Select binaries"}, {"uninstall", "uninstall", "UNINSTALL"}} {
		t.Run(tt.name, func(t *testing.T) {
			model := newModel("2.25.31")
			model.page = tt.page
			model.statuses = []binaryStatus{{name: "tokenfold", current: "1.0"}}
			if view := model.View(); !strings.Contains(view, tt.want) {
				t.Fatalf("View() missing %q:\n%s", tt.want, view)
			}
		})
	}
}
func TestHostPagesRenderSingleChoiceLists(t *testing.T) {
	bin := t.TempDir()
	for _, name := range []string{"pi", "pi.exe"} {
		if err := os.WriteFile(filepath.Join(bin, name), nil, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	for _, page := range []string{"install", "reinstall", "update-agents", "uninstall-agents"} {
		t.Run(page, func(t *testing.T) {
			model := newModel("2.25.31")
			model.page = page
			view := model.View()
			if strings.Contains(view, "[ ]") || strings.Contains(view, "[x]") || strings.Contains(view, "Space toggle") {
				t.Fatalf("%s page contains multi-select UI:\n%s", page, view)
			}
			if !strings.Contains(view, "Enter") {
				t.Fatalf("%s page missing single-choice Enter action:\n%s", page, view)
			}
		})
	}
}
func TestBinaryChoicesIncludeCurrentAndLatest(t *testing.T) {
	settings := config.Settings{
		"cavemanDefault":   "lite",
		"rtkDefault":       true,
		"tokenfoldDefault": "off",
		"ponytailDefault":  "lite",
		"codegraphDefault": "on",
	}
	choices := binaryChoices([]binaryStatus{{name: "tokenfold", current: "1.0", latest: "2.0"}, {name: "ponytail", current: "1.2", latest: "1.2"}, {name: "caveman", current: "v5.1.0"}}, settings)
	if len(choices) != 6 {
		t.Fatalf("got %d binary choices, want 6", len(choices))
	}
	for i, want := range []string{
		"🪨 caveman:LITE",
		"🗜️ rtk:ON",
		"🍃 tokenfold:OFF",
		"🧠 ponytail:LITE",
		"🕸️ codegraph:ON",
	} {
		if choices[i].label != want {
			t.Errorf("choice %d label = %q, want %q", i, choices[i].label, want)
		}
	}
	if choices[2].hint != "1.0 -> 2.0" {
		t.Errorf("tokenfold stale jump = %q", choices[2].hint)
	}
	if choices[4].hint != "not installed" {
		t.Errorf("missing codegraph hint = %q", choices[4].hint)
	}
	if choices[3].hint != "up to date 1.2" {
		t.Errorf("Ponytail hint = %+v", choices[3])
	}
	if choices[1].hint != "not installed" || choices[0].hint != "latest unknown" {
		t.Errorf("RTK/Caveman hints = %+v %+v", choices[1], choices[0])
	}
	if choices[5].key != "everything" {
		t.Fatalf("Everything update missing: %+v", choices[5])
	}
}
func TestUpdateCheckStateAndTransition(t *testing.T) {
	model := newModel("2.25.31")
	model.page, model.cursor = "home", 2
	updated, cmd := model.enter()
	checking := updated.(Model)
	if checking.page != "update-checking" || !checking.busy || cmd == nil {
		t.Fatalf("enter update = page %q busy %v cmd %v", checking.page, checking.busy, cmd != nil)
	}
	if !strings.Contains(checking.View(), "Checking npm and GitHub for updates") {
		t.Fatalf("checking view lacks progress: %s", checking.View())
	}
	updated, _ = checking.Update(statusMsg{rows: []binaryStatus{{name: "CLI"}}})
	ready := updated.(Model)
	if ready.page != "update" || ready.busy || !strings.Contains(ready.View(), "Select binaries") {
		t.Fatalf("status completion did not show update menu: %s", ready.View())
	}
}
func TestUpdateResultDoesNotReopenPageAfterCancel(t *testing.T) {
	model := newModel("2.25.31")
	model.page = "home"
	updated, _ := model.Update(statusMsg{rows: []binaryStatus{{name: "CLI"}}})
	if got := updated.(Model).page; got != "home" {
		t.Fatalf("stale update result changed page to %q after cancel", got)
	}
}
func TestUpdateBinariesOpensNativeSingleChoicePage(t *testing.T) {
	model := newModel("2.25.31")
	model.page, model.cursor = "update", 2
	model.statuses = []binaryStatus{{name: "tokenfold", current: "1.2.3", latest: "2.0"}}
	updated, cmd := model.Update(tea.KeyMsg{Type: tea.KeyEnter})
	got := updated.(Model)
	if got.page != "update-binaries" || cmd != nil {
		t.Fatal("binary page did not open cleanly")
	}
	for _, name := range []string{"🪨 caveman", "🗜️ rtk", "🍃 tokenfold", "🧠 ponytail", "🕸️ codegraph", "Everything", "1.2.3 -> 2.0"} {
		if !strings.Contains(got.View(), name) {
			t.Errorf("binary page missing %q", name)
		}
	}
	if strings.Contains(got.View(), "[ ]") || strings.Contains(got.View(), "[x]") {
		t.Fatal("binary page contains multi-choice UI")
	}
}
func TestBinaryEnterRunsExactlySelectedAction(t *testing.T) {
	model := newModel("2.25.31")
	model.page, model.cursor = "update-binaries", 3
	updated, cmd := model.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if cmd != nil || updated.(Model).page != "update-binary-confirm" {
		t.Fatal("Enter should open the confirmation dialog")
	}
	m2 := updated.(Model)
	updated, cmd = m2.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if cmd == nil || updated.(Model).page != "result" {
		t.Fatal("confirming should start the Ponytail action")
	}
	m2.page, m2.cursor = "update-binaries", 1
	m2.binaryTarget = ""
	updated, _ = m2.Update(tea.KeyMsg{Type: tea.KeyEnter})
	m2 = updated.(Model)
	updated, cmd = m2.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if cmd == nil || updated.(Model).page != "result" {
		t.Fatal("confirming should start the RTK action")
	}
	if result, ok := cmd().(bodyMsg); !ok || !strings.Contains(result.text, "RTK updates itself") {
		t.Fatalf("selected RTK action result = %#v", result)
	}
}
func TestVersionAwareRows(t *testing.T) {
	list := []hosts.Host{{ID: "claude", Label: "Claude", Bin: "claude"}, {ID: "codex", Label: "Codex", Bin: "codex"}}
	rows := hostVersionRows(list, "2.25.31")
	if rows[0].hint != "installed 2.25.31" || rows[1].hint != "installed 2.25.31" {
		t.Fatalf("both hosts should show Tersio version: %#v", rows)
	}
	rows2 := hostVersionRows(list, "")
	if rows2[0].hint != "version unknown" || rows2[1].hint != "version unknown" {
		t.Fatalf("both hosts should show version unknown: %#v", rows2)
	}
}
func TestTopLevelVersionVisibilityAndUninstallConfirmation(t *testing.T) {
	model := newModel("2.25.30")
	model.statuses = []binaryStatus{{name: "Tersio CLI", current: "2.25.30", latest: "2.25.35"}, {name: "tokenfold", current: "1.2.0", latest: "1.3.0"}}
	model.page = "update"
	for _, version := range []string{"2.25.35", "1.2.0", "1.3.0"} {
		if strings.Contains(model.View(), version) {
			t.Errorf("top-level update exposed %s", version)
		}
	}
	model.page = "uninstall"
	for _, version := range []string{"1.2.0", "1.3.0"} {
		if strings.Contains(model.View(), version) {
			t.Errorf("top-level uninstall exposed %s", version)
		}
	}
	if strings.Contains(model.View(), "Binaries") {
		t.Fatalf("uninstall still offers managed package removal: %s", model.View())
	}
}
func TestOMPPluginDirs(t *testing.T) {
	got := update.OMPPluginDirs("/home/tester", "", "relative-omp", "work")
	want := []string{
		"/home/tester/relative-omp/plugins",
		"/home/tester/relative-omp/profiles/work/plugins",
		"/home/tester/.config/omp/plugins",
		"/home/tester/.config/omp/profiles/work/plugins",
	}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("OMP plugin dirs = %#v, want %#v", got, want)
	}
}

func TestMergePluginSettings(t *testing.T) {
	legacy := config.Settings{"comboDefault": "lite", "rtkDefault": true, "hosts": map[string]any{"claude": map[string]any{"cavemanDefault": "full", "ponytailDefault": "lite"}}}
	current := config.Settings{"rtkDefault": false, "hosts": map[string]any{"claude": map[string]any{"ponytailDefault": "off"}}}
	merged := mergePluginSettings(legacy, current)
	if merged.String("comboDefault", "", "") != "lite" || merged.Bool("rtkDefault", "", true) {
		t.Fatalf("flat merge = %#v", merged)
	}
	section := merged.HostSection("claude")
	if section["cavemanDefault"] != "full" || section["ponytailDefault"] != "off" {
		t.Fatalf("host merge = %#v", section)
	}
}

func TestFormatCliStatus(t *testing.T) {
	if got := formatCliStatus(config.Settings{}); got != "🧩 CUSTOM | 🪨 caveman:OFF | 🗜️ rtk:OFF | 🍃 tokenfold:OFF | 🧠 ponytail:OFF | 🕸️ codegraph:ON" {
		t.Fatalf("default status = %q", got)
	}
	if got := formatCliStatus(config.Settings{"codegraphDefault": "off"}); got != "🧩 OFF" {
		t.Fatalf("all-off status = %q", got)
	}
	combo := config.Settings{"comboDefault": "lite", "cavemanDefault": "lite", "rtkDefault": true, "ponytailDefault": "lite", "tokenfoldDefault": "off", "codegraphDefault": "on", "hosts": map[string]any{"claude": map[string]any{"cavemanDefault": "off"}}}
	if got := formatCliStatus(combo); !strings.HasPrefix(got, "🧩 LITE |") {
		t.Fatalf("combo status = %q", got)
	}
	combo["ponytailDefault"] = "off"
	if got := formatCliStatus(combo); !strings.HasPrefix(got, "🧩 CUSTOM |") {
		t.Fatalf("custom status = %q", got)
	}
}
func TestHomeDisplaysClackStatus(t *testing.T) {
	model := newModel("2.25.31")
	model.page = "home"
	if !strings.Contains(model.View(), "🧩 ") {
		t.Fatalf("home missing mode status: %s", model.View())
	}
}

func TestEveryPageShowsBannerAndStatus(t *testing.T) {
	for _, page := range []string{"home", "update", "uninstall", "doctor"} {
		model := newModel("2.25.31")
		model.page = page
		view := model.View()
		if !strings.Contains(view, "tersio dashboard - usage ledger tracker") || !strings.Contains(view, "🧩 ") {
			t.Fatalf("%s page missing banner or status line:\n%s", page, view)
		}
	}
}

func TestUninstallMenuListsManagedBinaries(t *testing.T) {
	home := t.TempDir()
	t.Setenv("TERSIO_HOME", home)
	t.Setenv("PATH", t.TempDir())
	bundle := filepath.Join(home, "tokenfold", "bundles", runtime.GOOS+"-"+runtime.GOARCH+"-1.0.0")
	if err := os.MkdirAll(bundle, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bundle, "tokenfold"), []byte("#!/bin/sh\necho \"tokenfold 1.0.0\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	pony := filepath.Join(home, "ponytail")
	if err := os.MkdirAll(pony, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pony, "package.json"), []byte(`{"version":"1.2.3"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	model := newModel("2.25.31")
	items := model.uninstallItems()
	if len(items) != 1 || items[0].key != "binaries" || !strings.Contains(items[0].hint, "tokenfold") || !strings.Contains(items[0].hint, "ponytail") {
		t.Fatalf("uninstall items = %#v", items)
	}
	model.page, model.cursor = "uninstall", 0
	press := func(m Model) Model {
		updated, _ := m.Update(tea.KeyMsg{Type: tea.KeyEnter})
		return updated.(Model)
	}
	m := press(model)
	if m.page != "uninstall-binaries" {
		t.Fatalf("page = %q, want uninstall-binaries", m.page)
	}
	m = press(m)
	if m.page != "uninstall-binary-confirm" || m.binaryTarget != "tokenfold" {
		t.Fatalf("confirm page = %q target = %q", m.page, m.binaryTarget)
	}
	updated, cmd := m.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if updated.(Model).page != "result" || cmd == nil {
		t.Fatal("binary uninstall did not start")
	}
	if result, ok := cmd().(bodyMsg); !ok || !strings.Contains(result.text, "tokenfold") {
		t.Fatalf("uninstall result = %#v", result)
	}
	if _, err := os.Stat(filepath.Join(home, "tokenfold")); !os.IsNotExist(err) {
		t.Fatalf("tokenfold bundle directory survived uninstall: %v", err)
	}
}

func TestUninstallMenuListsInstalledAgentsOnly(t *testing.T) {
	home := t.TempDir()
	t.Setenv("TERSIO_HOME", home)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	wd := t.TempDir()
	oldWd, _ := os.Getwd()
	if err := os.Chdir(wd); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(oldWd) })
	t.Setenv("PATH", t.TempDir())
	model := newModel("2.25.31")
	if items := model.uninstallItems(); len(items) != 1 || items[0].key != "back" || items[0].hint != "nothing installed" {
		t.Fatalf("empty PATH uninstall items = %#v", items)
	}
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "pi"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	items := model.uninstallItems()
	if len(items) != 1 || items[0].key != "agents" || !strings.Contains(items[0].hint, "Pi") {
		t.Fatalf("installed host uninstall items = %#v", items)
	}
}

func TestWindowSizeMsgMakesViewFit(t *testing.T) {
	for _, size := range []struct{ width, height int }{{80, 24}, {60, 20}, {40, 12}, {20, 8}, {10, 5}} {
		model := newModel("2.25.31")
		updated, _ := model.Update(tea.WindowSizeMsg{Width: size.width, Height: size.height})
		got := updated.(Model)
		if got.width != size.width || got.height != size.height {
			t.Fatalf("window size = %dx%d, want %dx%d", got.width, got.height, size.width, size.height)
		}
		for _, page := range []string{"home", "update", "uninstall", "install-confirm"} {
			got.page = page
			view := got.View()
			lines := strings.Split(view, "\n")
			if len(lines) > size.height {
				t.Errorf("%s at %dx%d has %d lines, want <= %d:\n%s", page, size.width, size.height, len(lines), size.height, view)
			}
			for i, line := range lines {
				if w := ansi.StringWidth(line); w > size.width {
					t.Errorf("%s at %dx%d line %d width %d > %d: %q", page, size.width, size.height, i, w, size.width, line)
				}
			}
		}
	}
}

func TestDoctorPromptsYesNoWhenIssues(t *testing.T) {
	model := newModel("2.25.31")
	updated, cmd := model.Update(doctorMsg{text: "report", warn: true, prompt: true})
	got := updated.(Model)
	if got.page != "doctor-confirm" || cmd != nil {
		t.Fatalf("doctor issues did not prompt: page %q", got.page)
	}
	view := got.View()
	if !strings.Contains(view, "Doctor found problems — repair them now?") || !strings.Contains(view, "Yes") || !strings.Contains(view, "No") {
		t.Fatalf("doctor confirm view missing prompt: %s", view)
	}
	updated, cmd = got.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if updated.(Model).page != "doctor-run" || cmd == nil {
		t.Fatal("yes did not start doctor repair")
	}
	got.cursor = 1
	updated, cmd = got.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if updated.(Model).page != "doctor" || cmd != nil {
		t.Fatal("no did not return to doctor report")
	}
}

func setupPiTUI(t *testing.T) hosts.Host {
	t.Helper()
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TERSIO_HOME", t.TempDir())
	t.Setenv("TERSIO_SOURCE", root)
	t.Setenv("PI_CODING_AGENT", "true")
	t.Setenv("PI_CODING_AGENT_DIR", t.TempDir())
	h, ok := hosts.Find("pi")
	if !ok {
		t.Fatal("pi host missing")
	}
	return h
}

func TestReinstallSummaryReportsTreeAndMcp(t *testing.T) {
	h := setupPiTUI(t)
	if code := install.Run([]string{"--host", "pi", "--yes"}); code != 0 {
		t.Fatalf("install exit = %d", code)
	}
	summary := reinstallHost(h)
	for _, want := range []string{
		"Reinstalled Pi — ok",
		"Removed:",
		"Installed:",
		"MCP entry: present",
		"Session defaults: saved",
	} {
		if !strings.Contains(summary, want) {
			t.Fatalf("reinstall summary missing %q:\n%s", want, summary)
		}
	}
}

func TestInstallFlowHonorsMcpNo(t *testing.T) {
	h := setupPiTUI(t)
	model := newModel("2.25.31")
	model.page, model.cursor = "install", 1 // hosts.All[1] is pi
	model.combo, model.tokenfold, model.codegraph = "off", "off", "off"
	press := func(m Model) Model {
		updated, _ := m.Update(tea.KeyMsg{Type: tea.KeyEnter})
		return updated.(Model)
	}
	m := press(model)
	if m.page != "install-confirm" {
		t.Fatalf("install confirm page = %q", m.page)
	}
	for _, want := range []string{"install-combo", "install-tokenfold", "install-codegraph", "install-mcp"} {
		m = press(m)
		if m.page != want {
			t.Fatalf("install flow page = %q, want %q", m.page, want)
		}
	}
	m.cursor = 1 // No to MCP
	updated, cmd := m.Update(tea.KeyMsg{Type: tea.KeyEnter})
	m = updated.(Model)
	if m.page != "result" || cmd == nil {
		t.Fatalf("install did not finish: page %q cmd %v", m.page, cmd != nil)
	}
	if _, ok := cmd().(bodyMsg); !ok {
		t.Fatal("install command did not return output")
	}
	if len(tree.Missing(h)) != 0 {
		t.Fatal("install flow did not write the tree")
	}
	if mcpconfig.Present(h) {
		t.Fatal("choosing No to MCP still wrote the entry")
	}
}
func TestStartupShowsUpdateCheckBeforeMenu(t *testing.T) {
	model := newModel("2.25.31")
	view := model.View()
	if !strings.Contains(view, "Checking npm and GitHub for updates") {
		t.Fatalf("startup view missing update check:\n%s", view)
	}
	if strings.Contains(view, "Install plugin") || strings.Contains(view, "what next?") {
		t.Fatalf("startup view showed the full menu before checking:\n%s", view)
	}
	updated, _ := model.Update(startupMsg{latest: ""})
	home := updated.(Model)
	if home.page != "home" || !strings.Contains(home.View(), "Install plugin") {
		t.Fatalf("startup did not land on home: page %q\n%s", home.page, home.View())
	}
	updated, _ = model.Update(startupMsg{latest: "9.9.9"})
	prompt := updated.(Model)
	if prompt.page != "update-prompt" || !strings.Contains(prompt.View(), "9.9.9") {
		t.Fatalf("startup update did not open prompt: page %q\n%s", prompt.page, prompt.View())
	}
}
func TestReinstallPluginManagerHosts(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		id, label, envName string
		mcp                bool
		removeCmd          string
		installCmd         string
	}{
		{"omp", "Oh My Pi", "OMP_AGENT_DIR", true, "plugin uninstall @krtclcdy/tersio", "plugin install @krtclcdy/tersio"},
		{"dsh", "DeepSeek Harness", "DSH_HOME", false, "plugin --profile web remove @krtclcdy/tersio", "plugin --profile web add @krtclcdy/tersio"},
		{"claude", "Claude Code", "CLAUDE_CONFIG_DIR", false, "plugin uninstall tersio@tersio", "plugin install tersio@tersio --scope user"},
	} {
		t.Run(tc.id, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			t.Setenv("TERSIO_HOME", t.TempDir())
			t.Setenv("TERSIO_SOURCE", root)
			t.Setenv(tc.envName, t.TempDir())
			logPath := filepath.Join(t.TempDir(), "calls.log")
			t.Setenv("FAKE_HOST_LOG", logPath)
			binDir := t.TempDir()
			script := "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$FAKE_HOST_LOG\"\n"
			if err := os.WriteFile(filepath.Join(binDir, tc.id), []byte(script), 0o755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", binDir)
			h, ok := hosts.Find(tc.id)
			if !ok {
				t.Fatalf("%s host missing", tc.id)
			}
			summary := reinstallHost(h)
			for _, want := range []string{
				"Reinstalled " + tc.label + " — ok",
				"Reinstalled with the host's plugin manager",
				"Session defaults: saved",
			} {
				if !strings.Contains(summary, want) {
					t.Fatalf("reinstall summary missing %q:\n%s", want, summary)
				}
			}
			if tc.mcp && !strings.Contains(summary, "MCP entry: added") {
				t.Fatalf("reinstall summary missing MCP entry line:\n%s", summary)
			}
			raw, err := os.ReadFile(logPath)
			if err != nil {
				t.Fatal(err)
			}
			lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
			if len(lines) != 2 || lines[0] != tc.removeCmd || lines[1] != tc.installCmd {
				t.Fatalf("reinstall plugin manager calls = %#v", lines)
			}
		})
	}
}

func TestEscDuringBusyClearsBusyAndIgnoresLateResult(t *testing.T) {
	model := newModel("2.25.31")
	model.page = "home"
	updated, _ := model.Update(tea.KeyMsg{Type: tea.KeyDown})
	updated, _ = updated.(Model).Update(tea.KeyMsg{Type: tea.KeyDown})
	updated, _ = updated.(Model).Update(tea.KeyMsg{Type: tea.KeyEnter})
	m := updated.(Model)
	if m.page != "update-checking" || !m.busy {
		t.Fatalf("expected busy update-checking, got page=%s busy=%v", m.page, m.busy)
	}
	updated, _ = m.Update(tea.KeyMsg{Type: tea.KeyEsc})
	m = updated.(Model)
	if m.page != "home" || m.busy {
		t.Fatalf("after Esc page=%s busy=%v", m.page, m.busy)
	}
	updated, _ = m.Update(bodyMsg{text: "late result"})
	m = updated.(Model)
	if m.page != "home" {
		t.Fatalf("late result hijacked page: %s", m.page)
	}
	updated, _ = m.Update(tea.KeyMsg{Type: tea.KeyUp})
	updated, _ = updated.(Model).Update(tea.KeyMsg{Type: tea.KeyUp})
	updated, _ = updated.(Model).Update(tea.KeyMsg{Type: tea.KeyEnter})
	m = updated.(Model)
	if m.page != "install" || strings.Contains(m.View(), "Working…") {
		t.Fatalf("install stuck after Esc: page=%s view=%q", m.page, m.View())
	}
}
