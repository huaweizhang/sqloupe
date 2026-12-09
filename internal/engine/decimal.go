package engine

import (
	"fmt"
	"math/big"
	"regexp"
	"strings"
)

// decimal is an exact decimal number: unscaled × 10^-scale. Cross-database
// steps keep every value as text, the way the servers sent it; the dec_*
// functions of the local step compute on that text with this type, so money
// adds up to the cent instead of to the nearest double.
type decimal struct {
	unscaled *big.Int
	scale    int // digits after the point, never negative
}

// maxDecimalExponent bounds the exponent accepted in "1e5", so a value such
// as "1e999999999" cannot make big.Int allocate gigabytes.
const maxDecimalExponent = 1000

// maxDecimalScale bounds the scale a caller may ask dec_div and dec_round for.
const maxDecimalScale = 100

var decimalPattern = regexp.MustCompile(`^([+-]?)([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$`)

// parseDecimal reads "12", "-0.50", "1.5e3" and the like; surrounding
// spaces are ignored. ok is false for anything else, "NaN" and "" included.
func parseDecimal(s string) (decimal, bool) {
	m := decimalPattern.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil || m[2]+m[3] == "" {
		return decimal{}, false
	}
	digits := strings.TrimLeft(m[2]+m[3], "0")
	if digits == "" {
		digits = "0"
	}
	u, ok := new(big.Int).SetString(digits, 10)
	if !ok {
		return decimal{}, false
	}
	if m[1] == "-" {
		u.Neg(u)
	}
	scale := len(m[3])
	if m[4] != "" {
		var exp int
		if _, err := fmt.Sscan(m[4], &exp); err != nil || exp > maxDecimalExponent || exp < -maxDecimalExponent {
			return decimal{}, false
		}
		scale -= exp
	}
	if scale < 0 {
		u.Mul(u, pow10(-scale))
		scale = 0
	}
	return decimal{u, scale}, true
}

func pow10(n int) *big.Int {
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil)
}

// rescale returns d with the given scale, which must not be smaller.
func (d decimal) rescale(scale int) *big.Int {
	if scale == d.scale {
		return d.unscaled
	}
	return new(big.Int).Mul(d.unscaled, pow10(scale-d.scale))
}

func (d decimal) add(e decimal) decimal {
	scale := max(d.scale, e.scale)
	return decimal{new(big.Int).Add(d.rescale(scale), e.rescale(scale)), scale}
}

func (d decimal) sub(e decimal) decimal {
	scale := max(d.scale, e.scale)
	return decimal{new(big.Int).Sub(d.rescale(scale), e.rescale(scale)), scale}
}

func (d decimal) mul(e decimal) decimal {
	return decimal{new(big.Int).Mul(d.unscaled, e.unscaled), d.scale + e.scale}
}

func (d decimal) cmp(e decimal) int {
	scale := max(d.scale, e.scale)
	return d.rescale(scale).Cmp(e.rescale(scale))
}

// div is d / e rounded half away from zero to scale digits; ok is false
// for a division by zero.
func (d decimal) div(e decimal, scale int) (decimal, bool) {
	if e.unscaled.Sign() == 0 {
		return decimal{}, false
	}
	// d/e = (d.u / e.u) · 10^(e.scale - d.scale); keep scale digits.
	num := new(big.Int).Set(d.unscaled)
	den := new(big.Int).Set(e.unscaled)
	if shift := scale + e.scale - d.scale; shift >= 0 {
		num.Mul(num, pow10(shift))
	} else {
		den.Mul(den, pow10(-shift))
	}
	return decimal{quoRound(num, den), scale}, true
}

// round keeps scale digits after the point, rounding half away from zero;
// a larger scale pads with zeros.
func (d decimal) round(scale int) decimal {
	if scale >= d.scale {
		return decimal{d.rescale(scale), scale}
	}
	return decimal{quoRound(d.unscaled, pow10(d.scale-scale)), scale}
}

// quoRound is num / den rounded half away from zero.
func quoRound(num, den *big.Int) *big.Int {
	q, r := new(big.Int).QuoRem(num, den, new(big.Int))
	if r.Sign() == 0 {
		return q
	}
	twice := new(big.Int).Abs(r)
	twice.Lsh(twice, 1)
	if twice.Cmp(new(big.Int).Abs(den)) >= 0 {
		if (num.Sign() < 0) != (den.Sign() < 0) {
			q.Sub(q, big.NewInt(1))
		} else {
			q.Add(q, big.NewInt(1))
		}
	}
	return q
}

// String writes the number with exactly scale digits after the point, as
// MySQL and PostgreSQL print a decimal: "1.50", "-0.25", "0.00".
func (d decimal) String() string {
	digits := new(big.Int).Abs(d.unscaled).String()
	if d.scale > 0 {
		if len(digits) <= d.scale {
			digits = strings.Repeat("0", d.scale-len(digits)+1) + digits
		}
		digits = digits[:len(digits)-d.scale] + "." + digits[len(digits)-d.scale:]
	}
	if d.unscaled.Sign() < 0 {
		return "-" + digits
	}
	return digits
}

// compareDecimalText orders text as numbers when both sides are numbers:
// "20" < "100" and "1.0" = "1.00". Numbers sort before other text, which
// compares bytewise. It is the "decimal" collation of number columns in
// the local step.
func compareDecimalText(a, b string) int {
	x, okA := parseDecimal(a)
	y, okB := parseDecimal(b)
	switch {
	case okA && okB:
		return x.cmp(y)
	case okA:
		return -1
	case okB:
		return 1
	default:
		return strings.Compare(a, b)
	}
}
