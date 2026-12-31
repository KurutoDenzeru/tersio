package ui

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"

	"github.com/charmbracelet/bubbles/spinner"
	tea "github.com/charmbracelet/bubbletea"
)

// TTY reports whether both stdin and stdout are terminals. Pipes and CI stay plain.
func TTY() bool {
	return isTerminal(os.Stdin) && isTerminal(os.Stdout)
}

func isTerminal(f *os.File) bool {
	info, err := f.Stat()
	if err != nil {
		return false
	}
	return info.Mode()&os.ModeCharDevice != 0
}

// Choice is one option of a select or a multi-select.
type Choice struct {
	Value    string
	Label    string
	Hint     string
	Disabled bool
}

// ChoiceResult is a picked value, or why none came back.
type ChoiceResult struct {
	Status string // selected | cancelled | unavailable
	Value  string
}

// MultiResult is the picked values, or why none came back.
type MultiResult struct {
	Status string // selected | cancelled | unavailable
	Values []string
}

// ConfirmResult is a yes or no, or why no answer came back.
type ConfirmResult struct {
	Status string // confirmed | cancelled | unavailable
	Value  bool
}

func initialCursor(options []Choice, initial string) int {
	for i, o := range options {
		if o.Value == initial && !o.Disabled {
			return i
		}
	}
	for i, o := range options {
		if !o.Disabled {
			return i
		}
	}
	return 0
}

// Select asks one option out of many. It returns unavailable when there is no terminal.
func Select(message string, options []Choice, initial string) ChoiceResult {
	if !TTY() {
		return ChoiceResult{Status: "unavailable"}
	}
	m := selectModel{message: message, options: options, cursor: initialCursor(options, initial)}
	final, err := run(m)
	if err != nil {
		return ChoiceResult{Status: "cancelled"}
	}
	s := final.(selectModel)
	if s.aborted || !s.done {
		cancel()
		return ChoiceResult{Status: "cancelled"}
	}
	return ChoiceResult{Status: "selected", Value: s.value}
}

type selectModel struct {
	message string
	options []Choice
	cursor  int
	value   string
	done    bool
	aborted bool
}

func (m selectModel) Init() tea.Cmd { return nil }

func (m selectModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	key, ok := msg.(tea.KeyMsg)
	if !ok {
		return m, nil
	}
	switch key.String() {
	case "ctrl+c", "esc":
		m.aborted = true
		return m, tea.Quit
	case "up", "k":
		m.cursor = step(m.options, m.cursor, -1)
	case "down", "j":
		m.cursor = step(m.options, m.cursor, 1)
	case "enter":
		if len(m.options) == 0 || m.options[m.cursor].Disabled {
			return m, nil
		}
		m.value = m.options[m.cursor].Value
		m.done = true
		return m, tea.Quit
	}
	return m, nil
}

