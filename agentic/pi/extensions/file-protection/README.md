# File Protection Extension for Pi

## Features

### 1. APFS snapshots

Pi checks hourly, daily and weekly slots on interactive agent starts. This is
not a backup service. Use Time Machine for file recovery.

### 2. Dangerous Command Detection (🛑 Blocked)
Automatically blocks destructive commands:
- `rm -rf /` — Critical (blocked)
- `rm -rf *` — Critical (blocked)
- `rm -rf` — High risk (blocked)
- `dd` — High risk (blocked)
- `mkfs` — Critical (blocked)
- `chmod -R 777` — High risk (blocked)
- Lower-risk commands are allowed without a footer warning.

The blocked reason appears in the `bash` tool result, not in the footer.

## Installation

The extension is auto-loaded from `~/.pi/agent/extensions/file-protection/`.

### Build the File Protector CLI

```bash
cd ~/.pi/agent/extensions/file-protection/file-protector
swift build
```

## Usage

### Automatic Protection

By default, the extension is **enabled** and protects every agent run:

1. Refreshes due APFS snapshot slots in the background
2. Monitors all bash commands
3. Blocks dangerous operations; `/protect` commands report via temporary notifications, not footer status

### Slash Commands

```bash
/protect status     # Show protection status
/protect on         # Enable protection
/protect off        # Disable protection  
/protect snapshot   # Create manual snapshot
/protect snapshots  # List available snapshots
```

### Configuration

Add to `~/.pi/agent/settings.json`:

```json
{
  "fileProtection": {
    "enabled": true,
    "autoSnapshot": true,
    "protectOutsideProject": true,
    "blockCriticalCommands": true,
    "allowedPaths": [
      "./",
      "/tmp/",
      "/var/folders/"
    ]
  }
}
```

## How It Works

### During Agent Run
1. Intercepts every `bash` tool call
2. Analyzes command for dangerous patterns
3. Blocks dangerous commands and reports the reason in the tool result

## Security Model

**Threat Model:** Prevents accidental damage and casual mistakes by AI agents

- **Strengths:**
  - APFS snapshots are filesystem-level — immune to `rm -rf`
  - Command blocking catches destructive patterns before execution
  - Path whitelist prevents accidental system file modifications
  - Git awareness helps protect committed work

