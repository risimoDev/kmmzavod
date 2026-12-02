#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"
export LC_ALL=C

apply=false
deep=false
legacy_latest=false
for option in "$@"; do
  case "$option" in
    --apply) apply=true ;;
    --deep) deep=true ;;
    --legacy-latest) legacy_latest=true ;;
    -h|--help)
      cat <<'HELP'
sudo bash scripts/vps-disk.sh                    # Отчёт без удаления
sudo bash scripts/vps-disk.sh --deep             # Также поиск крупных файлов на /
sudo bash scripts/vps-disk.sh --legacy-latest    # Добавить старые :latest в предварительный список
sudo bash scripts/vps-disk.sh --apply            # Показать план и запросить подтверждение
--legacy-latest можно сочетать с --apply.
HELP
      exit 0 ;;
    *) printf 'Неизвестный параметр %s\n' "$option" >&2; exit 2 ;;
  esac
done

heading() { printf '\n=== %s ===\n' "$1"; }
warn() { printf '%s\n' "$*" >&2; }

disk_space() {
  local paths=(/ "$root")
  [[ ! -d /var/lib/containerd ]] || paths+=(/var/lib/containerd)
  [[ -z "${docker_root:-}" || ! -d "$docker_root" ]] || paths+=("$docker_root")
  df -hP -- "${paths[@]}"
  df -iP -- "${paths[@]}"
}

directory_sizes() {
  local folder=$1
  [[ -d "$folder" ]] || return 0
  printf '\n--- %s ---\n' "$folder"
  if ! timeout 60s du -xhd1 -- "$folder" | sort -hr | sed -n '1,25p'; then
    warn "Замер $folder неполный. Проверьте права или повторите для нужного подкаталога."
  fi
}

local_docker() {
  local context endpoint
  context=$(docker context show) || return 1
  endpoint=$(docker context inspect "$context" --format '{{(index .Endpoints "docker").Host}}') || return 1
  [[ "$endpoint" == unix://* && "${DOCKER_HOST:-unix://}" == unix://* ]]
}

image_candidates() {
  local current previous head containers used images repository tag id
  if [[ ! -s .deploy-release.current || ! -s .deploy-release.previous ]]; then
    warn 'Нет двух маркеров релиза. Удаление тегов пропущено.'
    return 0
  fi
  current=$(<.deploy-release.current)
  previous=$(<.deploy-release.previous)
  head=$(git rev-parse --verify HEAD) || return 1
  if [[ ! "$current" =~ ^[a-f0-9]{40}$ || ! "$previous" =~ ^[a-f0-9]{40}$ || ! "$head" =~ ^[a-f0-9]{40}$ ]]; then
    warn 'Маркеры релиза не удалось проверить. Удаление тегов пропущено.'
    return 0
  fi
  warn "Защищённые теги: текущий $current, предыдущий $previous, HEAD $head."
  containers=$(docker ps -aq) || return 1
  used=''
  if [[ -n "$containers" ]]; then
    # Docker IDs are one hexadecimal value per line.
    local -a container_ids
    mapfile -t container_ids <<< "$containers"
    used=$(docker container inspect --format '{{.Image}}' "${container_ids[@]}") || return 1
  fi
  images=$(docker image ls --no-trunc --format '{{.Repository}} {{.Tag}} {{.ID}}') || return 1
  while read -r repository tag id; do
    [[ "$repository" =~ ^kmmzavod-(api|orchestrator|editor|video-processor|web)$ ]] || continue
    if [[ ! "$tag" =~ ^[a-f0-9]{40}$ ]]; then
      [[ "$tag" == latest ]] && $legacy_latest || continue
    fi
    [[ "$tag" != "$current" && "$tag" != "$previous" && "$tag" != "$head" ]] || continue
    [[ "${id#sha256:}" =~ ^[a-f0-9]{64}$ ]] || continue
    grep -Fxq -- "${id#sha256:}" <<< "${used//sha256:/}" && continue
    printf '%s:%s\n' "$repository" "$tag"
  done <<< "$images"
}

docker_report() {
  local ids
  heading 'Docker и BuildKit'
  docker version --format '{{.Server.Version}}' || true
  docker system df || true
  timeout 90s docker system df -v | awk '
    /^Images space usage:|^Local Volumes space usage:/ { show=1 }
    /^Containers space usage:|^Build cache usage:/ { show=0 }
    show
  ' || true
  docker buildx ls || true
  docker buildx du --builder default | tail -n 10 || true
  docker ps -a --size --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Size}}' || true
  docker volume ls || true
  ids=$(docker ps -aq) || return 1
  if [[ -n "$ids" ]]; then
    local -a container_ids
    mapfile -t container_ids <<< "$ids"
    heading 'Пути журналов, политика ротации и точки монтирования'
    docker container inspect --format '{{.Name}} {{.HostConfig.LogConfig.Type}} max-size={{index .HostConfig.LogConfig.Config "max-size"}} max-file={{index .HostConfig.LogConfig.Config "max-file"}} {{.LogPath}}{{range .Mounts}}{{printf "\n  %s %s -> %s" .Type .Source .Destination}}{{end}}' "${container_ids[@]}" || true
  fi
}

