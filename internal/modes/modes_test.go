package modes

import "testing"

func TestSetAndRead(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	if code := Run([]string{"combo", "lite"}); code != 0 {
		t.Fatalf("set combo: exit %d", code)
	}
	if code := Run([]string{"combo"}); code != 0 {
		t.Fatalf("read combo: exit %d", code)
	}
	if code := Run([]string{"rtk", "on"}); code != 0 {
		t.Fatalf("set rtk: exit %d", code)
	}
	if code := Run([]string{"rtk", "--host", "pi"}); code != 0 {
		t.Fatalf("read rtk for pi: exit %d", code)
	}
}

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

func TestHostOverrideDoesNotTouchShared(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	if code := Run([]string{"combo", "max", "--host", "pi"}); code != 0 {
		t.Fatalf("host set: exit %d", code)
	}
	if code := Run([]string{"combo", "lite"}); code != 0 {
		t.Fatalf("shared set: exit %d", code)
	}
	if code := Run([]string{"combo", "--host", "pi"}); code != 0 {
		t.Fatalf("host read: exit %d", code)
	}
}
