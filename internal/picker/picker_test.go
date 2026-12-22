package picker

import (
	"path/filepath"
	"testing"
)

func TestAbbreviateHome(t *testing.T) {
	home := filepath.FromSlash("/home/me")
	cases := map[string]string{
		filepath.FromSlash("/home/me/.ssh/id_ed25519"): "~/.ssh/id_ed25519",
		filepath.FromSlash("/home/mexico/key"):         filepath.FromSlash("/home/mexico/key"),
		filepath.FromSlash("/etc/key"):                 filepath.FromSlash("/etc/key"),
		home:                                           home,
	}
	for in, want := range cases {
		if got := abbreviateHome(in, home); got != want {
			t.Errorf("abbreviateHome(%q) = %q, want %q", in, got, want)
		}
	}
	if got := abbreviateHome("/x", ""); got != "/x" {
		t.Errorf("no home: got %q", got)
	}
}
