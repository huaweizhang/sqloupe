-- A connection can reach its database through an SSH server. The password
-- or key passphrase is sealed like the database password, under its own
-- label; ssh_host_key is the server key the user chose to trust.
ALTER TABLE connections ADD COLUMN ssh_enabled  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE connections ADD COLUMN ssh_host     TEXT    NOT NULL DEFAULT '';
ALTER TABLE connections ADD COLUMN ssh_port     INTEGER NOT NULL DEFAULT 22;
ALTER TABLE connections ADD COLUMN ssh_username TEXT    NOT NULL DEFAULT '';
ALTER TABLE connections ADD COLUMN ssh_auth     TEXT    NOT NULL DEFAULT 'password';
ALTER TABLE connections ADD COLUMN ssh_key_path TEXT    NOT NULL DEFAULT '';
ALTER TABLE connections ADD COLUMN ssh_host_key TEXT    NOT NULL DEFAULT '';
ALTER TABLE connections ADD COLUMN ssh_secret_enc BLOB;
