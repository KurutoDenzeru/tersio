// Package ui is the terminal layer of the Go CLI: the welcome banner, the note box,
// and the Bubble Tea prompts that replace the Node prompts. Piped output stays plain.
package ui

import (
	"fmt"
	"os"
	"strings"
	"unicode/utf8"

	"github.com/charmbracelet/x/term"
)

// Pixel classes: B/b blades, P pivot, L/R handle rings, l shafts.
var grid = []string{
	"..BB........bb..",
	"..BBB......bbb..",
	"....BB....bb....",
	".....BBBbbb.....",
	"......BPPb......",
	"....L.lPPl..R...",
	"..LLLLLl.lRRRRR.",
	"..LL.LL...RR.RR.",
	".LL...LL.RR...RR",
	"..LL.LL...RR.RR.",
	"..LLLLL...RRRRR.",
	"....L.......R...",
}

// [truecolor rgb, ansi256] per class. Left ring red, right ring yellow.
var palette = map[byte][2]string{
	'B': {"190;200;210", "252"},
	'b': {"190;200;210", "252"},
	'P': {"212;175;55", "172"},
	'L': {"239;68;68", "196"},
	'R': {"250;204;21", "220"},
	'l': {"190;200;210", "252"},
}

// Tier is the colour depth the banner paints with.
type Tier string

const (
	TierTrue  Tier = "true"
	Tier256   Tier = "256"
	TierPlain Tier = "plain"
)

// BannerTier picks the colour tier from the environment: NO_COLOR wins, then truecolor, then 256.
func BannerTier() Tier {
	if _, ok := os.LookupEnv("NO_COLOR"); ok {
		return TierPlain
	}
	if strings.Contains(strings.ToLower(os.Getenv("COLORTERM")), "truecolor") ||
		strings.Contains(strings.ToLower(os.Getenv("COLORTERM")), "24bit") {
		return TierTrue
	}
	if strings.Contains(os.Getenv("TERM"), "256color") {
		return Tier256
	}
	return TierPlain
}

func paint(ka, kb byte, tier Tier) string {
	if ka == 0 && kb == 0 {
		return " "
	}
	if tier == TierPlain {
		if ka != 0 && kb != 0 {
			return "█"
		}
		if ka != 0 {
			return "▀"
		}
		return "▄"
	}
	fg := func(k byte) string {
		if tier == TierTrue {
			return "[38;2;" + palette[k][0] + "m"
		}
		return "[38;5;" + palette[k][1] + "m"
	}
	bg := func(k byte) string {
		if tier == TierTrue {
			return "[48;2;" + palette[k][0] + "m"
		}
		return "[48;5;" + palette[k][1] + "m"
	}
	switch {
	case ka != 0 && kb != 0 && ka == kb:
		return fg(ka) + "█[0m"
	case ka != 0 && kb != 0:
		return fg(ka) + bg(kb) + "▀[0m"
	case ka != 0:
		return fg(ka) + "▀[0m"
	default:
		return fg(kb) + "▄[0m"
	}
}

// BannerLines renders the 16-wide scissor art in six rows for one colour tier.
func BannerLines(tier Tier) []string {
	out := make([]string, 0, len(grid)/2)
	for r := 0; r < len(grid); r += 2 {
		var line strings.Builder
		for x := 0; x < len(grid[r]); x++ {
			var ka, kb byte
			if grid[r][x] != '.' {
				ka = grid[r][x]
			}
			if grid[r+1][x] != '.' {
				kb = grid[r+1][x]
			}
			line.WriteString(paint(ka, kb, tier))
		}
		out = append(out, line.String())
	}
	return out
}

// ansi wraps text in one SGR code, unless NO_COLOR is set.
func ansi(code, text string) string {
	if os.Getenv("NO_COLOR") != "" {
		return text
	}
	return "\x1b[" + code + "m" + text + "\x1b[0m"
}

// visibleLen counts columns, ignoring SGR escape codes.
func visibleLen(text string) int {
	out := 0
	for i := 0; i < len(text); {
		if text[i] == 0x1b && i+1 < len(text) && text[i+1] == '[' {
			for i < len(text) && text[i] != 'm' {
				i++
			}
			i++
			continue
		}
		_, size := utf8.DecodeRuneInString(text[i:])
		i += size
		out++
	}
	return out
}

// Note draws a rounded box around body.
func Note(body string) string {
	lines := strings.Split(body, "\n")
	width := 0
	for _, line := range lines {
		if n := visibleLen(line); n > width {
			width = n
		}
	}
	bar := strings.Repeat("─", width+2)
	out := []string{"╭" + bar + "╮"}
	for _, line := range lines {
		out = append(out, "│ "+line+strings.Repeat(" ", width-visibleLen(line))+" │")
	}
	out = append(out, "╰"+bar+"╯")
	return strings.Join(out, "\n")
}

// Intro is the opening line the welcome draws.
func Intro(text string) string {
	return ansi("94", "┌") + "  " + text
}

// welcomeBlurbs are the three feature rows and three command tips beside the art.
var welcomeBlurbs = []string{
	"tersio - AI agent toolkit",
	"tersio dashboard - usage ledger tracker",
	"tersio install - set up add-ons",
	"tersio update - update the CLI",
	"tersio doctor - verify the install",
}

// WelcomeBox draws the scissor art inside a note box with the feature rows beside it.
func WelcomeBox() string {
	rows := BannerLines(BannerTier())
	for i := range rows {
		if i < len(welcomeBlurbs) {
			rows[i] += "  " + welcomeBlurbs[i]
		}
	}
	return Note(strings.Join(rows, "\n"))
}

// Welcome picks the header that fits the terminal: the boxed art when there is
// room, a compact note on small widths or heights.
func Welcome(width, height int) string {
	if (width > 0 && width < 62) || (height > 0 && height < 16) {
		if width > 0 && width < 33 {
			return "✂ tersio"
		}
		return Note("✂ tersio - AI agent toolkit")
	}
	return WelcomeBox()
}

// PrintWelcome prints the scissor banner and the three tips, on a terminal only.
// It is a no-op when dryRun is set or stdout is not a terminal, so piped output stays byte-identical.
func PrintWelcome(version string, dryRun bool) {
	if dryRun || !TTY() {
		return
	}
	fmt.Println(Intro("✂ tersio v" + version))
	tips := []string{
		"tersio install   set up add-ons",
		"tersio update    update the CLI",
		"tersio doctor    verify the install",
	}
	// Below 26 rows the tips scroll off the top and slice the art, so they take one line there.
	if height, _, err := term.GetSize(os.Stdout.Fd()); err == nil && height < 26 {
		fmt.Println(Note("  " + strings.Join(tips, " · ")))
		return
	}
	fmt.Println(WelcomeBox())
}
