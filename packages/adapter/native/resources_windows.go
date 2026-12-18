package main

import (
	"errors"
	"syscall"
)

// Unix page-fault and scheduler counters have no equivalent in this API.
// Portable Go CPU/heap profiling remains available on Windows.
func startupResources() object { return nil }

func isNotDirError(err error) bool {
	// ERROR_PATH_NOT_FOUND (3) and ERROR_DIRECTORY (267) on Windows.
	return errors.Is(err, syscall.Errno(3)) || errors.Is(err, syscall.Errno(267))
}
