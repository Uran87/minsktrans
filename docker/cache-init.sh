#!/bin/sh
set -eu

# Том /var/cache/nginx может быть пустым при первом запуске: готовим
# каталоги кэша и временных файлов nginx с правами worker-процесса.
mkdir -p /var/cache/nginx
chown -R nginx:nginx /var/cache/nginx
