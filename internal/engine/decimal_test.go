package engine

import "testing"

func dec(t *testing.T, s string) decimal {
	t.Helper()
	d, ok := parseDecimal(s)
	if !ok {
		t.Fatalf("parseDecimal(%q) failed", s)
	}
	return d
}

func TestParseDecimal(t *testing.T) {
	for in, want := range map[string]string{
		"0":                                "0",
		"12":                               "12",
		"-0.50":                            "-0.50",
		"+3.1":                             "3.1",
		" 7 ":                              "7",
		".5":                               "0.5",
		"5.":                               "5",
		"1.5e3":                            "1500",
		"1.5E-3":                           "0.0015",
		"-0.00":                            "0.00",
		"12345678901234567890.123456789":   "12345678901234567890.123456789",
		"000123.4500":                      "123.4500",
		"9007199254740993":                 "9007199254740993",
		"-99999999999999999999999999.9999": "-99999999999999999999999999.9999",
	} {
		if got := dec(t, in).String(); got != want {
			t.Errorf("parseDecimal(%q) = %s, want %s", in, got, want)
		}
	}
	for _, bad := range []string{"", " ", ".", "-", "abc", "1.2.3", "NaN", "Infinity", "1e", "0x10", "1e100000", "1 2"} {
		if _, ok := parseDecimal(bad); ok {
			t.Errorf("parseDecimal(%q) accepted", bad)
		}
	}
}

func TestDecimalArithmetic(t *testing.T) {
	add := func(a, b string) string { return dec(t, a).add(dec(t, b)).String() }
	sub := func(a, b string) string { return dec(t, a).sub(dec(t, b)).String() }
	mul := func(a, b string) string { return dec(t, a).mul(dec(t, b)).String() }
	for _, c := range []struct{ got, want string }{
		// The double 0.1 + 0.2 is 0.30000000000000004.
		{add("0.1", "0.2"), "0.3"},
		{add("6853876.84", "0.01"), "6853876.85"},
		{add("1", "0.50"), "1.50"},
		{add("-1.25", "1.25"), "0.00"},
		{sub("100", "0.01"), "99.99"},
		{sub("0.01", "100"), "-99.99"},
		{mul("1.5", "2.25"), "3.375"},
		{mul("-0.1", "0.1"), "-0.01"},
		{add("12345678901234567890.123456789", "1"), "12345678901234567891.123456789"},
	} {
		if c.got != c.want {
			t.Errorf("got %s, want %s", c.got, c.want)
		}
	}
}

func TestDecimalDivAndRound(t *testing.T) {
	div := func(a, b string, scale int) string {
		q, ok := dec(t, a).div(dec(t, b), scale)
		if !ok {
			return "div by zero"
		}
		return q.String()
	}
	for _, c := range []struct{ got, want string }{
		{div("1", "3", 4), "0.3333"},
		{div("2", "3", 2), "0.67"},
		{div("-2", "3", 2), "-0.67"},
		{div("1", "8", 2), "0.13"}, // 0.125, half away from zero
		{div("-1", "8", 2), "-0.13"},
		{div("10.50", "0.25", 0), "42"},
		{div("1", "0", 2), "div by zero"},
		{div("123.456", "1", 1), "123.5"},
		{dec(t, "2.345").round(2).String(), "2.35"},
		{dec(t, "-2.345").round(2).String(), "-2.35"},
		{dec(t, "2.344").round(2).String(), "2.34"},
		{dec(t, "1.5").round(3).String(), "1.500"},
		{dec(t, "0.5").round(0).String(), "1"},
	} {
		if c.got != c.want {
			t.Errorf("got %s, want %s", c.got, c.want)
		}
	}
}

func TestCompareDecimalText(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want int
	}{
		{"20", "100", -1},
		{"1.0", "1.00", 0},
		{"-5", "3", -1},
		{"9007199254740993", "9007199254740992", 1},
		{"0.30", "0.3", 0},
		{"10", "abc", -1}, // numbers first
		{"abc", "abd", -1},
		{"b", "a", 1},
	} {
		if got := compareDecimalText(c.a, c.b); sign(got) != c.want {
			t.Errorf("compare(%q, %q) = %d, want %d", c.a, c.b, got, c.want)
		}
	}
}

func sign(n int) int {
	switch {
	case n < 0:
		return -1
	case n > 0:
		return 1
	}
	return 0
}
