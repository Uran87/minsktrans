#!/bin/sh
set -eu

# Генерируем include для server-блока: доверяем X-Forwarded-For только
# адресам из TRUSTED_PROXY_CIDR (например, 172.23.0.1/32).
# Можно перечислить несколько CIDR через запятую. Пустое значение —
# заголовок X-Forwarded-For не используется вовсе.
OUT=/tmp/realip.inc
: > "$OUT"

CIDRS="${TRUSTED_PROXY_CIDR:-}"
if [ -z "$CIDRS" ]; then
  echo "# TRUSTED_PROXY_CIDR не задан: X-Forwarded-For не используется" > "$OUT"
  exit 0
fi

OLD_IFS=$IFS
IFS=','
COUNT=0

for raw in $CIDRS; do
  cidr=$(printf '%s' "$raw" | tr -d '[:space:]')
  [ -n "$cidr" ] || continue
  case "$cidr" in
    *[!0-9A-Fa-f:./]*)
      echo "Некорректный TRUSTED_PROXY_CIDR: $cidr" >&2
      exit 1
      ;;
  esac
  printf 'set_real_ip_from %s;\n' "$cidr" >> "$OUT"
  COUNT=$((COUNT + 1))
done

IFS=$OLD_IFS

if [ "$COUNT" -eq 0 ]; then
  echo "# TRUSTED_PROXY_CIDR пуст: X-Forwarded-For не используется" > "$OUT"
  exit 0
fi

cat >> "$OUT" <<'EOF'
real_ip_header X-Forwarded-For;
real_ip_recursive on;
EOF
