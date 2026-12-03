package engine

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"

	"sqloupe/internal/lang"
)

// SSH is an SSH server the database is reached through: the database's host
// and port are then resolved and dialled from that server, as with ssh -L.
type SSH struct {
	Host     string
	Port     int
	Username string
	Auth     string // password | key | agent
	KeyPath  string // the private key file, for Auth "key"
	// Secret is the password, or the private key's passphrase.
	Secret string
	// HostKey is the server's trusted public key in authorized_keys format.
	// "" falls back to the user's known_hosts.
	HostKey string
}

// Hooks for tests, which must not read the real ~/.ssh or ssh-agent.
var (
	knownHostsFiles = func() []string {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil
		}
		return []string{filepath.Join(home, ".ssh", "known_hosts")}
	}
	agentSocket = func() string { return os.Getenv("SSH_AUTH_SOCK") }
)

const (
	keepAliveInterval = 30 * time.Second
	keepAliveTimeout  = 15 * time.Second
)

// dialFunc opens a stream to a database server.
type dialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// link is how one connection reaches its database server. Without SSH it is
// a plain dial; with SSH it is a tunnel of the connection's own, which every
// stream the connection needs (the session, a cancel request, a KILL QUERY)
// goes through.
type link struct {
	dial dialFunc
	// release frees the link once the connection is closed.
	release func()
	// up reports whether the link still works: a dropped tunnel makes the
	// session reconnect instead of failing the next run on a dead stream.
	up func() bool
}

func dialer(ctx context.Context, t Target) (link, error) {
	if t.SSH == nil {
		d := &net.Dialer{Timeout: connectTimeout}
		return link{dial: d.DialContext, release: func() {}, up: func() bool { return true }}, nil
	}
	tun, err := openTunnel(ctx, t.SSH)
	if err != nil {
		return link{}, err
	}
	return link{dial: tun.dial, release: tun.close, up: tun.up}, nil
}

// HostKeyError reports an SSH server whose key is not trusted: unknown, or
// different from the one trusted before. Key is what it presented, so the
// user can check the fingerprint and choose to trust it.
type HostKeyError struct {
	Key         string `json:"key"` // authorized_keys format
	Fingerprint string `json:"fingerprint"`
	// Changed: a different key is trusted for this server. Either the server
	// was reinstalled or someone is in the middle.
	Changed bool `json:"changed"`
	message string
}

func (e *HostKeyError) Error() string { return e.message }

type tunnel struct {
	client *ssh.Client
	stop   chan struct{}
	once   sync.Once
	// down is closed once the SSH connection is gone, for whatever reason.
	down chan struct{}
}

func openTunnel(ctx context.Context, s *SSH) (*tunnel, error) {
	ctx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	addr := net.JoinHostPort(s.Host, strconv.Itoa(s.Port))

	auth, done, err := sshAuth(ctx, s)
	if err != nil {
		return nil, err
	}
	defer done()
	check, err := newHostKeyCheck(ctx, s, addr)
	if err != nil {
		return nil, err
	}
	cfg := &ssh.ClientConfig{
		User:              s.Username,
		Auth:              auth,
		HostKeyCallback:   check.callback,
		HostKeyAlgorithms: check.algorithms,
	}

	raw, err := (&net.Dialer{}).DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, sshError(ctx, err)
	}
	// ssh.ClientConfig.Timeout only bounds the dial: the handshake is bounded
	// here, by a deadline and by closing the socket when ctx ends early.
	if deadline, ok := ctx.Deadline(); ok {
		raw.SetDeadline(deadline)
	}
	stopWatch := context.AfterFunc(ctx, func() { raw.Close() })
	c, chans, reqs, err := ssh.NewClientConn(raw, addr, cfg)
	if !stopWatch() && err == nil {
		c.Close()
		err = ctx.Err()
	}
	if err != nil {
		raw.Close()
		if check.failed != nil {
			return nil, check.failed
		}
		return nil, sshError(ctx, err)
	}
	raw.SetDeadline(time.Time{})

	t := &tunnel{client: ssh.NewClient(c, chans, reqs), stop: make(chan struct{}), down: make(chan struct{})}
	go func() {
		t.client.Wait()
		close(t.down)
	}()
	go t.keepAlive()
	return t, nil
}

// dial opens a stream to addr from the SSH server. SSH channels refuse
// deadlines, which both drivers rely on to interrupt a blocked read (pgconn
// does so when a cancel request goes unanswered), so the stream is handed
// over through a pipe, which supports them.
func (t *tunnel) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	ch, err := t.client.DialContext(ctx, network, addr)
	if err != nil {
		return nil, fmt.Errorf("%s%w", lang.Pick(ctx, "SSH 服务器连不上数据库：", "The SSH server cannot reach the database: "), err)
	}
	local, remote := net.Pipe()
	go func() {
		io.Copy(ch, remote)
		ch.Close()
	}()
	go func() {
		io.Copy(remote, ch)
		remote.Close()
	}()
	// pgconn sends a cancel request to RemoteAddr: the database's address,
	// which this dialer then reaches through the tunnel again.
	return &tunnelConn{Conn: local, remote: tunnelAddr{network, addr}}, nil
}

