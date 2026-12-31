package ui

import (
	"os"
	"strings"
	"testing"
)

func TestBannerLinesShape(t *testing.T) {
	for _, tier := range []Tier{TierPlain, Tier256, TierTrue} {
		lines := BannerLines(tier)
		if len(lines) != 6 {
			t.Fatalf("%s: got %d rows, want 6", tier, len(lines))
		}
		for i, line := range lines {
			if !strings.ContainsAny(line, "█▀▄ ") {
				t.Fatalf("%s: row %d has no pixels: %q", tier, i, line)
			}
		}
	}
}

func TestBannerTiersPaintDifferently(t *testing.T) {
	plain := strings.Join(BannerLines(TierPlain), "\n")
	if strings.Contains(plain, "\x1b[") {
		t.Fatalf("plain tier must carry no escape codes: %q", plain)
	}
	if !strings.Contains(strings.Join(BannerLines(TierTrue), "\n"), "\x1b[38;2;") {
		t.Fatal("true tier must paint truecolor")
	}
	if !strings.Contains(strings.Join(BannerLines(Tier256), "\n"), "\x1b[38;5;") {
		t.Fatal("256 tier must paint ansi256")
	}
}

func TestBannerTierFromEnv(t *testing.T) {
	t.Setenv("NO_COLOR", "")
	t.Setenv("COLORTERM", "truecolor")
	t.Setenv("TERM", "xterm-256color")
	if got := BannerTier(); got != TierPlain {
		t.Fatalf("NO_COLOR wins: got %q, want plain", got)
	}
}

func TestBannerTierPicksTruecolor(t *testing.T) {
	unsetEnv(t, "NO_COLOR")
	t.Setenv("COLORTERM", "24bit")
	t.Setenv("TERM", "xterm-256color")
	if got := BannerTier(); got != TierTrue {
		t.Fatalf("got %q, want true", got)
	}
	t.Setenv("COLORTERM", "")
	if got := BannerTier(); got != Tier256 {
		t.Fatalf("got %q, want 256", got)
	}
	t.Setenv("TERM", "dumb")
	if got := BannerTier(); got != TierPlain {
		t.Fatalf("got %q, want plain", got)
	}
}

func unsetEnv(t *testing.T, name string) {
	t.Helper()
	previous, had := os.LookupEnv(name)
	if err := os.Unsetenv(name); err != nil {
		t.Fatalf("unset %s: %v", name, err)
	}
	t.Cleanup(func() {
		if had {
			_ = os.Setenv(name, previous)
		}
	})
}
