package engine

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"

	"sqloupe/internal/lang"
)

// sshServer is an in-process SSH server that forwards direct-tcpip channels,
// as sshd does for ssh -L.
type sshServer struct {
	addr     string
	host     int
	key      ssh.PublicKey // the host key
	password string
	user     ssh.PublicKey // a key that may log in
	mu       sync.Mutex
	dialled  []string // the addresses forwarded to
	conns    int      // SSH connections accepted
	open     []*ssh.ServerConn
}

func startSSHServer(t *testing.T) *sshServer {
	t.Helper()
	_, hostPriv, _ := ed25519.GenerateKey(nil)
	hostSigner, err := ssh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}
	s := &sshServer{key: hostSigner.PublicKey(), password: "s3cret"}
	cfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pw []byte) (*ssh.Permissions, error) {
			if c.User() == "tunnel" && string(pw) == s.password {
				return nil, nil
			}
			return nil, errors.New("denied")
		},
		PublicKeyCallback: func(c ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if s.user != nil && c.User() == "tunnel" && bytes.Equal(key.Marshal(), s.user.Marshal()) {
				return nil, nil
			}
			return nil, errors.New("denied")
		},
	}
	cfg.AddHostKey(hostSigner)

	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	s.addr = l.Addr().String()
	s.host = l.Addr().(*net.TCPAddr).Port
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go s.serve(c, cfg)
		}
	}()
	return s
}

func (s *sshServer) serve(c net.Conn, cfg *ssh.ServerConfig) {
	conn, chans, reqs, err := ssh.NewServerConn(c, cfg)
	if err != nil {
		c.Close()
		return
	}
	defer conn.Close()
	s.mu.Lock()
	s.conns++
	s.open = append(s.open, conn)
	s.mu.Unlock()
	go ssh.DiscardRequests(reqs)
	for nc := range chans {
		if nc.ChannelType() != "direct-tcpip" {
			nc.Reject(ssh.UnknownChannelType, "no")
			continue
		}
		var req struct {
			Host       string
			Port       uint32
			OriginHost string
			OriginPort uint32
		}
		if err := ssh.Unmarshal(nc.ExtraData(), &req); err != nil {
			nc.Reject(ssh.ConnectionFailed, err.Error())
			continue
		}
		target := net.JoinHostPort(req.Host, strconv.Itoa(int(req.Port)))
		s.mu.Lock()
		s.dialled = append(s.dialled, target)
		s.mu.Unlock()
		up, err := net.Dial("tcp", target)
		if err != nil {
			nc.Reject(ssh.ConnectionFailed, err.Error())
			continue
		}
		ch, chReqs, err := nc.Accept()
		if err != nil {
			up.Close()
			continue
		}
		go ssh.DiscardRequests(chReqs)
		go func() {
			io.Copy(ch, up)
			ch.CloseWrite()
			ch.Close()
		}()
		go func() {
			io.Copy(up, ch)
			up.Close()
		}()
	}
}

// drop closes every SSH connection, as a server restart or a network drop
// would.
func (s *sshServer) drop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.open {
		c.Close()
	}
	s.open = nil
}

func (s *sshServer) stats() (conns int, dialled []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conns, append([]string(nil), s.dialled...)
}

func (s *sshServer) trusted() string {
	return strings.TrimSpace(string(ssh.MarshalAuthorizedKey(s.key)))
}

// via returns the settings to reach s with its password, trusting its key.
func (s *sshServer) via() *SSH {
	return &SSH{Host: "127.0.0.1", Port: s.host, Username: "tunnel", Auth: "password", Secret: s.password, HostKey: s.trusted()}
}

// noRealSSH keeps tests away from the user's ~/.ssh and ssh-agent.
func noRealSSH(t *testing.T, knownHosts ...string) {
	t.Helper()
	oldFiles, oldAgent := knownHostsFiles, agentSocket
	t.Cleanup(func() { knownHostsFiles, agentSocket = oldFiles, oldAgent })
	knownHostsFiles = func() []string { return knownHosts }
	agentSocket = func() string { return "" }
}

// startEcho starts a TCP server that echoes what it reads.
func startEcho(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				io.Copy(c, c)
				c.Close()
			}()
		}
	}()
	return l.Addr().String()
}