func (t *tunnel) up() bool {
	select {
	case <-t.down:
		return false
	default:
		return true
	}
}

func (t *tunnel) close() {
	t.once.Do(func() {
		close(t.stop)
		t.client.Close()
	})
}

// keepAlive pings the server so an idle tunnel survives NAT and firewall
// timeouts, and so a dead one is closed rather than hanging the next query.
func (t *tunnel) keepAlive() {
	tick := time.NewTicker(keepAliveInterval)
	defer tick.Stop()
	for {
		select {
		case <-t.stop:
			return
		case <-tick.C:
		}
		reply := make(chan error, 1)
		go func() {
			_, _, err := t.client.SendRequest("keepalive@openssh.com", true, nil)
			reply <- err
		}()
		timeout := time.NewTimer(keepAliveTimeout)
		select {
		case <-t.stop:
			timeout.Stop()
			return
		case err := <-reply:
			timeout.Stop()
			if err != nil {
				t.client.Close()
				return
			}
		case <-timeout.C:
			t.client.Close()
			return
		}
	}
}

type tunnelConn struct {
	net.Conn
	remote net.Addr
}

func (c *tunnelConn) RemoteAddr() net.Addr { return c.remote }

type tunnelAddr struct{ network, addr string }

func (a tunnelAddr) Network() string { return a.network }
func (a tunnelAddr) String() string  { return a.addr }

// sshAuth returns the auth methods for s, and what to release once the
// handshake is over.
func sshAuth(ctx context.Context, s *SSH) ([]ssh.AuthMethod, func(), error) {
	switch s.Auth {
	case "password":
		// Many servers only offer keyboard-interactive, which asks for the
		// password the same way.
		answer := func(user, instruction string, questions []string, echos []bool) ([]string, error) {
			answers := make([]string, len(questions))
			for i := range answers {
				answers[i] = s.Secret
			}
			return answers, nil
		}
		return []ssh.AuthMethod{ssh.Password(s.Secret), ssh.KeyboardInteractive(answer)}, func() {}, nil
	case "key":
		signer, err := loadKey(ctx, s.KeyPath, s.Secret)
		if err != nil {
			return nil, nil, err
		}
		return []ssh.AuthMethod{ssh.PublicKeys(signer)}, func() {}, nil
	case "agent":
		sock := agentSocket()
		if sock == "" {
			return nil, nil, errors.New(lang.Pick(ctx,
				"找不到 ssh-agent：启动 sqloupe 的环境里没有 SSH_AUTH_SOCK",
				"No ssh-agent: SSH_AUTH_SOCK is not set where sqloupe was started"))
		}
		c, err := (&net.Dialer{}).DialContext(ctx, "unix", sock)
		if err != nil {
			return nil, nil, fmt.Errorf("%s%w", lang.Pick(ctx, "连不上 ssh-agent：", "Cannot reach ssh-agent: "), err)
		}
		return []ssh.AuthMethod{ssh.PublicKeysCallback(agent.NewClient(c).Signers)}, func() { c.Close() }, nil
	default:
		return nil, nil, fmt.Errorf("unsupported SSH auth %q", s.Auth)
	}
}

func loadKey(ctx context.Context, path, passphrase string) (ssh.Signer, error) {
	if rest, ok := strings.CutPrefix(path, "~/"); ok {
		if home, err := os.UserHomeDir(); err == nil {
			path = filepath.Join(home, rest)
		}
	}
	pem, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("%s%w", lang.Pick(ctx, "读不了 SSH 私钥：", "Cannot read the SSH private key: "), err)
	}
	signer, err := ssh.ParsePrivateKey(pem)
	var missing *ssh.PassphraseMissingError
	if errors.As(err, &missing) {
		if passphrase == "" {
			return nil, errors.New(lang.Pick(ctx, "SSH 私钥有密码保护，请填写私钥密码", "The SSH private key is encrypted: enter its passphrase"))
		}
		signer, err = ssh.ParsePrivateKeyWithPassphrase(pem, []byte(passphrase))
		if errors.Is(err, x509.IncorrectPasswordError) {
			return nil, errors.New(lang.Pick(ctx, "SSH 私钥密码不对", "Wrong passphrase for the SSH private key"))
		}
	}
	if err != nil {
		return nil, fmt.Errorf("%s%w", lang.Pick(ctx, "SSH 私钥无法解析：", "Cannot parse the SSH private key: "), err)
	}
	return signer, nil
}

