package modes

import "testing"

func TestRejectsUnknownModeAndValue(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	if code := Run([]string{"nope", "on"}); code != 1 {
		t.Fatalf("unknown mode must fail, exit %d", code)
	}
	if code := Run([]string{"combo", "huge"}); code != 1 {
		t.Fatalf("invalid value must fail, exit %d", code)
	}
	if code := Run([]string{"rtk", "maybe"}); code != 1 {
		t.Fatalf("invalid boolean must fail, exit %d", code)
	}
	if code := Run([]string{"combo", "--host", "nope"}); code != 1 {
		t.Fatalf("unknown host must fail, exit %d", code)
	}
}
