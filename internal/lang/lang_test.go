package lang

import (
	"context"
	"testing"
)

func TestFromHeader(t *testing.T) {
	for header, want := range map[string]Lang{
		"":                        Zh,
		"zh":                      Zh,
		"zh-CN,zh;q=0.9":          Zh,
		"en":                      En,
		"en-US,en;q=0.9":          En,
		"fr-FR,fr;q=0.9,en;q=0.8": En,
	} {
		if got := FromHeader(header); got != want {
			t.Errorf("FromHeader(%q) = %s, want %s", header, got, want)
		}
	}
}

func TestPick(t *testing.T) {
	ctx := context.Background()
	if Pick(ctx, "中", "en") != "中" {
		t.Error("no language in context should pick Chinese")
	}
	if Pick(With(ctx, En), "中", "en") != "en" {
		t.Error("English context should pick English")
	}
}
