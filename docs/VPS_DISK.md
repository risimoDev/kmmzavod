# Проверка и очистка диска VPS

## Что показал предыдущий замер

Корневой раздел VPS имеет 59 ГБ. До очистки старых тегов Docker показывал 29,87 ГБ кэша сборки. Часть кэша и образов использует общие слои. После удаления пяти старых тегов `:latest` свободное место было 6,7 ГБ. Redis снова смог записать снимок, а API и оркестратор перешли в `healthy`.

| Категория | Что показал замер |
| --- | --- |
| Пользовательские медиа | Около 1,2 ГБ в MinIO. В `/app` двух проверенных контейнеров редактора и видеопроцессора медиаданных не обнаружено. |
| Образ редактора | Около 3,28 ГБ. В слоях видны Python-зависимости, системные пакеты и около 486 МБ модели Whisper. |
| Образ видеопроцессора | Около 2,32 ГБ. Крупные слои составляют Python-зависимости и системные пакеты. |
| API и оркестратор | Примерно по 1,41 ГБ в замере. Финальные стадии копируют `node_modules` из сборочной стадии. |
| Остальное | `/var/log` занимал около 1,2 ГБ, из них системный журнал около 800 МБ. Дампы деплоя занимали около 22 МБ. |

[Dockerfile редактора](../apps/editor/Dockerfile) · [Dockerfile видеопроцессора](../apps/video-processor/Dockerfile) · [Dockerfile API](../apps/api/Dockerfile) · [Dockerfile оркестратора](../apps/orchestrator/Dockerfile)

## Полный отчёт и штатная очистка

Запускайте из production-копии, куда уже доставлен новый скрипт. Отчёт по умолчанию ничего не удаляет. `--deep` дополнительно ищет крупные файлы на корневой файловой системе. При нехватке места оставьте вывод в терминале.

~~~bash
cd /opt/kmmzavod
sudo bash scripts/vps-disk.sh --deep
~~~

План очистки запрашивает подтверждение. Снимаются только неиспользуемые старые SHA-теги пяти сборочных сервисов проекта. Защищены текущий релиз, предыдущий релиз, HEAD и ID образов всех контейнеров. Если файлы релизов отсутствуют или не проходят проверку, теги пропускаются. BuildKit учитывает только кэш, не разделяемый с образами, когда применяет лимит 8 ГБ. Если поддерживается `--min-free-space`, скрипт дополнительно задаёт цель в 10 ГБ свободного места. На старых версиях Buildx очищается доступный кэш старше 24 часов. Фактически освобождённое место зависит от слоёв, которые Docker может удалить. Деплой и очистка одной копии используют общую блокировку.

~~~bash
sudo bash scripts/vps-disk.sh --apply
~~~

Если отдельно установлено, что старые теги `:latest` этих сервисов больше не нужны, добавьте `--legacy-latest`. Флаг доступен как в отчёте, так и при подтверждаемой очистке.

~~~bash
sudo bash scripts/vps-disk.sh --legacy-latest
sudo bash scripts/vps-disk.sh --apply --legacy-latest
~~~

[Скрипт](../scripts/vps-disk.sh) · [Очистка кэша BuildKit](https://docs.docker.com/reference/cli/docker/buildx/prune/)

## Команды ручной проверки

Ниже — команды, которые можно выполнить до доставки скрипта. Если каталог находится на отдельном разделе, отдельно запускайте `du -x` с его точки монтирования. `du -x /` показывает только корневую файловую систему.

### 1. Разделы, каталоги и inode

~~~bash
df -hT
df -i
lsblk -o NAME,SIZE,FSTYPE,FSAVAIL,MOUNTPOINTS
findmnt --real -o TARGET,SOURCE,FSTYPE,OPTIONS

sudo du -xhd1 / | sort -hr
for p in /var /var/lib /var/log /var/cache /opt /root /home /usr /tmp /var/tmp; do
  sudo du -xhd1 -- "$p" | sort -hr | head -n 25
done
sudo du --inodes -x -d1 /var/lib /opt | sort -nr | head -n 25
sudo timeout 180s find / -xdev -type f -size +100M -printf '%b\t%s\t%p\n' |
  sort -nr | head -n 50
sudo lsof -nP +L1
~~~

Поиск выдаёт выделенные блоки по 512 байт, логический размер и путь. Если `df` показывает существенно больше, чем `du`, проверьте открытые удалённые файлы через `lsof +L1`. Само удаление имени файла не освобождает его блоки до закрытия дескриптора. Сначала определите сервис по PID и решите, допустим ли его штатный перезапуск.

### 2. Docker, кэш и ссылки на образы

~~~bash
docker info --format 'DockerRootDir={{.DockerRootDir}} Driver={{.Driver}}'
docker system df
docker system df -v
docker buildx ls
docker buildx du --builder default
docker ps -a --size --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Size}}'
docker image ls --digests
docker volume ls
docker volume ls --filter dangling=true

cd /opt/kmmzavod
for marker in .deploy-release.current .deploy-release.previous; do
  if [ -s "$marker" ]; then printf '%s ' "$marker"; cat "$marker"; fi
done
git rev-parse HEAD
~~~

Результат `docker system df -v` может содержать аргументы запуска контейнеров. Для передачи отчёта используйте вывод скрипта или исключите колонку команды. Нулевое число ссылок на том означает только отсутствие контейнера сейчас. В томе всё ещё могут храниться нужные данные. Размеры Docker имеют общие слои, поэтому итог очистки измеряется через `df`.