- **Limitations:**
  - Not designed for malicious human actors (can be disabled)
  - Pattern matching may have false negatives
  - Requires macOS with APFS (doesn't work on Linux/Windows)

## Examples

### Agent Tries to Delete Everything

```
Agent: rm -rf /
Tool result: BLOCKED: Critical pattern detected
```

## Performance

- **Snapshot creation:** ~0.5 seconds (before first agent run)
- **Command checking:** ~5ms per bash call
- **Memory overhead:** Negligible
- **Disk usage:** Depends on changed and deleted blocks retained by APFS.

## Troubleshooting

**"tmutil not available" error**
- Requires macOS with Time Machine support
- Extension will show "⚠️ Protection inactive" but won't block commands

**"Snapshot failed"**
- Check if you have enough disk space
- Ensure Time Machine has necessary permissions
- Snapshots are non-fatal — agent continues without them

**Commands not being blocked**
- Check that `blockCriticalCommands: true` in settings
- Some commands may not match patterns exactly
- Report false negatives for pattern improvements

## Technical Details

### File Structure

```
file-protection/
├── index.ts           # Main extension (TypeScript)
├── package.json
├── README.md
└── file-protector/
    ├── Package.swift
    └── Sources/file-protector/
        └── main.swift  # File protector CLI (Swift)
```

### Dangerous Patterns

The extension uses regex patterns to detect dangerous commands:

```swift
let patterns: [(String, String)] = [
    (#"\brm\s+-rf\s+/"#, "c"),    // rm -rf /
    (#"\brm\s+-rf\s+\*"#, "c"),   // rm -rf *
    (#"\brm\s+-rf"#, "h"),        // rm -rf anywhere
    (#"\brm\s+"#, "m"),           // rm — warn only
    (#"\bdd\s+"#, "h"),           // dd if=... of=...
    (#"\bmkfs"#, "c"),            // format disk
    (#"\bchmod\s+-R\s+777"#, "h"), // world-writable recursively
]
```

Every pattern needs its leading word boundary. Without it `dd\s+` matches the
"dd" inside `git add .`, which reads as a `dd` disk write and gets the command
blocked — and `rm\s+` matches "harm " or "charm ". `check-command` answers with
booleans (`"critical":true`), and escapes the echoed command as JSON, so a
command containing backslashes stays parseable.

Check both properties after any change (the strings are only arguments, never
evaluated — `check-command` matches and prints, it does not run):

```sh
cd file-protector && swift build
B=.build/debug/file-protector
for c in 'git add .' 'grep -n "a\.b" f' 'sed -n "1,5p" f'; do $B check-command "$c"; done   # shouldBlock:false
for c in 'rm -rf /' 'dd if=/dev/zero of=/tmp/x' 'mkfs -t apfs /dev/disk3'; do $B check-command "$c"; done  # shouldBlock:true
```

### Snapshot Management

The first interactive run creates one snapshot for all three slots. Subsequent
runs refresh slots after 1, 24 or 168 hours, sharing one new snapshot when
several are due. Sessions share the schedule under
`.local/state/pi-file-protection/` in the user's home directory.

Below 50 GiB free, Pi skips automatic creation and prunes its own automatic
snapshots oldest first until space recovers or none remain. Manual snapshots
and snapshots from before the upgrade are not tracked. macOS can purge local
snapshots independently. Deleting snapshots does not restore files.

## License

Same as Pi agent framework.

## Contributing

Contributions welcome! Areas for improvement:
- More dangerous command patterns
- Better git integration (pre-deletion confirmation)
- File integrity monitoring
- Cross-platform support (Linux containers, Windows VSS)

## Snapshot Comparison

To see which files changed between snapshots:

```bash
# List available snapshots
/protect snapshots

# Compare two snapshots
tmutil compare -d -X /2026-06-07-155927 /2026-06-07-155930

# Or use the extension CLI directly
/Users/dansmart/.pi/agent/extensions/file-protection/file-protector/.build/debug/file-protector compare 2026-06-07-155927 2026-06-07-155930
```

### Example Agent Workflow

```
Agent: "What files did I change in the last run?"
You: /protect snapshots
Agent picks the right snapshot names
Agent: tmutil compare -d -X /<date1> /<date2>
Agent parses the diff output to show what changed
```

The agent can easily:
1. List snapshots to get names with timestamps
2. Pick appropriate ones based on age/relevance
3. Run tmutil compare to get file differences
4. Parse and present the changes to you

## Security Model & Limitations

### What This Provides ✅

- **APFS Snapshots** — Recovery points shared by interactive sessions
- **Command Pattern Detection** — Blocks obvious dangerous commands (`rm -rf /`, `dd`, `mkfs`)
- **Path Warnings** — Alerts on writes outside project directory
- **Automatic Cleanup** — Retains up to three automatic snapshots

### What This Does NOT Provide ❌

- **VM Isolation** — Commands run on the host, not inside a virtual machine
- **Perfect Security** — Pattern matching can be bypassed by determined actors
- **Malicious Protection** — Designed for accidents, not adversarial attacks

### Known Limitations

1. **Pattern-based blocking** — Can be bypassed via:
   ```bash
   CMD="rm -rf /"; $CMD           # Variable substitution
   echo "rm -rf /" | sh           # Piped execution
   r$'m' -rf /                    # Escape sequences
   ```

2. **Path whitelist** — Uses simple prefix matching, doesn't resolve symlinks or handle `..` in paths

3. **Fail-secure** — If safety checks fail, commands are **blocked** (not allowed)

### Threat Model

**Protects against:**
- ✅ Accidental `rm -rf /`
- ✅ Misguided cleanup commands  
- ✅ Agent hallucinations deleting files
- ✅ Unintentional system modifications

**Does NOT protect against:**
- ❌ Deliberate bypass attempts
- ❌ Sophisticated attacks
- ❌ Privilege escalation
- ❌ Non-command-based file operations

For true isolation, use VMs/containers. This is a **safety net**, not a security boundary.
