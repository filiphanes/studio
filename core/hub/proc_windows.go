//go:build windows

package hub

import (
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// A new process group keeps console Ctrl+C away from the children; the hub stops them itself.
func setProcAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_PROCESS_GROUP}
}

// Windows has no SIGTERM: the graceful steps (the ext.<id>.shutdown message, closing stdin) come first, then this.
func terminate(cmd *exec.Cmd) { cmd.Process.Kill() }

func exitSignal(*os.ProcessState) string { return "" }
