package usage

import "testing"

func TestAgentReadsTheSharedDatabase(t *testing.T) {
	stats := Agent("24h")
	if stats == nil {
		t.Fatal("Agent returned nil: database missing or query failed")
	}
	overall, _ := stats["overall"].(map[string]any)
	if overall == nil {
		t.Fatal("overall missing")
	}
	if requests, _ := overall["requests"].(int64); requests == 0 {
		t.Fatalf("no requests in the last 24h: %v", overall)
	}
}
