package codexhook

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Rule bodies live in the source tree, which a standalone binary may not be
// able to see. Search upward from the working directory and from the
// executable for the repo layout; when neither finds the file, the TS
// fallback messages name the repair instead of failing the hook.

// findSourceFile walks up from start looking for rel (a slash-separated
// path under the repo root, e.g. extensions/caveman/rule.md).
func findSourceFile(start, rel string) string {
	if start == "" {
		return ""
	}
	dir, err := filepath.Abs(start)
	if err != nil {
		dir = start
	}
	for {
		candidate := filepath.Join(dir, filepath.FromSlash(rel))
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}

func readSourceFile(rel string) (string, bool) {
	if cwd, err := os.Getwd(); err == nil {
		if path := findSourceFile(cwd, rel); path != "" {
			if body, err := os.ReadFile(path); err == nil {
				return string(body), true
			}
		}
	}
	if exe, err := os.Executable(); err == nil {
		if path := findSourceFile(filepath.Dir(exe), rel); path != "" {
			if body, err := os.ReadFile(path); err == nil {
				return string(body), true
			}
		}
	}
	return "", false
}

var cavemanFiles = map[string]string{
	"lite":           "rule-lite.md",
	"full":           "rule.md",
	"ultra":          "rule-ultra.md",
	"megacave-lite":  "rule-megacave-lite.md",
	"megacave-full":  "rule-megacave.md",
	"megacave-ultra": "rule-megacave-ultra.md",
}

func cavemanInstruction(mode string) string {
	file := cavemanFiles[mode]
	if file == "" {
		file = "rule.md"
	}
	if body, ok := readSourceFile("extensions/caveman/" + file); ok {
		return "Caveman " + mode + " active for this session.\n" + body
	}
	return "Caveman " + mode + " requested, but " + file + " is missing. Run: tersio install --host codex"
}

// ponytailNormalizeRuntime accepts only runtime levels; review is
// session-only and handled by the caller.
func ponytailNormalizeRuntime(mode string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "off", "lite", "full", "ultra":
		return strings.ToLower(strings.TrimSpace(mode)), true
	}
	return "", false
}

func ponytailInstructions(mode string) string {
	// normalizePersistedMode (runtime levels plus review) or the default.
	effective := mode
	if _, ok := ponytailNormalizeRuntime(mode); !ok && strings.ToLower(strings.TrimSpace(mode)) != "review" {
		effective = "full"
	}
	if effective == "review" {
		return "PONYTAIL MODE ACTIVE — level: review. Behavior defined by /ponytail-review skill."
	}
	runtime, ok := ponytailNormalizeRuntime(effective)
	if !ok {
		runtime = "full"
	}
	body, found := readSourceFile("extensions/ponytail/skills/ponytail/SKILL.md")
	if !found {
		return "PONYTAIL MODE ACTIVE — level: " + runtime + "\n\n" +
			"The Ponytail ruleset file is missing from this install, so the full rules could not load. Run `tersio doctor --fix` to restore `skills/ponytail/SKILL.md`.\n"
	}
	return "PONYTAIL MODE ACTIVE — level: " + runtime + "\n\n" + filterSkillBodyForMode(body, runtime)
}

var (
	frontmatterPattern  = regexp.MustCompile(`^---[\s\S]*?---\s*`)
	lineSplitPattern    = regexp.MustCompile(`\r?\n`)
	tableLabelPattern   = regexp.MustCompile(`^\|\s*\*\*(.+?)\*\*\s*\|`)
	exampleLabelPattern = regexp.MustCompile(`^-\s*([^:]+):\s*"`)
)

// filterSkillBodyForMode keeps only the intensity-table rows and worked
// examples keyed by the active mode; everything else passes through.
func filterSkillBodyForMode(body, effectiveMode string) string {
	lines := lineSplitPattern.Split(frontmatterPattern.ReplaceAllString(body, ""), -1)
	kept := lines[:0]
	for _, line := range lines {
		if match := tableLabelPattern.FindStringSubmatch(line); match != nil {
			if labelMode, ok := ponytailNormalizeRuntime(strings.TrimSpace(match[1])); ok {
				if labelMode == effectiveMode {
					kept = append(kept, line)
				}
				continue
			}
		}
		if match := exampleLabelPattern.FindStringSubmatch(line); match != nil {
			if labelMode, ok := ponytailNormalizeRuntime(strings.TrimSpace(match[1])); ok {
				if labelMode == effectiveMode {
					kept = append(kept, line)
				}
				continue
			}
		}
		kept = append(kept, line)
	}
	return strings.Join(kept, "\n")
}
