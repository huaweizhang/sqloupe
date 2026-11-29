// Package lang carries the UI language of a request, so messages shown to
// people come back in that language. The browser names it in
// Accept-Language; code with the request's context picks a message with Pick.
package lang

import (
	"context"
	"net/http"
	"strings"
)

// Lang is a UI language.
type Lang string

const (
	Zh Lang = "zh"
	En Lang = "en"
)

// FromHeader reads an Accept-Language value: Chinese when it says so or says
// nothing (API clients such as curl), English for anything else.
func FromHeader(v string) Lang {
	v = strings.ToLower(strings.TrimSpace(v))
	if v == "" || strings.HasPrefix(v, "zh") {
		return Zh
	}
	return En
}

type key struct{}

// With returns ctx carrying l.
func With(ctx context.Context, l Lang) context.Context {
	return context.WithValue(ctx, key{}, l)
}

// Of returns the language ctx carries, Chinese when none.
func Of(ctx context.Context) Lang {
	if l, ok := ctx.Value(key{}).(Lang); ok {
		return l
	}
	return Zh
}

// Pick returns the message for ctx's language.
func Pick(ctx context.Context, zh, en string) string {
	if Of(ctx) == En {
		return en
	}
	return zh
}

// Middleware puts each request's language in its context.
func Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(With(r.Context(), FromHeader(r.Header.Get("Accept-Language")))))
	})
}
