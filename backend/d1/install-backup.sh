#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
dir="$HOME/.local/share/hyper-timer-recovery"
label=dev.hyper-timer.backup
target="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
for secret in key d1-read d1-write; do test -s "$dir/$secret"; done
test -x /usr/local/bin/node
test -x /usr/local/bin/rclone
mkdir -p "$HOME/Library/LaunchAgents"
cp backup.mjs snapshot.mjs http.mjs export.mjs schema.sql "$dir/"
cat > "$target" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>/usr/local/bin/node</string><string>$dir/backup.mjs</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/local/bin:/usr/bin:/bin</string></dict>
<key>RunAtLoad</key><true/>
<key>StartCalendarInterval</key><dict><key>Minute</key><integer>15</integer></dict>
<key>StandardOutPath</key><string>$dir/backup.log</string>
<key>StandardErrorPath</key><string>$dir/backup-errors.log</string>
</dict></plist>
PLIST
plutil -lint "$target"
if launchctl print "$domain/$label" >/dev/null 2>&1; then launchctl bootout "$domain/$label"; fi
launchctl bootstrap "$domain" "$target"
