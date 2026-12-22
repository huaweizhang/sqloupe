// Package picker shows the operating system's own file chooser. The server
// runs on the user's machine, so it can open the dialog on their desktop and
// hand the browser a real path, which an <input type="file"> cannot.
package picker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// ErrUnsupported means no file chooser is available here, e.g. a Linux
// machine without zenity or kdialog.
var ErrUnsupported = errors.New("no native file chooser available")

// OpenFile asks the user for one file, starting in dir ("~/" is the home
// directory; "" or a missing directory starts wherever the system likes).
// It returns "" when the user cancels. Cancelling ctx closes the dialog.
// Paths under the home directory come back as "~/...".
func OpenFile(ctx context.Context, title, dir string) (string, error) {
	home, _ := os.UserHomeDir()
	if rest, ok := strings.CutPrefix(dir, "~/"); ok && home != "" {
		dir = filepath.Join(home, rest)
	}
	if st, err := os.Stat(dir); dir == "" || err != nil || !st.IsDir() {
		dir = home
	}

	var path string
	var err error
	switch runtime.GOOS {
	case "darwin":
		path, err = openMac(ctx, title, dir)
	case "windows":
		path, err = openWindows(ctx, title, dir)
	default:
		path, err = openUnix(ctx, title, dir)
	}
	if err != nil || path == "" {
		return "", err
	}
	return abbreviateHome(path, home), nil
}

func abbreviateHome(path, home string) string {
	if home == "" {
		return path
	}
	if rel, err := filepath.Rel(home, path); err == nil && rel != "." && !strings.HasPrefix(rel, "..") {
		return "~/" + filepath.ToSlash(rel)
	}
	return path
}

func openMac(ctx context.Context, title, dir string) (string, error) {
	// Arguments come in through argv, never spliced into the script.
	// "activate" brings the dialog in front of the browser.
	const script = `on run argv
	activate
	try
		return POSIX path of (choose file with prompt (item 1 of argv) default location (POSIX file (item 2 of argv)) with invisibles)
	on error number -128
		return ""
	end try
end run`
	out, err := exec.CommandContext(ctx, "osascript", "-e", script, title, dir).Output()
	if err != nil {
		return "", commandError(err)
	}
	return strings.TrimRight(string(out), "\r\n"), nil
}

func openWindows(ctx context.Context, title, dir string) (string, error) {
	// Arguments come in through the environment, never spliced into the script.
	// A topmost owner form brings the dialog in front of the browser.
	const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Title = $env:SQLOUPE_PICKER_TITLE
$d.InitialDirectory = $env:SQLOUPE_PICKER_DIR
$d.Filter = '*.*|*.*'
if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.FileName) }`
	cmd := exec.CommandContext(ctx, "powershell", "-NoProfile", "-NonInteractive", "-STA", "-Command", script)
	cmd.Env = append(os.Environ(), "SQLOUPE_PICKER_TITLE="+title, "SQLOUPE_PICKER_DIR="+dir)
	out, err := cmd.Output()
	if err != nil {
		return "", commandError(err)
	}
	return strings.TrimSpace(string(out)), nil
}

func openUnix(ctx context.Context, title, dir string) (string, error) {
	var cmd *exec.Cmd
	if _, err := exec.LookPath("zenity"); err == nil {
		cmd = exec.CommandContext(ctx, "zenity", "--file-selection", "--title="+title, "--filename="+dir+"/")
	} else if _, err := exec.LookPath("kdialog"); err == nil {
		cmd = exec.CommandContext(ctx, "kdialog", "--title", title, "--getopenfilename", dir)
	} else {
		return "", ErrUnsupported
	}
	out, err := cmd.Output()
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 {
		return "", nil // cancelled
	}
	if err != nil {
		return "", commandError(err)
	}
	return strings.TrimRight(string(out), "\r\n"), nil
}

// commandError reports a failed chooser with what it printed, if anything.
func commandError(err error) error {
	if errors.Is(err, exec.ErrNotFound) {
		return ErrUnsupported
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		if msg := strings.TrimSpace(string(exit.Stderr)); msg != "" {
			return errors.New(msg)
		}
	}
	return err
}
