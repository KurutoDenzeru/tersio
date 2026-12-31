// Package qr contains the small, dependency-free QR encoder used for LAN URLs.
package qr

import "unicode/utf8"

type spec struct{ data, ec, blocks int }

var versions = []spec{{16, 10, 1}, {28, 16, 1}, {44, 26, 1}, {32, 18, 2}, {43, 24, 2}, {27, 16, 4}}
var alignment = [][]int{nil, {6, 18}, {6, 22}, {6, 26}, {6, 30}, {6, 34}}
var exp, logTable [512]byte

func init() {
	value := 1
	for i := 0; i < 255; i++ {
		exp[i], logTable[value] = byte(value), byte(i)
		value <<= 1
		if value&0x100 != 0 {
			value ^= 0x11d
		}
	}
	for i := 255; i < len(exp); i++ {
		exp[i] = exp[i-255]
	}
}

func mul(a, b byte) byte {
	if a == 0 || b == 0 {
		return 0
	}
	return exp[int(logTable[a])+int(logTable[b])]
}

func polyMul(a, b []byte) []byte {
	out := make([]byte, len(a)+len(b)-1)
	for i, x := range a {
		for j, y := range b {
			out[i+j] ^= mul(x, y)
		}
	}
	return out
}

func appendBits(out *[]byte, value, width int) {
	for i := width - 1; i >= 0; i-- {
		*out = append(*out, byte((value>>i)&1))
	}
}

func dataWords(raw []byte, s spec) []byte {
	total := s.data * s.blocks
	var bits []byte
	appendBits(&bits, 4, 4)
	appendBits(&bits, len(raw), 8)
	for _, b := range raw {
		appendBits(&bits, int(b), 8)
	}
	for i := 0; i < 4 && len(bits) < total*8; i++ {
		bits = append(bits, 0)
	}
	for len(bits)%8 != 0 {
		bits = append(bits, 0)
	}
	out := make([]byte, total)
	for i := 0; i < len(bits) && i/8 < len(out); i += 8 {
		for j := 0; j < 8; j++ {
			out[i/8] = (out[i/8] << 1) | bits[i+j]
		}
	}
	for i := len(bits) / 8; i < total; i++ {
		if i%2 == 0 {
			out[i] = 0xec
		} else {
			out[i] = 0x11
		}
	}
	return out
}

func ecWords(block []byte, n int) []byte {
	gen := []byte{1}
	for i := 0; i < n; i++ {
		gen = polyMul(gen, []byte{1, exp[i]})
	}
	work := make([]byte, len(block)+n)
	copy(work, block)
	for i := range block {
		factor := work[i]
		if factor != 0 {
			for j, g := range gen {
				work[i+j] ^= mul(g, factor)
			}
		}
	}
	return work[len(block):]
}

func interleave(data []byte, s spec) []byte {
	db, eb := make([][]byte, s.blocks), make([][]byte, s.blocks)
	for i := 0; i < s.blocks; i++ {
		db[i] = data[i*s.data : (i+1)*s.data]
		eb[i] = ecWords(db[i], s.ec)
	}
	out := make([]byte, 0, (s.data+s.ec)*s.blocks)
	for _, section := range []struct {
		blocks [][]byte
		length int
	}{{db, s.data}, {eb, s.ec}} {
		for i := 0; i < section.length; i++ {
			for _, block := range section.blocks {
				out = append(out, block[i])
			}
		}
	}
	return out
}