### 3. Слои приложений, физические каталоги и журналы

~~~bash
docker_root=$(docker info --format '{{.DockerRootDir}}')
sudo du -xhd1 -- "$docker_root" "$docker_root/volumes"
sudo du -xhd1 -- /var/lib/containerd
sudo du -xhd1 -- "$docker_root/containers" | sort -hr | head -n 25
for id in $(docker ps -aq); do
  docker inspect --format '{{.Name}} {{.HostConfig.LogConfig.Type}} {{.LogPath}}{{range .Mounts}}{{printf "\n  %s %s -> %s" .Type .Source .Destination}}{{end}}' "$id"
done

cd /opt/kmmzavod
for svc in api orchestrator editor video-processor web; do
  cid=$(docker compose -f docker-compose.yml ps -q "$svc")
  [ -n "$cid" ] || continue
  image=$(docker inspect --format '{{.Image}}' "$cid") || continue
  printf '\n%s\n' "$svc"
  docker image history --format '{{.Size}} {{.ID}}' "$image"
done
git count-objects -vH
du -sh .git .deploy-backups backups 2>/dev/null
~~~

### 4. Системные журналы, кэши пакетов и временные файлы

~~~bash
sudo journalctl --disk-usage
sudo du -xhd1 /var/log /var/cache /var/lib/apt /tmp /var/tmp | sort -hr | head -n 40
sudo du -sh /var/cache/apt/archives /var/lib/apt/lists /var/lib/snapd/snaps /boot 2>/dev/null
command -v snap >/dev/null && snap list --all
sudo logrotate --debug /etc/logrotate.conf
~~~

| Что обнаружено | Действие после проверки |
| --- | --- |
| Большой кэш скачанных deb-пакетов | Если не идёт обновление ОС, можно выполнить `sudo apt-get clean`. |
| Большой systemd journal с ненужной историей | Если история уже собрана, `sudo journalctl --vacuum-size=300M` удалит старые архивные журналы. Активные журналы могут оставлять общий размер выше цели. |
| Большой контейнерный журнал | Сопоставьте ID с сервисом, проверьте ротацию и согласуйте его штатное пересоздание с лимитом журнала. |
| Старая сборка, удерживаемая остановленным контейнером | Сначала выясните, кому принадлежит контейнер и нужны ли его данные. Скрипт сохраняет такой образ. |
| Большой локальный бэкап, том или каталог MinIO | Сверьте политику хранения и резервные копии. Пользовательские объекты следует удалять через приложение или MinIO после сверки ссылок, без ручной правки каталога тома. |
| Большие временные файлы, системные пакеты или старые ядра | Определите владельца и запущенные службы. Системные пакеты обслуживаются своим пакетным менеджером. |

После очистки проверьте доступное место, статус контейнеров и API.

~~~bash
cd /opt/kmmzavod
df -h / /var/lib/containerd
docker compose -f docker-compose.yml ps
curl -fsS --max-time 5 http://127.0.0.1:3000/health
~~~

Если после освобождения места Redis остаётся `unhealthy`, проверьте состояние сохранения:

~~~bash
docker compose -f docker-compose.yml exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli INFO persistence | grep -E "^rdb_(bgsave_in_progress|last_bgsave_status):"'
~~~

Если результат показывает `rdb_last_bgsave_status:err` и `rdb_bgsave_in_progress:0`, запросите фоновое сохранение и снова проверьте состояние. Защиту Redis от записи после ошибки сохранения оставьте включённой. [Команда BGSAVE](https://redis.io/docs/latest/commands/bgsave/)

~~~bash
docker compose -f docker-compose.yml exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli BGSAVE'
~~~

## Частые релизы без пересборки медиа-сервисов

После очистки и проверки состояния сервисов используйте этот режим для изменений API, оркестратора и веб-панели. Он требует работающие контейнеры `editor` и `video-processor` текущего релиза, неизменные исходники этих сервисов, Compose и настройки Whisper. Скрипт проверяет условия перед переиспользованием.

~~~bash
cd /opt/kmmzavod
sudo bash scripts/deploy.sh --reuse-media-images
~~~

Два рабочих медиа-образа получают теги нового релиза без создания новых слоёв. Для остальных сервисов скрипт передаёт Buildx по одной цели из плана Compose. Поэтому зависимости запуска, указанные в Compose, не попадают в сборку. Миграции и переключение релиза выполняются после окончания сборки. При изменениях медиа-сервисов или Compose нужен обычный деплой с запасом диска. [Теги Docker](https://docs.docker.com/reference/cli/docker/image/tag/) · [План Compose](https://docs.docker.com/reference/cli/docker/compose/build/) · [Сборка целей Buildx](https://docs.docker.com/reference/cli/docker/buildx/bake/)

Для частых релизов запускайте очистку **между** деплоями по результатам замера. Размер кэша и свободные блоки — разные показатели. Если даже при умеренном кэше 59 ГБ не хватает на одновременное хранение двух релизов и сборку третьего, следующий способ сократить дисковую нагрузку — собирать образы вне VPS и доставлять готовые версии. [Политики сборочного кэша Docker](https://docs.docker.com/build/cache/garbage-collection/)