docker_available=false
if command -v docker >/dev/null && local_docker; then
  if docker_root=$(docker info --format '{{.DockerRootDir}}'); then docker_available=true; fi
fi

if ! $apply; then
  heading 'Файловые системы, inode и точки монтирования'
  disk_space
  df -hT
  findmnt --real -o TARGET,SOURCE,FSTYPE,OPTIONS || true
  lsblk -o NAME,SIZE,FSTYPE,FSAVAIL,MOUNTPOINTS || true
  heading 'Занятое место по каталогам'
  for folder in / /var /var/lib /var/log /var/cache /opt "$root" "$root/.git" \
                "$root/.deploy-backups" "$root/backups" /root /home /usr /tmp /var/tmp \
                "${docker_root:-/var/lib/docker}" "${docker_root:-/var/lib/docker}/volumes" \
                "${docker_root:-/var/lib/docker}/containers" /var/lib/containerd; do
    directory_sizes "$folder"
  done
  git count-objects -vH || true
  heading 'Systemd, пакетный кэш и удалённые открытые файлы'
  if command -v journalctl >/dev/null; then journalctl --disk-usage || true; fi
  if command -v lsof >/dev/null; then timeout 30s lsof -nP +L1 || true; else warn 'Для поиска открытых удалённых файлов нужен lsof.'; fi
  for folder in /var/cache/apt/archives /var/lib/apt/lists /var/lib/snapd/snaps /boot; do directory_sizes "$folder"; done
  if $deep; then
    heading 'Крупные файлы более 100 МиБ на корневой файловой системе'
    if ! timeout 180s find / -xdev -type f -size +100M -printf '%b\t%s\t%p\n' | sort -nr | sed -n '1,50p'; then
      warn 'Поиск неполный. Повторите find на нужной файловой системе.'
    fi
    printf 'Колонки: выделенные блоки по 512 байт, логический размер в байтах, путь.\n'
  fi
  if $docker_available; then
    docker_report
    heading 'Предварительные кандидаты на снятие тегов'
    image_candidates
  else
    warn 'Локальный Docker недоступен. Раздел Docker пропущен.'
  fi
  exit 0
fi

$docker_available || { warn 'Для очистки нужен работающий локальный Docker по Unix-сокету.'; exit 1; }
command -v flock >/dev/null || { warn 'Для общей блокировки нужен flock из util-linux.'; exit 1; }
# The deploy script takes the same lock for all release operations.
exec 9<>.deploy-disk.lock
flock -n 9 || { warn 'Уже идёт деплой или очистка.'; exit 1; }

heading 'План очистки'
disk_space
candidates=$(image_candidates)
printf '%s\n' "${candidates:-Нет подходящих тегов.}"
prune_options=()
if builder=$(docker buildx inspect default 2>/dev/null) && grep -Eq '^Driver:[[:space:]]+docker[[:space:]]*$' <<< "$builder"; then
  prune_help=$(docker buildx prune --help)
  if [[ "$prune_help" == *--max-used-space* ]]; then
    prune_options=(--max-used-space 8gb)
    printf 'Цель для кэша BuildKit, не разделяемого с образами: до 8 ГБ.\n'
    if [[ "$prune_help" == *--min-free-space* ]]; then
      prune_options+=(--min-free-space 10gb)
      printf 'При нехватке места BuildKit постарается довести свободное место до 10 ГБ.\n'
    fi
  else
    prune_options=(--filter until=24h)
    printf 'Локальный BuildKit: очищаются доступные записи старше 24 часов.\n'
  fi
else
  warn 'Docker builder default не подтверждён. Кэш пропущен.'
fi
if [[ -z "$candidates" && ${#prune_options[@]} -eq 0 ]]; then exit 0; fi
printf 'Тома, контейнеры, бэкапы и системные журналы сохраняются.\n'
read -r -p 'Выполнить этот план? [y/N] ' answer </dev/tty || exit 1
[[ "$answer" == [yY] ]] || exit 0

failed=0
if [[ -n "$candidates" ]]; then
  while IFS= read -r ref; do
    used=$(docker ps -aq --filter "ancestor=$ref") || { failed=1; continue; }
    if [[ -n "$used" ]]; then warn "$ref теперь используется, пропускаю."; continue; fi
    docker image rm --no-prune "$ref" || failed=1
  done <<< "$candidates"
fi
if ((${#prune_options[@]})); then
  docker buildx prune --builder default "${prune_options[@]}" --force || failed=1
fi
heading 'Место и состояние сервисов после очистки'
disk_space
docker system df || failed=1
docker compose -f docker-compose.yml ps || failed=1
exit "$failed"
