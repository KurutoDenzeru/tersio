package tui

import (
	"net"
	"strings"
	"testing"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/dashboard"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	tea "github.com/charmbracelet/bubbletea"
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
	for _, tt := range []struct{ name, page, want string }{{"home", "home", "Install"}, {"update", "update", "Select binaries"}, {"uninstall", "uninstall", "Binaries"}} {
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
	uninstall := uninstallBinaryRows([]binaryStatus{{name: "tokenfold", current: "1.2.3"}, {name: "codegraph", current: "4.5"}, {name: "rtk"}})
	if len(uninstall) != 2 || uninstall[0].key != "tokenfold" || uninstall[0].hint != "current 1.2.3" || uninstall[1].key != "codegraph" {
		t.Fatalf("uninstall review should show managed Tokenfold and CodeGraph: %#v", uninstall)
	}
	if strings.Contains(strings.Join([]string{uninstall[0].label, uninstall[1].label}, " "), "RTK") {
		t.Fatal("uninstall review claims RTK is removed")
	}
	if got := uninstallBinaryRows(nil); len(got) != 1 || got[0].hint != "not installed" {
		t.Fatalf("missing Tokenfold status = %#v", got)
	}
	if strings.Contains(uninstallItemsFor([]binaryStatus{{name: "tokenfold", current: "1.2.3"}})[0].hint, "1.2.3") {
		t.Fatal("top-level uninstall leaked binary version")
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
	var updated tea.Model
	var cmd tea.Cmd
	model.statuses = []binaryStatus{{name: "tokenfold", current: "1.2.0", latest: "1.3.0"}}
	model.cursor = 0
	for _, version := range []string{"1.2.0", "1.3.0"} {
		if strings.Contains(model.View(), version) {
			t.Errorf("top-level uninstall exposed %s", version)
		}
	}
	localRows := uninstallBinaryRows(localBinaryRows())
	updated, cmd = model.Update(tea.KeyMsg{Type: tea.KeyEnter})
	got := updated.(Model)
	if got.page != "uninstall-binaries-confirm" || cmd != nil {
		t.Fatal("binaries did not open review")
	}
	if !strings.Contains(got.View(), localRows[0].label) || !strings.Contains(got.View(), localRows[0].hint) {
		t.Fatalf("review missing local package %+v: %s", localRows[0], got.View())
	}
	updated, cmd = got.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if cmd != nil || updated.(Model).page != "uninstall-binaries-confirm" {
		t.Fatal("package row should only select")
	}
	got = updated.(Model)
	got.cursor = len(uninstallBinaryRows(got.statuses))
	updated, cmd = got.Update(tea.KeyMsg{Type: tea.KeyEnter})
	if cmd == nil || updated.(Model).page != "result" {
		t.Fatal("explicit confirmation did not start removal")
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

func TestUninstallMenuIsDynamicAndDropsEverything(t *testing.T) {
	model := newModel("2.25.31")
	model.page = "uninstall"
	model.statuses = []binaryStatus{{name: "tokenfold", current: "1.0"}}
	view := model.View()
	if strings.Contains(view, "Everything") {
		t.Fatalf("uninstall still offers Everything:\n%s", view)
	}
	if !strings.Contains(view, "Binaries") {
		t.Fatalf("uninstall missing installed binaries:\n%s", view)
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
