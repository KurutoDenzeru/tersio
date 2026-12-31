package install

import (
	"testing"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

func TestParseDefaultsFlags(t *testing.T) {
	opts, err := parse([]string{"--combo-default", "balanced", "--rtk-default", "off", "--codegraph-sync", "5m"})
	if err != nil {
		t.Fatal(err)
	}
	if opts.combo != "balanced" || opts.rtk != "off" || opts.codegraphSync != "5m" {
		t.Fatalf("unexpected parse: %+v", opts)
	}
}

func TestParseRejectsBadValues(t *testing.T) {
	for _, args := range [][]string{
		{"--combo-default", "huge"},
		{"--caveman-default", "nope"},
		{"--rtk-default", "maybe"},
		{"--codegraph-sync", "weekly"},
		{"--host", "nope"},
		{"--combo-default"},
	} {
		if _, err := parse(args); err == nil {
			t.Fatalf("parse(%v) should fail", args)
		}
	}
}

func TestWriteDefaultsComboPreset(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	writeDefaults("pi", options{combo: "balanced"})
	settings := config.Load()
	if got := settings.String("comboDefault", "pi", ""); got != "balanced" {
		t.Fatalf("comboDefault = %q, want balanced", got)
	}
	if got := settings.String("cavemanDefault", "pi", ""); got != "full" {
		t.Fatalf("cavemanDefault = %q, want full (balanced preset)", got)
	}
	if got := settings.String("ponytailDefault", "pi", ""); got != "full" {
		t.Fatalf("ponytailDefault = %q, want full (balanced preset)", got)
	}
	if got := settings.Bool("rtkDefault", "pi", false); !got {
		t.Fatal("rtkDefault should be on for the balanced preset")
	}
	if got := settings.String("tokenfoldDefault", "pi", ""); got != "off" {
		t.Fatalf("tokenfoldDefault = %q, want off (opt-in stays off)", got)
	}
}

func TestWriteDefaultsExplicitFlagBeatsPreset(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	writeDefaults("pi", options{combo: "max", caveman: "lite", rtk: "off"})
	settings := config.Load()
	if got := settings.String("cavemanDefault", "pi", ""); got != "lite" {
		t.Fatalf("cavemanDefault = %q, want lite (explicit flag wins)", got)
	}
	if got := settings.Bool("rtkDefault", "pi", true); got {
		t.Fatal("rtkDefault should be off (explicit flag wins over max preset)")
	}
	if got := settings.String("ponytailDefault", "pi", ""); got != "ultra" {
		t.Fatalf("ponytailDefault = %q, want ultra (max preset)", got)
	}
}

func TestWriteDefaultsKeepsExistingValues(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	settings := config.Load()
	settings.Set("cavemanDefault", "ultra", "pi")
	if err := settings.Save(); err != nil {
		t.Fatal(err)
	}
	writeDefaults("pi", options{})
	if got := config.Load().String("cavemanDefault", "pi", ""); got != "ultra" {
		t.Fatalf("cavemanDefault = %q, want existing ultra kept", got)
	}
}