func TestTunnelForwards(t *testing.T) {
	noRealSSH(t)
	srv := startSSHServer(t)
	echo := startEcho(t)
	ctx := context.Background()

	l, err := dialer(ctx, Target{SSH: srv.via()})
	if err != nil {
		t.Fatal(err)
	}
	dial, release := l.dial, l.release
	defer release()

	// Two streams, one SSH connection: a cancel request reuses the tunnel.
	for range 2 {
		c, err := dial(ctx, "tcp", echo)
		if err != nil {
			t.Fatal(err)
		}
		if got := c.RemoteAddr().String(); got != echo || c.RemoteAddr().Network() != "tcp" {
			t.Errorf("RemoteAddr = %s %s, want the database's address", c.RemoteAddr().Network(), got)
		}
		if _, err := c.Write([]byte("ping")); err != nil {
			t.Fatal(err)
		}
		buf := make([]byte, 4)
		if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "ping" {
			t.Fatalf("read %q, %v", buf, err)
		}
		// Drivers interrupt blocked reads with deadlines.
		c.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
		if _, err := c.Read(buf); !errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatalf("read past the deadline: %v", err)
		}
		c.Close()
	}
	if conns, dialled := srv.stats(); conns != 1 || len(dialled) != 2 || dialled[0] != echo {
		t.Errorf("conns = %d, dialled = %v", conns, dialled)
	}

	release()
	if _, err := dial(ctx, "tcp", echo); err == nil {
		t.Error("dial after release succeeded")
	}
}

