package tui

import (
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/dashboard"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/install"
	"github.com/KurutoDenzeru/tersio/internal/mcpconfig"
	"github.com/KurutoDenzeru/tersio/internal/tree"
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
	choices := binaryChoices([]binaryStatus{{name: "tokenfold", current: "1.0", latest: "2.0"}, {name: "ponytail", current: "1.2"}, {name: "caveman", current: "v5.1.0"}})
	if len(choices) != 6 {
		t.Fatalf("got %d binary choices, want 6", len(choices))
	}
	if choices[0].hint != "1.0 -> 2.0" {
		t.Errorf("tokenfold stale jump = %q", choices[0].hint)
	}
	if choices[1].hint != "not installed" {
		t.Errorf("missing binary hint = %q", choices[1].hint)
	}
	if choices[3].label != "Ponytail" || choices[3].hint != "up to date 1.2" {
		t.Errorf("Ponytail hint = %+v", choices[3])
	}
	if choices[2].hint != "not installed" || choices[4].hint != "up to date 5.1.0" {
		t.Errorf("RTK/Caveman hints = %+v %+v", choices[2], choices[4])
	}
	if choices[5].key != "everything" {
		t.Fatalf("Everything update missing: %+v", choices[5])
	}
}
func TestUpdateCheckStateAndTransition(t *testing.T) {
	model := newModel("2.25.31")
	model.cursor = 2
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
	for _, name := range []string{"tokenfold", "codegraph", "RTK", "Ponytail", "Caveman", "Everything", "1.2.3 -> 2.0"} {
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
	if cmd == nil || updated.(Model).page != "result" {
		t.Fatal("Ponytail should now be selectable and start action")
	}
	model.cursor = 2
	updated, cmd = model.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if cmd == nil || updated.(Model).page != "result" {
		t.Fatal("Enter should start selected RTK action")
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
	got := ompPluginDirs("/home/tester", "", "relative-omp", "work")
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

func TestUninstallMenuDropsManagedPackages(t *testing.T) {
	model := newModel("2.25.31")
	model.page = "uninstall"
	model.statuses = []binaryStatus{{name: "tokenfold", current: "1.0"}}
	view := model.View()
	for _, forbidden := range []string{"Everything", "Binaries", "Remove managed packages"} {
		if strings.Contains(view, forbidden) {
			t.Fatalf("uninstall still offers %q:\n%s", forbidden, view)
		}
	}
}

func TestUninstallMenuListsInstalledAgentsOnly(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	if items := uninstallItems(); len(items) != 1 || items[0].key != "back" || items[0].hint != "nothing installed" {
		t.Fatalf("empty PATH uninstall items = %#v", items)
	}
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "pi"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	items := uninstallItems()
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
	model.combo, model.tokenfold, model.codegraph = "lite", "off", "on"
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
