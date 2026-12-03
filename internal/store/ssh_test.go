package store

import (
	"testing"
)

const testHostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"

func sshInput(auth string, secret *string) ConnectionInput {
	in := pgInput(nil)
	in.SSH = SSHSettings{Enabled: true, Host: " bastion ", Username: "me", Auth: auth, HostKey: testHostKey}
	if auth == "key" {
		in.SSH.KeyPath = "~/.ssh/id_ed25519"
	}
	in.SSHSecret = secret
	return in
}

func TestSSHSettingsRoundTrip(t *testing.T) {
	s, _ := openTestStore(t)
	c, err := s.CreateConnection(ctx, sshInput("password", ptr("tunnel-pw")))
	if err != nil {
		t.Fatal(err)
	}
	want := SSHSettings{Enabled: true, Host: "bastion", Port: 22, Username: "me", Auth: "password", HostKey: testHostKey}
	if c.SSH != want || !c.HasSSHSecret {
		t.Fatalf("SSH = %+v, HasSSHSecret = %v", c.SSH, c.HasSSHSecret)
	}
	// Sealed apart from the database password: neither opens as the other.
	if got, err := s.ConnectionSSHSecret(ctx, c.ID); err != nil || got != "tunnel-pw" {
		t.Fatalf("ConnectionSSHSecret = %q, %v", got, err)
	}
	if got, _ := s.ConnectionPassword(ctx, c.ID); got != "" {
		t.Fatalf("password = %q", got)
	}

	// Turned off, the settings stay for next time.
	in := sshInput("password", nil)
	in.SSH.Enabled = false
	c, err = s.UpdateConnection(ctx, c.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if c.SSH.Enabled || c.SSH.Host != "bastion" || !c.HasSSHSecret {
		t.Fatalf("after disabling: %+v, HasSSHSecret = %v", c.SSH, c.HasSSHSecret)
	}
}

func TestSSHSecretFollowsAuth(t *testing.T) {
	s, _ := openTestStore(t)
	c, _ := s.CreateConnection(ctx, sshInput("password", ptr("tunnel-pw")))
	secret := func() string {
		t.Helper()
		got, err := s.ConnectionSSHSecret(ctx, c.ID)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}

	// Same method, nothing given: kept.
	if _, err := s.UpdateConnection(ctx, c.ID, sshInput("password", nil)); err != nil || secret() != "tunnel-pw" {
		t.Fatalf("not kept: %q, %v", secret(), err)
	}
	// A password is no passphrase.
	if _, err := s.UpdateConnection(ctx, c.ID, sshInput("key", nil)); err != nil || secret() != "" {
		t.Fatalf("password kept as a passphrase: %q, %v", secret(), err)
	}
	if _, err := s.UpdateConnection(ctx, c.ID, sshInput("key", ptr("phrase"))); err != nil || secret() != "phrase" {
		t.Fatalf("passphrase not set: %q, %v", secret(), err)
	}
	// The agent needs no secret, whatever is sent.
	if _, err := s.UpdateConnection(ctx, c.ID, sshInput("agent", ptr("ignored"))); err != nil || secret() != "" {
		t.Fatalf("secret kept for the agent: %q, %v", secret(), err)
	}
}

func TestSSHValidation(t *testing.T) {
	s, _ := openTestStore(t)
	// A client that sends no SSH settings at all.
	c, err := s.CreateConnection(ctx, pgInput(nil))
	if err != nil {
		t.Fatal(err)
	}
	if c.SSH != (SSHSettings{Port: 22, Auth: "password"}) {
		t.Fatalf("SSH = %+v", c.SSH)
	}

	bad := map[string]func(*ConnectionInput){
		"no host":      func(in *ConnectionInput) { in.SSH.Host = " " },
		"no username":  func(in *ConnectionInput) { in.SSH.Username = "" },
		"bad auth":     func(in *ConnectionInput) { in.SSH.Auth = "telepathy" },
		"bad port":     func(in *ConnectionInput) { in.SSH.Port = 70000 },
		"no key path":  func(in *ConnectionInput) { in.SSH.Auth, in.SSH.KeyPath = "key", "" },
		"bad host key": func(in *ConnectionInput) { in.SSH.HostKey = "not a key" },
	}
	for name, mutate := range bad {
		in := sshInput("password", nil)
		mutate(&in)
		if _, err := s.CreateConnection(ctx, in); !isValidation(err) {
			t.Errorf("%s: err = %v, want a validation error", name, err)
		}
	}
	// Disabled, half-filled settings are fine.
	in := pgInput(nil)
	in.SSH = SSHSettings{Host: "half"}
	if _, err := s.CreateConnection(ctx, in); err != nil {
		t.Errorf("disabled settings refused: %v", err)
	}
}
