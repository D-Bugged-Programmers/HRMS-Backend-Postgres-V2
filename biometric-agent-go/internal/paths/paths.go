// Package paths says where the agent keeps its encrypted secrets and logs.
package paths

import (
	"os"
	"path/filepath"
	"runtime"
)

const ServiceName = "DrectBiometricAgent"

// DataDir is C:\ProgramData\DrectAgent on Windows (locked to SYSTEM + Administrators), else ~/.drect-agent
// (development only). DRECT_AGENT_HOME overrides it, for tests.
func DataDir() string {
	if d := os.Getenv("DRECT_AGENT_HOME"); d != "" {
		return d
	}
	if runtime.GOOS == "windows" {
		pd := os.Getenv("ProgramData")
		if pd == "" {
			pd = `C:\ProgramData`
		}
		return filepath.Join(pd, "DrectAgent")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".drect-agent")
}

func SecretsFile() string { return filepath.Join(DataDir(), "agent.dat") }
func LogDir() string      { return filepath.Join(DataDir(), "logs") }

// InstallDir is where `install` copies the exe: C:\Program Files\DrectAgent.
func InstallDir() string {
	pf := os.Getenv("ProgramFiles")
	if pf == "" {
		pf = `C:\Program Files`
	}
	return filepath.Join(pf, "DrectAgent")
}
