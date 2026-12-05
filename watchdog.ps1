# ============================================================================
#  watchdog.ps1
#
#  Runs as a Scheduled Task on the warehouse pickup PC (WH-PC1) and makes
#  sure the Node.js kiosk server (server.js) is always up, since this PC
#  sits unattended in the service window and nobody is going to notice a
#  crashed Node process until a courier can't check out - this script is
#  what notices instead.
#
#  What it actually does, every run:
#   1. Checks whether something is already listening on the kiosk's port.
#      If yes, it's running - nothing to do, exit quietly.
#   2. If not, starts server.js via Node with its output redirected to a
#      rolling log file (so a crash loop doesn't fill the disk silently -
#      see the log rotation block below).
#   3. Writes a one-line heartbeat to the watchdog's own log either way,
#      so a human scanning the log can tell "watchdog ran, server was
#      already up" apart from "watchdog ran, server was down and restarted".
#
#  Scheduled Task setup (done once, outside this script):
#    - Trigger: "At startup" AND "repeat every 5 minutes, for a duration of
#      indefinitely" (the repeat is what gives you the auto-restart; the
#      startup trigger just means it doesn't wait up to 5 minutes after a
#      reboot).
#    - Action: powershell.exe -ExecutionPolicy Bypass -File "C:\demo-server\watchdog.ps1"
#    - Run whether user is logged on or not, with highest privileges.
#    - This is a clean-room re-creation of the real scheduled task's shape;
#      the exact task name/paths on the real machine are not reproduced here.
# ============================================================================

$ErrorActionPreference = 'Stop'

# ---- Configuration ----
$AppDir      = 'C:\demo-server'
$EntryScript = 'server.js'
$Port        = 3000
$LogDir      = Join-Path $AppDir 'logs'
$ServerLog   = Join-Path $LogDir 'server.log'
$WatchdogLog = Join-Path $LogDir 'watchdog.log'
$MaxLogBytes = 5MB

function Write-WatchdogLog {
    param([string]$Message)
    if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
    $line = "{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -Path $WatchdogLog -Value $line
}

function Resize-LogIfNeeded {
    param([string]$Path)
    if ((Test-Path $Path) -and ((Get-Item $Path).Length -gt $MaxLogBytes)) {
        $archived = "$Path.1"
        if (Test-Path $archived) { Remove-Item $archived -Force }
        Rename-Item -Path $Path -NewName (Split-Path $archived -Leaf)
    }
}

function Test-PortListening {
    param([int]$PortNumber)
    try {
        $conn = Get-NetTCPConnection -LocalPort $PortNumber -State Listen -ErrorAction SilentlyContinue
        return $null -ne $conn
    } catch {
        # Get-NetTCPConnection isn't available on every Windows build - fall
        # back to netstat parsing rather than assuming the server is down.
        $netstatOutput = netstat -ano | Select-String ":$PortNumber\s+.*LISTENING"
        return $netstatOutput.Count -gt 0
    }
}

# ---- Main ----
try {
    Resize-LogIfNeeded -Path $WatchdogLog
    Resize-LogIfNeeded -Path $ServerLog

    if (Test-PortListening -PortNumber $Port) {
        Write-WatchdogLog "OK - server already listening on port $Port"
        exit 0
    }

    Write-WatchdogLog "DOWN - nothing listening on port $Port, starting server.js"

    $nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $nodeExe) {
        Write-WatchdogLog "ERROR - node.exe not found on PATH, cannot start server"
        exit 1
    }

    $startInfo = @{
        FilePath               = $nodeExe
        ArgumentList           = @($EntryScript)
        WorkingDirectory       = $AppDir
        WindowStyle            = 'Hidden'
        RedirectStandardOutput = $ServerLog
        RedirectStandardError  = (Join-Path $LogDir 'server.err.log')
    }
    Start-Process @startInfo

    Start-Sleep -Seconds 3
    if (Test-PortListening -PortNumber $Port) {
        Write-WatchdogLog "RECOVERED - server is now listening on port $Port"
    } else {
        Write-WatchdogLog "WARNING - start-process ran but port $Port is still not listening; check server.err.log"
    }
}
catch {
    Write-WatchdogLog "ERROR - watchdog itself failed: $($_.Exception.Message)"
    exit 1
}
