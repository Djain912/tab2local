#!/usr/bin/env bash
# Sets up your own relay on a fresh Ubuntu machine. docs/RELAY.md explains the whole setup.
# The relay passes on encrypted traffic and has no key to read it.
#
#   sudo bash relay.sh relay.example.com files.example.com
#
# The first name is for the relay itself, the second is the address of Tab2Local. Both have to point here.
# Run it again to update frp. It keeps the token and the certificate, so nothing has to be copied again.
set -euo pipefail

version=0.73.0
relay=${1:?name of the relay, for example relay.example.com}
public=${2:?public name of Tab2Local, for example files.example.com}
[[ $EUID -eq 0 ]] || { echo "Run this with sudo." >&2; exit 1; }
for name in "$relay" "$public"; do
  [[ $name =~ ^[a-z0-9.-]+\.[a-z]+$ ]] || { echo "\"$name\" is not a name like files.example.com." >&2; exit 1; }
done
[[ $relay != "$public" ]] || { echo "Use two different names." >&2; exit 1; }

case $(uname -m) in
  x86_64)  arch=amd64 sum=9fdf16309634dcee8ef9158de71384a923b7d0ddaa9a20bce86bcbab4d79a32e ;;
  aarch64) arch=arm64 sum=c90ec4f6d315ec016f238b30057bf1040346b3d6105ac1e09e4ac350a9cd2efa ;;
  *) echo "There is no frp for $(uname -m) in this script." >&2; exit 1 ;;
esac

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/frp.tar.gz" "https://github.com/fatedier/frp/releases/download/v$version/frp_${version}_linux_$arch.tar.gz"
echo "$sum  $work/frp.tar.gz" | sha256sum --check --quiet
tar -xzf "$work/frp.tar.gz" -C "$work" --strip-components=1
install -m 755 "$work/frps" /usr/local/bin/frps

id frp >/dev/null 2>&1 || useradd --system --shell /usr/sbin/nologin frp
install -d -m 750 -o root -g frp /etc/frp
# For your computer: everything that frpc needs, except the certificate of the public name.
home=$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)
out=$home/tab2local-relay

if [[ ! -f /etc/frp/frps.crt || ! -f $out/frpc.toml ]] || ! grep -q "\"$relay\"" "$out/frpc.toml" || ! grep -q "\"$public\"" "$out/frpc.toml"; then
  token=$(openssl rand -hex 32)
  # A small authority of its own, so that your computer can tell this relay from a false one. Its key is not kept.
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -subj "/CN=Tab2Local relay" \
    -keyout "$work/ca.key" -out "$work/relay-ca.crt"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$relay" -keyout "$work/frps.key" -out "$work/frps.csr"
  printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$relay" > "$work/ext"
  openssl x509 -req -in "$work/frps.csr" -CA "$work/relay-ca.crt" -CAkey "$work/ca.key" -CAcreateserial -days 3650 -extfile "$work/ext" -out "$work/frps.crt"

  cat > "$work/frps.toml" <<TOML
bindPort = 7000
vhostHTTPSPort = 443
auth.method = "token"
auth.token = "$token"
transport.tls.force = true
transport.tls.certFile = "/etc/frp/frps.crt"
transport.tls.keyFile = "/etc/frp/frps.key"
TOML
  cat > "$work/frpc.toml" <<TOML
serverAddr = "$relay"
serverPort = 7000
loginFailExit = false
auth.method = "token"
auth.token = "$token"
# Without this, frpc would not check who answers.
transport.tls.trustedCaFile = "relay-ca.crt"
# "frpc reload" needs this. It only listens on your computer.
webServer.addr = "127.0.0.1"
webServer.port = 7400
webServer.user = "frpc"
webServer.password = "$(openssl rand -hex 16)"

[[proxies]]
name = "tab2local"
type = "https"
customDomains = ["$public"]
[proxies.plugin]
type = "https2http"
localAddr = "127.0.0.1:8765"
crtPath = "certificates/$public.crt"
keyPath = "certificates/$public.key"
TOML
  install -m 640 -o root -g frp "$work/frps.toml" "$work/frps.crt" "$work/frps.key" /etc/frp/
  install -d -m 700 -o "${SUDO_USER:-root}" "$out"
  install -m 600 -o "${SUDO_USER:-root}" "$work/frpc.toml" "$work/relay-ca.crt" "$out/"
fi

cat > /etc/systemd/system/frps.service <<'UNIT'
[Unit]
Description=Relay for Tab2Local
After=network-online.target
Wants=network-online.target

[Service]
User=frp
ExecStart=/usr/local/bin/frps -c /etc/frp/frps.toml
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT

# Oracle's Ubuntu closes every port but 22 inside the machine too.
for port in 443 7000; do
  iptables -C INPUT -p tcp --dport $port -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport $port -j ACCEPT
done
if command -v netfilter-persistent >/dev/null; then netfilter-persistent save >/dev/null 2>&1; fi

systemctl daemon-reload
systemctl enable --quiet frps
systemctl restart frps
sleep 1
systemctl is-active --quiet frps || { journalctl -u frps -n 20 --no-pager; exit 1; }

echo "The relay is running. The files for your computer are in $out. They hold the relay's token, so keep them private."
