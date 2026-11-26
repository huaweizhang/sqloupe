// Command db-web is a fast, local, single-binary SQL client for PostgreSQL and
// MySQL that runs in the browser.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"db-web/internal/engine"
	"db-web/internal/secret"
	"db-web/internal/server"
	"db-web/internal/store"
	"db-web/web"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:4580", "listen address (loopback only)")
	dataDir := flag.String("data", defaultDataDir(), "directory for the app database and key (env DBWEB_DATA)")
	open := flag.Bool("open", true, "open the browser on start")
	origins := flag.String("allow-origin", "", "comma-separated extra origins allowed to call the API (e.g. the Vite dev server)")
	flag.Parse()

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := run(log, *addr, *dataDir, *open, splitList(*origins)); err != nil {
		log.Error(err.Error())
		os.Exit(1)
	}
}

func run(log *slog.Logger, addr, dataDir string, open bool, origins []string) error {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	box, err := secret.LoadOrCreate(filepath.Join(dataDir, "secret.key"))
	if err != nil {
		return err
	}
	st, err := store.Open(filepath.Join(dataDir, "data.db"), box)
	if err != nil {
		return err
	}
	defer st.Close()

	sessions := engine.NewManager()
	defer sessions.CloseAll()

	ln, err := listenLoopback(addr)
	if err != nil {
		return err
	}
	srv := &http.Server{
		Handler: server.New(server.Config{
			Store: st, Engine: sessions, Assets: web.Assets(), Log: log, AllowedOrigins: origins,
		}),
		ReadHeaderTimeout: 10 * time.Second,
	}

	url := "http://" + ln.Addr().String()
	fmt.Printf("db-web is running at %s (data: %s)\n", url, dataDir)
	if open {
		openBrowser(url)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	served := make(chan error, 1)
	go func() { served <- srv.Serve(ln) }()

	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}
	// Cancel running queries first so in-flight requests can finish, then wait
	// for them before the store is closed by the deferred calls.
	sessions.CloseAll()
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdown); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// listenLoopback refuses non-loopback addresses: the API runs arbitrary SQL
// with saved credentials and has no authentication of its own.
func listenLoopback(addr string) (net.Listener, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if ip := net.ParseIP(host); host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return nil, fmt.Errorf("refusing to listen on %s: only loopback addresses are allowed", addr)
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("%w (is db-web already running? choose another port with -addr)", err)
	}
	return ln, nil
}

func defaultDataDir() string {
	if dir := os.Getenv("DBWEB_DATA"); dir != "" {
		return dir
	}
	base, err := os.UserConfigDir()
	if err != nil {
		base = "."
	}
	return filepath.Join(base, "db-web")
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	cmd.Start()
}

func splitList(s string) []string {
	var out []string
	for _, part := range strings.Split(s, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}
