package server

import (
	"mime"
	"net"
	"net/http"
	"slices"
	"strings"
)

// guard keeps other websites from driving the API through the user's browser.
// The server holds saved credentials and runs arbitrary SQL, so:
//
//   - the Host header must be a loopback name (defeats DNS rebinding);
//   - a cross-origin Origin header is rejected unless explicitly allowed;
//   - API writes must declare application/json (even without a body), which
//     a plain HTML form or a "simple" cross-site fetch cannot send.
func guard(allowedOrigins []string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackHost(r.Host) {
			writeError(w, http.StatusForbidden, "requests must address localhost")
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" &&
			origin != "http://"+r.Host && !slices.Contains(allowedOrigins, origin) {
			writeError(w, http.StatusForbidden, "cross-origin request refused")
			return
		}
		if isWrite(r.Method) && strings.HasPrefix(r.URL.Path, "/api/") {
			if mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mt != "application/json" {
				writeError(w, http.StatusUnsupportedMediaType, "content type must be application/json")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func isLoopbackHost(hostport string) bool {
	host, _, err := net.SplitHostPort(hostport)
	if err != nil {
		host = hostport
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

func isWrite(method string) bool {
	return method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions
}