// hostKeyCheck verifies the server's key against the one trusted in the
// connection, or else against known_hosts, and remembers why it refused.
type hostKeyCheck struct {
	callback   ssh.HostKeyCallback
	algorithms []string
	failed     *HostKeyError
}

func newHostKeyCheck(ctx context.Context, s *SSH, addr string) (*hostKeyCheck, error) {
	h := &hostKeyCheck{}
	refuse := func(key ssh.PublicKey, changed bool) error {
		fp := ssh.FingerprintSHA256(key)
		msg := fmt.Sprintf(lang.Pick(ctx,
			"SSH 服务器 %s 的主机密钥还没有被信任（%s %s）：在连接设置里点「测试连接」，核对指纹后信任它",
			"The host key of SSH server %s is not trusted yet (%s %s): in the connection settings, click Test connection, check the fingerprint and trust it"),
			addr, key.Type(), fp)
		if changed {
			msg = fmt.Sprintf(lang.Pick(ctx,
				"SSH 服务器 %s 的主机密钥变了（现在是 %s %s）。可能是服务器重装了，也可能有人在中间截取连接；确认无误前不要信任它",
				"The host key of SSH server %s has changed (now %s %s). The server may have been reinstalled, or someone may be intercepting the connection: do not trust it until you have checked"),
				addr, key.Type(), fp)
		}
		h.failed = &HostKeyError{
			Key:         strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key))),
			Fingerprint: fp,
			Changed:     changed,
			message:     msg,
		}
		return h.failed
	}

	if s.HostKey != "" {
		trusted, _, _, _, err := ssh.ParseAuthorizedKey([]byte(s.HostKey))
		if err != nil {
			return nil, fmt.Errorf("bad trusted SSH host key: %w", err)
		}
		h.algorithms = algorithmsFor([]string{trusted.Type()})
		h.callback = func(_ string, _ net.Addr, key ssh.PublicKey) error {
			if bytes.Equal(key.Marshal(), trusted.Marshal()) {
				return nil
			}
			return refuse(key, true)
		}
		return h, nil
	}

	var files []string
	for _, f := range knownHostsFiles() {
		if _, err := os.Stat(f); err == nil {
			files = append(files, f)
		}
	}
	if len(files) == 0 {
		h.callback = func(_ string, _ net.Addr, key ssh.PublicKey) error { return refuse(key, false) }
		return h, nil
	}
	known, err := knownhosts.New(files...)
	if err != nil {
		return nil, fmt.Errorf("read known_hosts: %w", err)
	}
	// Ask only for key types known_hosts has for the server, or it may offer
	// another one and look changed. A key that cannot match tells which.
	var keyErr *knownhosts.KeyError
	// (The remote address only matters to known_hosts when there is no name.)
	if err := known(addr, &net.TCPAddr{IP: net.IPv4zero}, probeKey); errors.As(err, &keyErr) {
		var types []string
		for _, k := range keyErr.Want {
			types = append(types, k.Key.Type())
		}
		h.algorithms = algorithmsFor(types)
	}
	h.callback = func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		err := known(hostname, remote, key)
		var keyErr *knownhosts.KeyError
		if errors.As(err, &keyErr) {
			return refuse(key, len(keyErr.Want) > 0)
		}
		return err // nil, or a revoked key
	}
	return h, nil
}

// probeKey is a key no server has: checking it against known_hosts lists
// the keys known for a host.
var probeKey = func() ssh.PublicKey {
	pub, _, _ := ed25519.GenerateKey(nil)
	k, _ := ssh.NewPublicKey(pub)
	return k
}()

// algorithmsFor lists the host key algorithms that yield keys of the given
// types first, then the other supported ones: a server that no longer has a
// key of a known type then shows its new key, which can be trusted, instead
// of failing to agree on an algorithm. nil (the default list) for no types.
func algorithmsFor(types []string) []string {
	if len(types) == 0 {
		return nil
	}
	var algos []string
	for _, t := range types {
		if t == ssh.KeyAlgoRSA {
			algos = append(algos, ssh.KeyAlgoRSASHA512, ssh.KeyAlgoRSASHA256)
		}
		algos = append(algos, t)
	}
	for _, a := range ssh.SupportedAlgorithms().HostKeys {
		if !slices.Contains(algos, a) {
			algos = append(algos, a)
		}
	}
	return algos
}

func sshError(ctx context.Context, err error) error {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
		return errors.New(lang.Pick(ctx, "连接 SSH 服务器超时", "Timed out connecting to the SSH server"))
	}
	msg := err.Error()
	if strings.Contains(msg, "unable to authenticate") {
		return errors.New(lang.Pick(ctx, "SSH 认证失败：用户名、密码或密钥不对", "SSH authentication failed: check the username, password or key"))
	}
	return fmt.Errorf("SSH: %w", err)
}
