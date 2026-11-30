// Command sqloupe is a fast, local, single-binary SQL client for PostgreSQL and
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

	"sqloupe/internal/engine"
	"sqloupe/internal/secret"
	"sqloupe/internal/server"
	"sqloupe/internal/store"
	"sqloupe/web"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

func main() {
	addr := flag.String("addr", "127.0.0.1:4580", "listen address (loopback only)")
	dataDir := flag.String("data", defaultDataDir(), "directory for the app database (env SQLOUPE_DATA)")
	keyStore := flag.String("key-store", string(secret.ModeAuto), "where the encryption key is kept: auto (keychain on macOS, file elsewhere), keychain or file")
	open := flag.Bool("open", true, "open the browser on start")
	origins := flag.String("allow-origin", "", "comma-separated extra origins allowed to call the API (e.g. the Vite dev server)")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println("sqloupe", version)
		return
	}

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	mode, err := secret.ParseMode(*keyStore)
	if err != nil {
		log.Error(err.Error())
		os.Exit(2)
	}
	if err := run(log, *addr, *dataDir, mode, *open, splitList(*origins)); err != nil {
		log.Error(err.Error())
		os.Exit(1)
	}
}

func run(log *slog.Logger, addr, dataDir string, keyMode secret.Mode, open bool, origins []string) error {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	// Absolute, so the startup line says exactly which directory holds the data.
	if abs, err := filepath.Abs(dataDir); err == nil {
		dataDir = abs
	}
	box, keySource, err := secret.Load(dataDir, keyMode, log)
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
	fmt.Printf("sqloupe %s is running at %s (data: %s, key: %s)\n", version, url, dataDir, keySource)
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
	if open := sessions.Transactions(); len(open) > 0 {
		log.Warn("rolling back open transactions on exit", "tabs", len(open))
	}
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
		return nil, fmt.Errorf("%w (is sqloupe already running? choose another port with -addr)", err)
	}
	return ln, nil
}

func defaultDataDir() string {
	if dir := os.Getenv("SQLOUPE_DATA"); dir != "" {
		return dir
	}
	base, err := os.UserConfigDir()
	if err != nil {
		base = "."
	}
	return filepath.Join(base, "sqloupe")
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
