package ui

import (
	"testing"

	tea "github.com/charmbracelet/bubbletea"
)

func keyDown() tea.KeyMsg       { return tea.KeyMsg{Type: tea.KeyDown} }
func keyUp() tea.KeyMsg         { return tea.KeyMsg{Type: tea.KeyUp} }
func keyEnter() tea.KeyMsg      { return tea.KeyMsg{Type: tea.KeyEnter} }
func keyRune(r rune) tea.KeyMsg { return tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{r}} }

func TestSelectSkipsDisabledOptions(t *testing.T) {
	options := []Choice{{Value: "a", Label: "A"}, {Value: "b", Label: "B", Disabled: true}, {Value: "c", Label: "C"}}
	m := selectModel{message: "pick", options: options, cursor: 0}
	next, _ := m.Update(keyDown())
	m = next.(selectModel)
	if m.cursor != 2 {
		t.Fatalf("cursor = %d, want 2 (disabled option skipped)", m.cursor)
	}
	next, _ = m.Update(keyEnter())
	m = next.(selectModel)
	if !m.done || m.value != "c" {
		t.Fatalf("done=%v value=%q, want done and c", m.done, m.value)
	}
}

func TestSelectAbortsOnCtrlC(t *testing.T) {
	m := selectModel{message: "pick", options: []Choice{{Value: "a", Label: "A"}}}
	next, _ := m.Update(tea.KeyMsg{Type: tea.KeyCtrlC})
	m = next.(selectModel)
	if !m.aborted || m.done {
		t.Fatalf("aborted=%v done=%v, want aborted only", m.aborted, m.done)
	}
}

func TestSelectWrapsAround(t *testing.T) {
	options := []Choice{{Value: "a"}, {Value: "b"}}
	if got := step(options, 0, -1); got != 1 {
		t.Fatalf("up from the first row = %d, want 1", got)
	}
	if got := step(options, 1, 1); got != 0 {
		t.Fatalf("down from the last row = %d, want 0", got)
	}
}

func TestMultiSelectTogglesAndKeepsOrder(t *testing.T) {
	options := []Choice{{Value: "a", Label: "A"}, {Value: "b", Label: "B"}, {Value: "c", Label: "C"}}
	m := multiModel{message: "pick", options: options, picked: map[string]bool{"b": true}}
	next, _ := m.Update(keyRune(' '))
	m = next.(multiModel)
	if !m.picked["a"] {
		t.Fatal("space must toggle the row under the cursor")
	}
	next, _ = m.Update(keyDown())
	m = next.(multiModel)
	next, _ = m.Update(keyRune(' '))
	m = next.(multiModel)
	if m.picked["b"] {
		t.Fatal("space must clear an initial pick")
	}
	next, _ = m.Update(keyEnter())
	m = next.(multiModel)
	if !m.done {
		t.Fatal("enter must confirm")
	}
}

func TestConfirmKeys(t *testing.T) {
	cases := []struct {
		name string
		key  tea.KeyMsg
		want bool
		done bool
	}{
		{"y", keyRune('y'), true, true},
		{"n", keyRune('n'), false, true},
		{"enter keeps initial", keyEnter(), true, true},
		{"tab flips", tea.KeyMsg{Type: tea.KeyTab}, false, false},
	}
	for _, tc := range cases {
		m := confirmModel{message: "sure?", value: true}
		next, _ := m.Update(tc.key)
		m = next.(confirmModel)
		if m.value != tc.want || m.done != tc.done {
			t.Fatalf("%s: value=%v done=%v, want %v %v", tc.name, m.value, m.done, tc.want, tc.done)
		}
	}
}

func TestTaggedLineParsing(t *testing.T) {
	cases := map[string][2]string{
		"[ok] done":        {"ok", "done"},
		"  [warn] careful": {"warn", "careful"},
		"[dry-run] would":  {"dry-run", "would"},
	}
	for line, want := range cases {
		m := taggedLine.FindStringSubmatch(line)
		if m == nil {
			t.Fatalf("%q did not parse", line)
		}
		if m[1] != want[0] || m[2] != want[1] {
			t.Fatalf("%q = %q %q, want %q %q", line, m[1], m[2], want[0], want[1])
		}
	}
	if taggedLine.FindStringSubmatch("plain line") != nil {
		t.Fatal("an untagged line must not parse")
	}
}

func TestTagKindCoversEveryTagTheCLIPrints(t *testing.T) {
	for _, tag := range []string{"fail", "warn", "hint", "ok", "note", "write", "rm", "migrate", "skip", "dry-run"} {
		if _, ok := TagKind[tag]; !ok {
			t.Fatalf("tag %q has no style", tag)
		}
	}
}
