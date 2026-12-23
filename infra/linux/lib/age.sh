# Install the static amd64 age binary only after digest verification.
install_age() (
  set -eu
  dst=/usr/local/lib/hosting-panel/age
  if echo "6626cb0c408c915ed7a0142e07a372407b7026acc851ae9850bdfed17f5707af  $dst" | sha256sum --check --status 2>/dev/null; then return; fi
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  cd "$tmp"
  curl -fsSL --proto '=https' --proto-redir '=https' --max-time 120 \
    https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz -o age.tar.gz
  echo '63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd  age.tar.gz' | sha256sum -c -
  tar -xzf age.tar.gz age/age
  install -D -m 0755 age/age "$dst"
)
