package server

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"
)

// startSSHServer starts an SSH server that takes the password "s3cret" and
// forwards nothing, and returns its port and host key.
func startSSHServer(t *testing.T) (int, ssh.PublicKey) {
	t.Helper()
	_, priv, _ := ed25519.GenerateKey(nil)
	signer, _ := ssh.NewSignerFromKey(priv)
	cfg := &ssh.ServerConfig{PasswordCallback: func(_ ssh.ConnMetadata, pw []byte) (*ssh.Permissions, error) {
		if string(pw) == "s3cret" {
			return nil, nil
		}
		return nil, errors.New("denied")
	}}
	cfg.AddHostKey(signer)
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
				conn, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					c.Close()
					return
				}
				defer conn.Close()
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					nc.Reject(ssh.ConnectionFailed, "nothing here")
				}
			}()
		}
	}()
	return l.Addr().(*net.TCPAddr).Port, signer.PublicKey()
}

// The test reports an untrusted SSH host key with the key itself, so the
// form can offer to trust it; trusted, the tunnel opens and the test goes on
// to the database.
func TestConnectionTestOffersUntrustedHostKey(t *testing.T) {
	// Keep away from the real ~/.ssh/known_hosts and ssh-agent.
	t.Setenv("HOME", t.TempDir())
	t.Setenv("SSH_AUTH_SOCK", "")
	h := newTestServer(t)
	port, key := startSSHServer(t)

	test := func(hostKey string) map[string]any {
		t.Helper()
		body := fmt.Sprintf(`{"name":"pg","driver":"postgres","host":"db.internal","port":5432,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":false,`+
			`"ssh":{"enabled":true,"host":"127.0.0.1","port":%d,"username":"me","auth":"password","keyPath":"","hostKey":%q},"sshSecret":"s3cret"}`, port, hostKey)
		rec := call(h, "POST", "/api/connections/test", body)
		var res map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil || rec.Code != 200 {
			t.Fatalf("%d %s", rec.Code, rec.Body)
		}
		return res
	}

	res := test("")
	offered, _ := res["sshHostKey"].(map[string]any)
	want := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key)))
	if res["ok"] != false || offered["key"] != want || offered["fingerprint"] != ssh.FingerprintSHA256(key) || offered["changed"] != false {
		t.Fatalf("untrusted key: %v", res)
	}

	res = test(want)
	msg, _ := res["error"].(map[string]any)["message"].(string)
	if res["sshHostKey"] != nil || !strings.Contains(msg, "SSH") {
		t.Fatalf("trusted key: %v", res)
	}
}

// Testing a saved connection with the SSH secret left untouched (null) uses
// the stored one, as the database password is.
func TestConnectionTestUsesStoredSSHSecret(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("SSH_AUTH_SOCK", "")
	h := newTestServer(t)
	port, key := startSSHServer(t)
	trusted := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key)))
	settings := fmt.Sprintf(`"name":"pg","driver":"postgres","host":"db.internal","port":5432,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":false,`+
		`"ssh":{"enabled":true,"host":"127.0.0.1","port":%d,"username":"me","auth":"password","keyPath":"","hostKey":%q}`, port, trusted)

	rec := call(h, "POST", "/api/connections", "{"+settings+`,"sshSecret":"s3cret"}`)
	if rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	var created struct{ ID int64 }
	json.Unmarshal(rec.Body.Bytes(), &created)

	test := func(secret string) string {
		t.Helper()
		body := fmt.Sprintf(`{%s,"sshSecret":%s,"id":%d}`, settings, secret, created.ID)
		rec := call(h, "POST", "/api/connections/test", body)
		var res struct {
			OK    bool
			Error struct{ Message string }
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil || rec.Code != 200 || res.OK {
			t.Fatalf("%d %s", rec.Code, rec.Body)
		}
		return res.Error.Message
	}
	// Past SSH authentication: the server then refuses to forward.
	if msg := test("null"); !strings.Contains(msg, "SSH 服务器连不上数据库") {
		t.Errorf("stored secret: %s", msg)
	}
	if msg := test(`"wrong"`); !strings.Contains(msg, "SSH 认证失败") {
		t.Errorf("wrong secret: %s", msg)
	}
}