// Encode returns the QR module grid and whether the text fit versions 1 through 6.
func Encode(text string) ([][]bool, bool) {
	if !utf8.ValidString(text) {
		return nil, false
	}
	raw := []byte(text)
	vi := -1
	for i, s := range versions {
		if s.data*s.blocks-2 > len(raw) {
			vi = i
			break
		}
	}
	if vi < 0 {
		return nil, false
	}
	s := versions[vi]
	size := 21 + 4*vi
	m, reserved := make([][]bool, size), make([][]bool, size)
	for y := range m {
		m[y] = make([]bool, size)
		reserved[y] = make([]bool, size)
	}
	finder := func(row, col int) {
		for r := -1; r <= 7; r++ {
			for c := -1; c <= 7; c++ {
				y, x := row+r, col+c
				if y < 0 || x < 0 || y >= size || x >= size {
					continue
				}
				edge := r == 0 || r == 6 || c == 0 || c == 6
				core := r >= 2 && r <= 4 && c >= 2 && c <= 4
				m[y][x] = r >= 0 && r <= 6 && c >= 0 && c <= 6 && (edge || core)
				reserved[y][x] = true
			}
		}
	}
	finder(0, 0)
	finder(0, size-7)
	finder(size-7, 0)
	for i := 8; i < size-8; i++ {
		m[6][i] = i%2 == 0
		m[i][6] = i%2 == 0
		reserved[6][i] = true
		reserved[i][6] = true
	}
	for _, row := range alignment[vi] {
		for _, col := range alignment[vi] {
			if reserved[row][col] {
				continue
			}
			for r := -2; r <= 2; r++ {
				for c := -2; c <= 2; c++ {
					m[row+r][col+c] = max(abs(r), abs(c)) == 2 || (r == 0 && c == 0)
					reserved[row+r][col+c] = true
				}
			}
		}
	}
	data := 0
	rem := data << 10
	for i := 14; i >= 10; i-- {
		if (rem>>i)&1 != 0 {
			rem ^= 0x537 << (i - 10)
		}
	}
	format := ((data << 10) | (rem & 0x3ff)) ^ 0x5412
	set := func(y, x, bit int) { m[y][x] = (format>>bit)&1 == 1; reserved[y][x] = true }
	for i := 0; i < 15; i++ {
		if i < 6 {
			set(i, 8, i)
		} else if i == 6 {
			set(7, 8, i)
		} else if i == 7 {
			set(8, 8, i)
		} else if i == 8 {
			set(8, 7, i)
		} else {
			set(8, 14-i, i)
		}
		if i < 8 {
			set(8, size-1-i, i)
		} else {
			set(size-15+i, 8, i)
		}
	}
	m[size-8][8] = true
	reserved[size-8][8] = true
	words := interleave(dataWords(raw, s), s)
	bit := 0
	upward := true
	for right := size - 1; right >= 1; right -= 2 {
		if right == 6 {
			right--
		}
		for step := 0; step < size; step++ {
			row := step
			if upward {
				row = size - 1 - step
			}
			for off := 0; off < 2; off++ {
				col := right - off
				if reserved[row][col] {
					continue
				}
				dark := bit < len(words)*8 && ((words[bit>>3]>>(7-(bit&7)))&1) == 1
				bit++
				m[row][col] = dark != ((row+col)%2 == 0)
			}
		}
		upward = !upward
	}
	return m, true
}

// Matrix returns the QR module grid, or nil when text is invalid or too long.
func Matrix(text string) [][]bool {
	m, ok := Encode(text)
	if !ok {
		return nil
	}
	return m
}
func abs(x int) int {
	if x < 0 {
		return -x
	}
	return x
}

// Terminal renders a compact two-row-per-cell QR with a four-module quiet zone.
func Terminal(text string) string {
	m := Matrix(text)
	if m == nil {
		return ""
	}
	quiet := 4
	size := len(m) + quiet*2
	at := func(y, x int) bool {
		y -= quiet
		x -= quiet
		return y >= 0 && x >= 0 && y < len(m) && x < len(m) && m[y][x]
	}
	var out []byte
	for y := 0; y < size; y += 2 {
		out = append(out, "\x1b[30;47m"...)
		for x := 0; x < size; x++ {
			top, bottom := at(y, x), at(y+1, x)
			switch {
			case top && bottom:
				out = append(out, []byte("█")...)
			case top:
				out = append(out, []byte("▀")...)
			case bottom:
				out = append(out, []byte("▄")...)
			default:
				out = append(out, ' ')
			}
		}
		out = append(out, "\x1b[0m\n"...)
	}
	return string(out[:len(out)-1])
}
