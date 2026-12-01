#!/usr/bin/env bash
# Join the Powerwall's own Wi-Fi without making it the default route.
# Prompts for the network name and label password, writes
# /etc/netplan/60-powerwall-wifi.yaml (root-only), and applies it with
# `netplan try` (auto-reverts in 120 s unless you press Enter).
#
#   sudo bash deploy/setup-powerwall-wifi.sh
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo." >&2; exit 1; }

if ! dpkg -s wpasupplicant >/dev/null 2>&1; then
  echo "Installing wpasupplicant..."
  apt-get update -qq && apt-get install -y wpasupplicant
fi

DEFAULT_DEV=$(ls /sys/class/net | grep -m1 '^wl' || true)
read -rp "Wi-Fi device [${DEFAULT_DEV}]: " DEV
DEV=${DEV:-$DEFAULT_DEV}
[ -n "$DEV" ] || { echo "No Wi-Fi device found." >&2; exit 1; }

read -rp "Powerwall network name (e.g. TeslaPW_ABC123): " SSID
read -rsp "Password from the Powerwall label: " PASS; echo
[ -n "$SSID" ] && [ -n "$PASS" ] || { echo "Name and password are required." >&2; exit 1; }

OUT=/etc/netplan/60-powerwall-wifi.yaml
umask 077
cat > "$OUT" <<EOF
# Written by deploy/setup-powerwall-wifi.sh. Contains the Powerwall password.
network:
  version: 2
  renderer: networkd
  wifis:
    ${DEV}:
      dhcp4: true
      dhcp4-overrides:
        use-routes: false
        use-dns: false
      optional: true
      access-points:
        "${SSID}":
          password: "${PASS}"
EOF
chmod 600 "$OUT"
echo "Wrote $OUT"

netplan generate
echo "Applying with 'netplan try': press Enter to keep it if your SSH session still works."
netplan try --timeout 120

echo
echo "Checking..."
sleep 8
ip -br addr show "$DEV"
echo "Default route (should be via Ethernet):"
ip route show default
ping -c 3 -W 2 192.168.91.1 && echo "Powerwall reachable." || echo "Powerwall NOT reachable yet (give it ~30 s, then: ping 192.168.91.1)."