func TestTunnelNoticesDrop(t *testing.T) {
	noRealSSH(t)
	srv := startSSHServer(t)
	l, err := dialer(context.Background(), Target{SSH: srv.via()})
	if err != nil {
		t.Fatal(err)
	}
	defer l.release()
	if !l.up() {
		t.Fatal("down right after opening")
	}
	srv.drop()
	deadline := time.Now().Add(5 * time.Second)
	for l.up() {
		if time.Now().After(deadline) {
			t.Fatal("still up after the server dropped the connection")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestTunnelHostKeys(t *testing.T) {
	srv := startSSHServer(t)
	echo := startEcho(t)
	ctx := context.Background()
	_, otherPriv, _ := ed25519.GenerateKey(nil)
	otherSigner, _ := ssh.NewSignerFromKey(otherPriv)
	other := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(otherSigner.PublicKey())))
	rsaPriv, _ := rsa.GenerateKey(rand.Reader, 2048)
	rsaSigner, _ := ssh.NewSignerFromKey(rsaPriv)
	otherRSA := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(rsaSigner.PublicKey())))

	knownHosts := func(line string) string {
		p := filepath.Join(t.TempDir(), "known_hosts")
		if err := os.WriteFile(p, []byte(line+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	entry := "[127.0.0.1]:" + strconv.Itoa(srv.host) + " "

	cases := []struct {
		name       string
		pinned     string
		knownHosts []string
		want       string // "" ok, "unknown", "changed"
	}{
		{name: "pinned", pinned: srv.trusted()},
		{name: "pinned other", pinned: other, want: "changed"},
		{name: "nothing known", want: "unknown"},
		{name: "missing known_hosts", knownHosts: []string{filepath.Join(t.TempDir(), "absent")}, want: "unknown"},
		{name: "known_hosts", knownHosts: []string{knownHosts(entry + srv.trusted())}},
		{name: "known_hosts other", knownHosts: []string{knownHosts(entry + other)}, want: "changed"},
		// The server has no key of the known type any more: it still shows
		// the one it has, rather than failing to agree on an algorithm.
		{name: "known_hosts other type", knownHosts: []string{knownHosts(entry + otherRSA)}, want: "changed"},
		{name: "pinned other type", pinned: otherRSA, want: "changed"},
		{name: "known_hosts other host", knownHosts: []string{knownHosts("[127.0.0.1]:1 " + srv.trusted())}, want: "unknown"},
		// A pinned key wins over known_hosts.
		{name: "pinned over known_hosts", pinned: srv.trusted(), knownHosts: []string{knownHosts(entry + other)}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			noRealSSH(t, tc.knownHosts...)
			via := srv.via()
			via.HostKey = tc.pinned
			l, err := dialer(ctx, Target{SSH: via})
			if tc.want == "" {
				if err != nil {
					t.Fatal(err)
				}
				l.release()
				return
			}
			var hk *HostKeyError
			if !errors.As(err, &hk) {
				t.Fatalf("err = %v, want a HostKeyError", err)
			}
			if hk.Changed != (tc.want == "changed") || hk.Key != srv.trusted() || hk.Fingerprint != ssh.FingerprintSHA256(srv.key) {
				t.Errorf("got %+v", hk)
			}
			// Trusting the key it reports lets the connection through.
			via.HostKey = hk.Key
			l, err = dialer(ctx, Target{SSH: via})
			if err != nil {
				t.Fatal(err)
			}
			defer l.release()
			c, err := l.dial(ctx, "tcp", echo)
			if err != nil {
				t.Fatal(err)
			}
			c.Close()
		})
	}
}

func TestTunnelAuth(t *testing.T) {
	noRealSSH(t)
	srv := startSSHServer(t)
	ctx := context.Background()

	_, userPriv, _ := ed25519.GenerateKey(nil)
	userSigner, _ := ssh.NewSignerFromKey(userPriv)
	srv.user = userSigner.PublicKey()
	dir := t.TempDir()
	writeKey := func(name, passphrase string) string {
		var block *pem.Block
		var err error
		if passphrase == "" {
			block, err = ssh.MarshalPrivateKey(userPriv, "")
		} else {
			block, err = ssh.MarshalPrivateKeyWithPassphrase(userPriv, "", []byte(passphrase))
		}
		if err != nil {
			t.Fatal(err)
		}
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, pem.EncodeToMemory(block), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	plain, encrypted := writeKey("plain", ""), writeKey("encrypted", "open sesame")

	cases := []struct {
		name    string
		mutate  func(*SSH)
		wantErr string
	}{
		{name: "password"},
		{name: "wrong password", mutate: func(s *SSH) { s.Secret = "nope" }, wantErr: "authentication failed"},
		{name: "key", mutate: func(s *SSH) { s.Auth, s.KeyPath, s.Secret = "key", plain, "" }},
		{name: "key ignores a passphrase", mutate: func(s *SSH) { s.Auth, s.KeyPath, s.Secret = "key", plain, "x" }},
		{name: "encrypted key", mutate: func(s *SSH) { s.Auth, s.KeyPath, s.Secret = "key", encrypted, "open sesame" }},
		{name: "encrypted key, no passphrase", mutate: func(s *SSH) { s.Auth, s.KeyPath, s.Secret = "key", encrypted, "" }, wantErr: "encrypted"},
		{name: "encrypted key, wrong passphrase", mutate: func(s *SSH) { s.Auth, s.KeyPath, s.Secret = "key", encrypted, "x" }, wantErr: "Wrong passphrase"},
		{name: "missing key", mutate: func(s *SSH) { s.Auth, s.KeyPath = "key", filepath.Join(dir, "absent") }, wantErr: "Cannot read"},
		{name: "no agent", mutate: func(s *SSH) { s.Auth = "agent" }, wantErr: "SSH_AUTH_SOCK"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			via := srv.via()
			if tc.mutate != nil {
				tc.mutate(via)
			}
			// English messages: the context names no language.
			l, err := dialer(withEnglish(ctx), Target{SSH: via})
			if tc.wantErr == "" {
				if err != nil {
					t.Fatal(err)
				}
				l.release()
				return
			}
			if err == nil {
				l.release()
				t.Fatalf("connected, want an error containing %q", tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Errorf("err = %v, want one containing %q", err, tc.wantErr)
			}
		})
	}
}

func TestTunnelAgentAuth(t *testing.T) {
	noRealSSH(t)
	srv := startSSHServer(t)
	_, userPriv, _ := ed25519.GenerateKey(nil)
	userSigner, _ := ssh.NewSignerFromKey(userPriv)
	srv.user = userSigner.PublicKey()

	keyring := agent.NewKeyring()
	if err := keyring.Add(agent.AddedKey{PrivateKey: userPriv}); err != nil {
		t.Fatal(err)
	}
	// Short, for the 104-byte limit on socket paths in macOS.
	dir, err := os.MkdirTemp("", "ag")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "s")
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				agent.ServeAgent(keyring, c)
				c.Close()
			}()
		}
	}()
	agentSocket = func() string { return sock }

	via := srv.via()
	via.Auth, via.Secret = "agent", ""
	tun, err := dialer(context.Background(), Target{SSH: via})
	if err != nil {
		t.Fatal(err)
	}
	tun.release()
}

func TestTunnelTimesOut(t *testing.T) {
	noRealSSH(t)
	// A server that accepts and then says nothing.
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err = dialer(ctx, Target{SSH: &SSH{Host: "127.0.0.1", Port: l.Addr().(*net.TCPAddr).Port, Username: "u", Auth: "password"}})
	if err == nil {
		t.Fatal("connected to a silent server")
	}
	if time.Since(start) > 5*time.Second {
		t.Errorf("took %v", time.Since(start))
	}
}

func withEnglish(ctx context.Context) context.Context { return lang.With(ctx, lang.En) }