func (m selectModel) View() string {
	var b strings.Builder
	b.WriteString(m.message + "\n")
	for i, o := range m.options {
		mark := "○"
		if i == m.cursor {
			mark = "●"
		}
		if o.Disabled {
			mark = "−"
		}
		line := fmt.Sprintf("%s %s", mark, o.Label)
		if o.Hint != "" {
			line += " (" + o.Hint + ")"
		}
		b.WriteString(styleLine(i == m.cursor, o.Disabled, line) + "\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

func step(options []Choice, cursor, delta int) int {
	if len(options) == 0 {
		return 0
	}
	for i := 1; i <= len(options); i++ {
		next := ((cursor+delta*i)%len(options) + len(options)) % len(options)
		if !options[next].Disabled {
			return next
		}
	}
	return cursor
}

// MultiSelect asks any number of options. Space toggles, Enter confirms.
func MultiSelect(message string, options []Choice, initial []string) MultiResult {
	if !TTY() {
		return MultiResult{Status: "unavailable"}
	}
	picked := map[string]bool{}
	for _, v := range initial {
		picked[v] = true
	}
	m := multiModel{message: message, options: options, picked: picked}
	final, err := run(m)
	if err != nil {
		return MultiResult{Status: "cancelled"}
	}
	s := final.(multiModel)
	if s.aborted || !s.done {
		cancel()
		return MultiResult{Status: "cancelled"}
	}
	out := make([]string, 0, len(s.options))
	for _, o := range s.options {
		if s.picked[o.Value] {
			out = append(out, o.Value)
		}
	}
	return MultiResult{Status: "selected", Values: out}
}

type multiModel struct {
	message string
	options []Choice
	cursor  int
	picked  map[string]bool
	done    bool
	aborted bool
}

func (m multiModel) Init() tea.Cmd { return nil }

func (m multiModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	key, ok := msg.(tea.KeyMsg)
	if !ok {
		return m, nil
	}
	switch key.String() {
	case "ctrl+c", "esc":
		m.aborted = true
		return m, tea.Quit
	case "up", "k":
		m.cursor = step(m.options, m.cursor, -1)
	case "down", "j":
		m.cursor = step(m.options, m.cursor, 1)
	case " ":
		if len(m.options) > 0 && !m.options[m.cursor].Disabled {
			v := m.options[m.cursor].Value
			m.picked[v] = !m.picked[v]
		}
	case "enter":
		m.done = true
		return m, tea.Quit
	}
	return m, nil
}

func (m multiModel) View() string {
	var b strings.Builder
	b.WriteString(m.message + "\n")
	for i, o := range m.options {
		box := "[ ]"
		if m.picked[o.Value] {
			box = "[x]"
		}
		pointer := " "
		if i == m.cursor {
			pointer = ">"
		}
		line := fmt.Sprintf("%s %s %s", pointer, box, o.Label)
		if o.Hint != "" {
			line += " (" + o.Hint + ")"
		}
		b.WriteString(styleLine(i == m.cursor, o.Disabled, line) + "\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

// Confirm asks a yes or no, with an initial answer on Enter.
func Confirm(message string, initial bool) ConfirmResult {
	if !TTY() {
		return ConfirmResult{Status: "unavailable"}
	}
	m := confirmModel{message: message, value: initial}
	final, err := run(m)
	if err != nil {
		return ConfirmResult{Status: "cancelled"}
	}
	c := final.(confirmModel)
	if c.aborted || !c.done {
		cancel()
		return ConfirmResult{Status: "cancelled"}
	}
	return ConfirmResult{Status: "confirmed", Value: c.value}
}

type confirmModel struct {
	message string
	value   bool
	done    bool
	aborted bool
}

func (m confirmModel) Init() tea.Cmd { return nil }

func (m confirmModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	key, ok := msg.(tea.KeyMsg)
	if !ok {
		return m, nil
	}
	switch key.String() {
	case "ctrl+c", "esc":
		m.aborted = true
		return m, tea.Quit
	case "y", "Y":
		m.value = true
		m.done = true
		return m, tea.Quit
	case "n", "N":
		m.value = false
		m.done = true
		return m, tea.Quit
	case "enter":
		m.done = true
		return m, tea.Quit
	case "left", "h", "right", "l", "tab":
		m.value = !m.value
	}
	return m, nil
}

func (m confirmModel) View() string {
	yes, no := "○ Yes", "○ No"
	if m.value {
		yes = "● Yes"
	} else {
		no = "● No"
	}
	return fmt.Sprintf("%s  %s  %s", m.message, yes, no)
}

// ConfirmDestructive asks before a run that removes files. At a terminal it draws the confirm
// prompt; in a pipe it reads a line, and anything but y is a no.
func ConfirmDestructive(message string) bool {
	if TTY() {
		res := Confirm(message, false)
		if res.Status != "confirmed" || !res.Value {
			fmt.Println("Aborted.")
			return false
		}
		return true
	}
	typed := Ask("\nProceed? [y/N]: ")
	if !strings.HasPrefix(strings.ToLower(typed), "y") {
		fmt.Println("Aborted.")
		return false
	}
	return true
}

// Ask reads one line from stdin for the pipe-only prompts.
func Ask(question string) string {
	fmt.Print(question)
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	if err != nil && line == "" {
		return ""
	}
	return strings.TrimRight(line, "\r\n")
}

// run owns the alternate screen, so a prompt leaves no trail in the scrollback.
func run(m tea.Model) (tea.Model, error) {
	program := tea.NewProgram(m, tea.WithOutput(os.Stdout), tea.WithAltScreen())
	final, err := program.Run()
	if err != nil && !errors.Is(err, tea.ErrProgramKilled) {
		return nil, err
	}
	return final, err
}

func cancel() {
	fmt.Println("Aborted.")
}

// Spin runs work under a live spinner on a terminal. A pipe or CI runs the work plainly.
func Spin[T any](title string, work func(update func(string)) T) T {
	if !TTY() || os.Getenv("CI") == "true" {
		return work(func(string) {})
	}
	updates := make(chan string, 8)
	results := make(chan T, 1)
	go func() {
		results <- work(func(next string) {
			select {
			case updates <- next:
			default:
			}
		})
	}()
	m := newSpinModel(title, updates, results)
	program := tea.NewProgram(m, tea.WithOutput(os.Stdout))
	final, err := program.Run()
	if err != nil {
		// The work still owns the result, so a render failure never loses it.
		return <-results
	}
	return final.(spinModel[T]).result
}

type spinDone[T any] struct{}

type spinModel[T any] struct {
	sp      spinner.Model
	title   string
	updates <-chan string
	results <-chan T
	result  T
}

func newSpinModel[T any](title string, updates <-chan string, results <-chan T) spinModel[T] {
	sp := spinner.New(spinner.WithSpinner(spinner.MiniDot))
	return spinModel[T]{sp: sp, title: title, updates: updates, results: results}
}

func (m spinModel[T]) Init() tea.Cmd {
	return tea.Batch(m.sp.Tick, waitResult(m.results), waitUpdate(m.updates))
}

func waitResult[T any](results <-chan T) tea.Cmd {
	return func() tea.Msg {
		<-results
		return spinDone[T]{}
	}
}

func waitUpdate(updates <-chan string) tea.Cmd {
	return func() tea.Msg {
		msg, ok := <-updates
		if !ok {
			return nil
		}
		return updateMsg(msg)
	}
}

type updateMsg string

func (m spinModel[T]) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch value := msg.(type) {
	case updateMsg:
		m.title = string(value)
		return m, waitUpdate(m.updates)
	case spinDone[T]:
		return m, tea.Quit
	default:
		var cmd tea.Cmd
		m.sp, cmd = m.sp.Update(msg)
		return m, cmd
	}
}

func (m spinModel[T]) View() string {
	return m.sp.View() + " " + m.title
}

// SayKind is the log line style a tagged line maps to.
type SayKind string

const (
	SayInfo    SayKind = "info"
	SaySuccess SayKind = "success"
	SayWarn    SayKind = "warn"
	SayError   SayKind = "error"
	SayStep    SayKind = "step"
	SayMessage SayKind = "message"
)

// TagKind maps the bracketed tag of a CLI line to its log style.
var TagKind = map[string]SayKind{
	"fail":    SayError,
	"warn":    SayWarn,
	"hint":    SayInfo,
	"ok":      SaySuccess,
	"note":    SayMessage,
	"write":   SayStep,
	"rm":      SayStep,
	"migrate": SayStep,
	"skip":    SayInfo,
	"dry-run": SayInfo,
}

var taggedLine = regexp.MustCompile("^\\s*\\[([\\w-]+)\\]\\s?([\\s\\S]*)$")

var tagSymbol = map[SayKind]string{
	SayInfo:    "◇",
	SaySuccess: "◆",
	SayWarn:    "▲",
	SayError:   "■",
	SayStep:    "●",
	SayMessage: "│",
}

// FormatOutput renders tagged CLI output the way the clack log prompts showed it.
func FormatOutput(text string) string {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		m := taggedLine.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		kind, ok := TagKind[m[1]]
		if !ok {
			kind = SayInfo
		}
		lines[i] = kindColor(kind, tagSymbol[kind]) + " " + m[2]
	}
	return strings.Join(lines, "\n")
}

// SayTagged logs a tagged line in colour on a terminal and prints it unchanged in a pipe.
func SayTagged(line string) {
	m := taggedLine.FindStringSubmatch(line)
	if !TTY() || m == nil {
		fmt.Println(line)
		return
	}
	kind, ok := TagKind[m[1]]
	if !ok {
		kind = SayInfo
	}
	fmt.Println(kindColor(kind, m[2]))
}

func kindColor(kind SayKind, text string) string {
	switch kind {
	case SaySuccess:
		return ansi("32", text)
	case SayWarn:
		return ansi("33", text)
	case SayError:
		return ansi("31", text)
	case SayStep:
		return ansi("2", text)
	case SayMessage:
		return text
	default:
		return ansi("36", text)
	}
}

func styleLine(cursor, disabled bool, text string) string {
	if disabled {
		return ansi("2", text)
	}
	if cursor {
		return ansi("1;36", text)
	}
	return text
}
