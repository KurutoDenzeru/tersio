package qr

import "testing"

func TestEncodeReportsValidity(t *testing.T) {
	grid, ok := Encode("http://192.168.1.10:3456")
	if !ok || len(grid) != 25 {
		t.Fatalf("Encode returned size %d, ok=%v", len(grid), ok)
	}
	if _, ok := Encode(string(make([]byte, 107))); ok {
		t.Fatal("oversized payload should not encode")
	}
	if _, ok := Encode(string([]byte{0xff})); ok {
		t.Fatal("invalid UTF-8 should not encode")
	}
	if Terminal("http://192.168.1.10:3456") == "" {
		t.Fatal("terminal rendering is empty")
	}
}

func TestMatrixBasicProperties(t *testing.T) {
	m := Matrix("http://192.168.1.10:3456")
	if len(m) != 25 {
		t.Fatalf("size=%d, want version 2 size 25", len(m))
	}
	for _, row := range m {
		if len(row) != len(m) {
			t.Fatal("matrix is not square")
		}
	}
	// Finder pattern's 7x7 outer ring and center are dark, separators remain light.
	for _, p := range [][2]int{{0, 0}, {0, 6}, {6, 0}, {6, 6}, {2, 2}, {3, 3}, {4, 4}} {
		if !m[p[0]][p[1]] {
			t.Fatalf("finder module %v should be dark", p)
		}
	}
	if Matrix(string(make([]byte, 107))) != nil {
		t.Fatal("oversized payload should not encode")
	}
}
