# Установка с нуля и эксплуатация

[← README](../README.md)

Этот путь рассчитан на **Ubuntu 24.04 LTS, Linux x64**: PostgreSQL и Redis работают в Docker, приложение и обработчики — в отдельных терминалах на хосте. Получится локальное закрытое демо с полным учебным набором, входом по passkey и подписанным PDF.

## Перед началом

- Нужны права `sudo`, интернет для загрузки зависимостей и современный браузер с поддержкой passkey: например, Chrome или Edge с настроенным системным хранилищем ключей либо аппаратным FIDO2-ключом. Браузер открывайте на той же машине, где работает локальное приложение.
- **Практический ориентир для разработки: 16 ГБ RAM, 4 CPU и 30 ГБ свободного диска.** Это запас, а не измеренный минимальный порог. В рабочем окружении разработки было около 12 ГБ RAM и 6 ГБ swap; при совместной работе процессов использовался и swap. Next.js, Chromium, обработка изображений и база конкурируют за память. Архив материалов со временем требует дополнительного места.
- Для просмотра учебных карточек и PDF новый вызов модели не нужен. Для анализа новых материалов нужен собственный разрешённый доступ к модели. Встроенный proxy использует вход в Codex; чужие cookies, приглашения и сессии не нужны.
- Используйте отдельные ресурсы демо. Не подключайте эти команды к рабочей базе, очереди или хранилищу.

## 1. Установить системные зависимости

Откройте терминал Ubuntu:

```sh
sudo apt-get update
sudo apt-get install -y git curl ca-certificates xz-utils nano openssl \
  python3 python3-venv python3-pip libarchive13t64 \
  poppler-utils tesseract-ocr tesseract-ocr-rus tesseract-ocr-kaz tesseract-ocr-eng
```

`python3-venv` нужен для изолированных Python-окружений, Poppler и Tesseract — для документов и OCR. Системные зависимости Chromium устанавливаются отдельным шагом после `npm ci`.

### Docker Engine и Compose v2

Если `docker version` и `docker compose version` уже работают, этот подраздел пропустите. Для чистой Ubuntu используется [официальный apt-репозиторий Docker](https://docs.docker.com/engine/install/ubuntu/), без запуска скачанного установочного скрипта:

```sh
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null <<'EOF'
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: noble
Components: stable
Architectures: amd64
Signed-By: /etc/apt/keyrings/docker.asc
EOF

sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io \
  docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
```

Членство в группе `docker` даёт полномочия уровня root. **Выйдите из сеанса Ubuntu и войдите снова**, затем откройте новый терминал. Проверьте:

```sh
docker version
docker compose version
docker run --rm hello-world
```

Ожидается доступ к Docker Server, Compose v2 и сообщение `Hello from Docker!`. Если на машине уже есть другой Docker или Podman, не удаляйте его и его данные по этой инструкции: сначала согласуйте существующую установку с официальным руководством Docker.

### Node.js 24 и npm

Проверьте `node --version`. Если установлен Node.js 24 и работает `npm --version`, переходите к клонированию. Ниже — установка **24.22.0**, закреплённой в зависимостях проекта, из официального бинарного архива Node.js для Linux x64. npm входит в комплект.

```sh
mkdir -p "$HOME/Downloads/saq-setup" "$HOME/.local/opt"
cd "$HOME/Downloads/saq-setup"
curl -fLO https://nodejs.org/dist/v24.22.0/node-v24.22.0-linux-x64.tar.xz
printf '%s  %s\n' \
  'cc2f601cee82d9a5a233302fe307abc600727035fd7d2c3a3571755989e95008' \
  'node-v24.22.0-linux-x64.tar.xz' | sha256sum -c -
```

Ожидается `node-v24.22.0-linux-x64.tar.xz: OK`. Контрольная сумма опубликована в [SHASUMS256.txt](https://nodejs.org/dist/v24.22.0/SHASUMS256.txt). При несовпадении не распаковывайте архив.

```sh
tar -xJf node-v24.22.0-linux-x64.tar.xz -C "$HOME/.local/opt"
printf '%s\n' 'export PATH="$HOME/.local/opt/node-v24.22.0-linux-x64/bin:$PATH"' >> "$HOME/.profile"
export PATH="$HOME/.local/opt/node-v24.22.0-linux-x64/bin:$PATH"
node --version
npm --version
python3 --version
```

Первый вывод должен быть `v24.22.0`. Для последующих терминалов путь уже сохранён в `~/.profile`; при необходимости выполните `. "$HOME/.profile"`. Старый Node из пакетов Ubuntu не должен оказаться первым в `PATH`.

## 2. Скачать проект и перейти в его каталог

```sh
cd "$HOME"
git clone https://github.com/ilykamml/saqqurylys.git
cd "$HOME/saqqurylys"
npm ci
cp .env.example .env
chmod 600 .env
```

Все дальнейшие команды выполняются из **`$HOME/saqqurylys`**. Если GitHub сообщает `Repository not found` для закрытого репозитория, запросите доступ у владельца и войдите в свою учётную запись GitHub разрешённым способом. Не вставляйте токен в URL клонирования, README или сообщения.

`npm ci` устанавливает версии из `package-lock.json`. `.env.example` — шаблон, `.env` — ваша локальная закрытая конфигурация. Если вы настраиваете уже существующую копию, не копируйте шаблон поверх заполненного `.env`.

## 3. Заполнить `.env`

Сгенерируйте **два разных** секрета в своём терминале:

```sh
openssl rand -hex 24
openssl rand -hex 32
```

Первая строка — пароль PostgreSQL, вторая — внутренний токен анализа. Это случайные hex-строки: они не содержат специальных символов URL. Не используйте пароль из примера и не публикуйте полученные значения.

Откройте файл:

```sh
nano .env
```

В nano сохранение — `Ctrl+O`, затем `Enter`; выход — `Ctrl+X`.

| Параметр | Что установить |
| --- | --- |
| `COMPOSE_PROJECT_NAME` | Оставить `saq-demo-local`: отдельные Docker volumes демо |
| `POSTGRES_PASSWORD` | Первый сгенерированный hex-секрет |
| `DATABASE_URL` | `postgresql://saq:ВАШ_HEX_ПАРОЛЬ@127.0.0.1:55432/saq` — тот же пароль, без буквального текста `ВАШ_HEX_ПАРОЛЬ` |
| `POSTGRES_PORT` | `55432`; при смене поменять также порт в `DATABASE_URL` |
| `REDIS_PORT` / `REDIS_URL` | `56379` / `redis://127.0.0.1:56379`; менять согласованно |
| `DEMO_MODE` | `true` |
| `STORAGE_DIR` | `./storage/demo` |
| `INTERNAL_DB_PATH` | `./storage/demo-auth/internal.sqlite` |
| `APP_ORIGIN` | `http://127.0.0.1:3300` |
| `ADMIN_ORIGIN` | `http://ozek.localhost:3300` |
| `ANALYSIS_SERVICE_TOKEN` | Второй сгенерированный hex-секрет, 64 символа |
| `ANALYSIS_MODEL` | По шаблону `gpt-6-luna`; модель должна быть доступна в вашем подключении |
| `ANALYSIS_BASE_URL` | `http://127.0.0.1:8317/v1` для встроенного proxy |
| `ANALYSIS_API_KEY_FILE` | `.eve/codex-proxy/client-key`; файл создаст `proxy:setup` |
| `ANALYSIS_EVE_URL` | `http://127.0.0.1:3002` |

Если используете собственный пароль с `@`, `:`, `/`, `#` или другими специальными символами, в `DATABASE_URL` нужен URL-encoded пароль, а в `POSTGRES_PASSWORD` — исходный. Для этой инструкции проще оставить сгенерированный hex.

Приложение читает `.env` штатными скриптами; **не нужно** выполнять `source .env`. Секрет `ANALYSIS_SERVICE_TOKEN` защищает связь worker с eve, а не заменяет авторизацию в модели. `ANALYSIS_API_KEY` для встроенного proxy оставьте пустым: его локальный клиентский ключ создаётся отдельно.

Нулевые значения `ANALYSIS_INPUT_USD_PER_MILLION` и `ANALYSIS_OUTPUT_USD_PER_MILLION` предназначены для подписочного доступа. Они не означают бесплатность подписки. Для другого подключения задайте свои ставки и параметры в соответствии с разрешённым доступом.

## 4. Подготовить HTML, изображения, Chromium и PDF-подпись

```sh
cd "$HOME/saqqurylys"
python3 -m venv .eve/html-venv
.eve/html-venv/bin/python -m pip install -r packages/connectors/requirements.txt
python3 -m venv .eve/images-venv
.eve/images-venv/bin/python -m pip install -r packages/images/requirements.txt
python3 -m venv .eve/pdf-signature-venv
.eve/pdf-signature-venv/bin/python -m pip install -r packages/pdf-signature/requirements.txt

PLAYWRIGHT_BROWSERS_PATH="$PWD/.eve/browsers" npm exec -- playwright install chromium
npm exec -- playwright install-deps chromium
STORAGE_DIR=./storage/demo npm run pdf-signing:setup
```

- Все три Python-окружения нужны: получение HTML, обработка изображений и подпись используют свои закреплённые requirements.
- `playwright install` загружает Chromium, а `install-deps` устанавливает его системные библиотеки **на хосте** и может запросить `sudo`. Одного скачанного браузера недостаточно: в частности, отсутствие `libatk` мешает экспорту PDF.
- Установка Chromium, web и collector должны использовать **один абсолютный `PLAYWRIGHT_BROWSERS_PATH`**. В командах ниже он задаётся явно из корня проекта.
- `pdf-signing:setup` — **разовая операция**. Она создаёт частный ключ, сертификат и HMAC-ключ штампа в постоянном `STORAGE_DIR`. Скрипт отказывается заменять существующие ключи: не удаляйте их ради повторного запуска. При другом `STORAGE_DIR` укажите здесь тот же путь, что в `.env`.

## 5. Поднять базу и загрузить полный учебный набор

```sh
cd "$HOME/saqqurylys"
npm run infra:up
SAQ_WAIT_FOR=database,redis npm exec -- tsx scripts/wait-for-services.ts --check
npm run db:migrate
npm run db:seed -- --demo
```

`infra:up` собирает PostgreSQL с нужными расширениями и запускает его вместе с Redis. Порты привязаны к `127.0.0.1`. Readiness-check должен завершиться без ошибки; затем миграции создадут схему, а seed запишет **полный** набор: объекты, материалы, сохранённые разборы, оценки и историю. `--demo-names-only` для первого запуска не подходит.

Секрет PostgreSQL применяется при создании volume. Если база уже существовала с другим паролем, простое изменение `.env` не меняет её пароль. Не удаляйте volumes с данными для устранения этой ошибки; согласуйте конфигурацию с существующей базой.

## 6. Создать приглашение первому администратору

До запуска web инициализируйте хранилище доступа. В следующем блоке замените имя и email своими данными; `ACTOR_ID` — ваш постоянный внутренний ID. Email должен иметь корректный формат, хотя письмо автоматически не отправляется.

```sh
cd "$HOME/saqqurylys"
install -d -m 700 storage/demo-auth
export ACTOR_ID='local-owner'
export ACTOR_NAME='Ваше имя'
export ACTOR_EMAIL='your-name@example.com'
export INVITATION_FILE="$PWD/storage/demo-auth/owner-invitation.txt"

npm run auth -- init
npm run auth -- bootstrap --id "$ACTOR_ID" --name "$ACTOR_NAME" \
  --email "$ACTOR_EMAIL" --output "$INVITATION_FILE"
```

`bootstrap` разрешён только до первого пользователя. Он создаёт одноразовое приглашение на **24 часа**, а учётная запись появляется после браузерной регистрации passkey. Файл записывается с правами `0600` без перезаписи. Пока web не запущен, ссылку открывать рано.

## 7. Настроить собственный доступ к модели

Для просмотра готового набора и PDF достаточно web, базы и хранилища. Для нового сбора с анализом подготовьте весь стек. Встроенная установка CLI proxy поддерживает Linux x64 и проверяет закреплённую контрольную сумму архива:

```sh
cd "$HOME/saqqurylys"
npm run proxy:setup
npm run proxy:login
npm run analysis:eve -- build
```

`proxy:login` покажет адрес и одноразовый код входа. Откройте указанный адрес в своём браузере, войдите в **свою** учётную запись Codex с разрешённым доступом и подтвердите код. Код, закрытые файлы `.eve/codex-proxy/auth` и клиентский ключ не передавайте другим людям. Скрипт сохраняет уже существующую авторизацию.

## 8. Запустить процессы в отдельных терминалах

Откройте пять терминалов. Каждый блок запускает долгоживущий процесс и остаётся работающим; не вводите все пять команд последовательно в одном окне. Если Node из пользовательского каталога ещё не виден, сначала выполните `. "$HOME/.profile"`.

**Терминал 1 — proxy модели:**

```sh
cd "$HOME/saqqurylys"
npm run proxy:start
```

**Терминал 2 — сервис анализа eve:**

```sh
cd "$HOME/saqqurylys"
npm run analysis:eve -- start
```

**Терминал 3 — worker анализа:**

```sh
cd "$HOME/saqqurylys"
npm run analysis -- worker
```

**Терминал 4 — сборщик:**

```sh
cd "$HOME/saqqurylys"
PLAYWRIGHT_BROWSERS_PATH="$PWD/.eve/browsers" npm run collector
```

**Терминал 5 — веб-приложение:**

```sh
cd "$HOME/saqqurylys"
PLAYWRIGHT_BROWSERS_PATH="$PWD/.eve/browsers" npm run dev -- --port 3300
```

В отдельном шестом терминале проверьте готовность:

```sh
cd "$HOME/saqqurylys"
npm run proxy:status
SAQ_WAIT_FOR=database,redis,analysis npm exec -- tsx scripts/wait-for-services.ts --check
npm run analysis -- status
```

В proxy ожидается `state: available` для настроенной модели. Если модель не предоставляется вашей учётной записи, выберите доступную модель в `.env` и перезапустите процессы анализа; наличие строки в примере не даёт права доступа к модели. Команда `analysis -- status` показывает конфигурацию исполнителя, не запускает обработку нового материала.

Веб-приложение должно сообщить о готовности на порту `3300`. Если порт занят, сначала освободите его для локального демо: простая смена только web-порта без обновления origins нарушит регистрацию passkey.

## 9. Принять приглашение и войти

### Администратор

1. На своей машине откройте локальный закрытый файл приглашения:

   ```sh
   nano "$HOME/saqqurylys/storage/demo-auth/owner-invitation.txt"
   ```

2. Скопируйте ссылку целиком в адресную строку браузера. Не пересылайте её в чат и не снимайте скриншот адресной строки. Ссылка ведёт на **`http://ozek.localhost:3300`**, административный origin.
3. На странице «Принять приглашение» назовите свой ключ и нажмите **«Создать ключ доступа»**. Подтвердите создание passkey средствами ОС или аппаратного ключа. Это обычная WebAuthn-регистрация, а не пароль.
4. Откройте [управление доступом](http://ozek.localhost:3300/admin/access) на том же origin. Для повторного входа используйте «Войти с ключом доступа».
5. После успешного принятия приглашение одноразовое. Удалите только использованный файл `owner-invitation.txt`, не базу доступа и не постоянные ключи PDF.

### Рабочий каталог аналитика

У административного и рабочего origin **разные сессии и разные WebAuthn RP**. Passkey для `ozek.localhost` нельзя просто предъявить на `127.0.0.1`.

Для рабочего доступа администратор создаёт приглашение сотруднику с ролью **аналитик** на странице управления доступом. Если вы разворачиваете личное локальное демо, можно завести свою отдельную рабочую учётную запись через тот же штатный механизм: укажите отдельный уникальный email или свой почтовый alias, не уже занятый адрес администратора. Письмо автоматически не отправляется, приглашение передаётся ссылкой. Откройте выданную ссылку: для аналитика она ведёт на **`http://127.0.0.1:3300`**. Зарегистрируйте passkey для этого origin, затем откройте [каталог](http://127.0.0.1:3300/).

Ожидаемый результат: в Оскемене видны учебные карточки, в том числе Арлы — 10, Бүркіт — 70, Самал — 35. В полном наборе 8 объектов; один учебный объект расположен в другом регионе. Вымышленные данные помечены. Откройте карточку, материал и PDF; затем проверьте исходный файл на странице «Проверка PDF».

**Не заменяйте `127.0.0.1` на `localhost` и не меняйте hostname ссылки приглашения.** Для удалённого сервера нужны заранее согласованные HTTPS-origins и соответствующие passkeys; локальный адрес из этой инструкции не является инструкцией публичного развёртывания.

## Если что-то не запускается

| Симптом | Что проверить |
| --- | --- |
| `node` старее 24 или не найден | `node --version`, затем `. "$HOME/.profile"`; команды должны использовать установленный Node 24 |
| `docker compose` не найден | Установлен `docker-compose-plugin`, а не старый отдельный `docker-compose` |
| Нет доступа к Docker socket | Повторный вход в сеанс после добавления в группу `docker`; сам Docker запущен |
| Readiness-check базы/Redis завершился ошибкой | `docker compose ps`, порты и согласованность URL в `.env`; пароль существующего volume не меняется редактированием файла |
| `needs_configuration` у proxy | Выполнены `proxy:setup`, `proxy:login`, запущен `proxy:start`; модель доступна вашему подключению |
| PDF не экспортируется, Chromium не найден | Один абсолютный `PLAYWRIGHT_BROWSERS_PATH` при install, web и collector |
| Ошибка отсутствующей библиотеки Chromium | `npm exec -- playwright install-deps chromium` выполнена на хосте; затем перезапустите web |
| Ошибка Python-зависимости | Созданы все три venv и установлены соответствующие закреплённые requirements |
| Не открывается приглашение или не принимается passkey | Приглашение не использовано и не истекло, открыт точный origin, браузер и устройство поддерживают passkey |
| Нет оценок в демо | Выполнен полный `npm run db:seed -- --demo`, а не загрузка одних названий; web использует ту же `.env` и базу |

## Остановка и сохранность данных

Остановите приложения через `Ctrl+C` в их терминалах, затем:

```sh
cd "$HOME/saqqurylys"
npm run infra:stop
```

Команда останавливает PostgreSQL и Redis **без удаления volumes**. Для повторного запуска используйте `npm run infra:up` и запустите приложения; не создавайте заново ключи и не повторяйте bootstrap для существующего владельца.

Для восстановления храните резервные копии PostgreSQL, `STORAGE_DIR` и отдельного `INTERNAL_DB_PATH`. В `STORAGE_DIR` находятся оригиналы и постоянные ключи PDF. SQLite-хранилище доступа должно находиться вне сменяемых релизов; резервную копию делайте с учётом WAL. Ни один из этих закрытых файлов не должен попадать в Git.

## Доступ сотрудников и служебные операции

Последующие приглашения создаёт администратор через интерфейс либо уполномоченный оператор через `npm run auth -- invite`. CLI всегда требует новый абсолютный `--output` в существующем закрытом каталоге. Справка и параметры: [apps/web/scripts/auth.ts](../apps/web/scripts/auth.ts).

- `npm run auth -- migrate` обновляет существующее хранилище доступа.
- `npm run auth -- re-enrol --id ACTOR_ID --output /private/invitation.txt` немедленно отзывает прежние ключи и сессии, затем выдаёт приглашение для повторной регистрации. Это восстановление доступа, а не обычное добавление запасного ключа.
- Для запасного ключа используйте страницу passkeys либо `npm run auth -- add-key` с точным разрешённым административным origin.
- `npm run analysis -- run material MATERIAL_ID` вручную запускает анализ сохранённого материала и использует настроенную модель.
- `npm run collector -- --once --source SOURCE_ID --region REGION_ID --limit 1` запускает разовый сбор источника. Если результат вернул `nextCursor`, продолжайте с явно переданным курсором и теми же параметрами. Покрытие зависит от источника и его настройки.

## Перенос локального релиза на сервер

Используйте этот путь только для отдельно одобренного переноса закоммиченного локального релиза без публикации в GitHub. Он запускается напрямую от root и использует те же ограничения сборки, проверки кандидата, постоянную конфигурацию, подпись и переключение, что и обычное обновление. Web API и `sudoers` этот путь не меняет.

Создайте архив только из точного commit SHA через `git archive`; незакоммиченные и игнорируемые файлы в него не входят. Вычислите SHA-256 архива и подготовьте соседний манифест ровно из двух строк:

```text
commit_sha=<40-character-lowercase-commit-sha>
archive_sha256=<64-character-lowercase-archive-sha256>
```

Имена файлов должны быть `local-<commit-sha>-<archive-sha256>.tar` и такое же имя с суффиксом `.manifest`. Скопируйте оба файла в `/var/lib/saq-demo-deploy-local` через `install -o root -g root -m 0600`; helper создаёт и проверяет этот каталог с режимом `0700`. Не передавайте `.env`, ключи, локальные базы/хранилища, `.omp` или каталоги зависимостей. Helper сверяет digest и `commit_sha` манифеста с Git commit в глобальном PAX-поле `comment` архива, отвергает небезопасные/ссылочные записи tar и содержащие секреты или runtime state пути. Эта проверка согласованности не является криптографической подписью архива. Если в текущем релизе есть существующий `.agent-private/resident-bot.env`, helper копирует его в новый релиз только как регулярный файл с режимом `0600`; значение не выводится и не включается в архив.

Перед передачей нового архива оператор может проверить манифест и содержимое без сборки или переключения:

```sh
sudo /usr/local/sbin/saq-demo-deploy local-artifact-check \
  /var/lib/saq-demo-deploy-local/local-<commit-sha>-<archive-sha256>.tar \
  /var/lib/saq-demo-deploy-local/local-<commit-sha>-<archive-sha256>.tar.manifest
```


После отдельного разрешения оператора выполните:

```sh
sudo /usr/local/sbin/saq-demo-deploy local-artifact \
  /var/lib/saq-demo-deploy-local/local-<commit-sha>-<archive-sha256>.tar \
  /var/lib/saq-demo-deploy-local/local-<commit-sha>-<archive-sha256>.tar.manifest
```

Релиз проходит обычные проверки и bounded build до переключения; runtime останавливается только на этапе cutover. `REVISION` содержит исходный commit SHA, а `RELEASE_SOURCE` отличает локальный источник по commit и digest; GitHub `main`-проверка обычного updater этим не ослабляется. После успешной активации receipt находится в `/opt/saq-demo/state/local-artifact-receipt` и указывает build, предыдущий релиз и каталог экспортов PDF (`STORAGE_DIR/private/pdf-exports/store`). Не удаляйте receipt и PDF до получения нужных файлов. Откат остаётся явной командой после проверки: `sudo /usr/local/sbin/saq-demo-deploy rollback`.

## Контейнеры

`compose.yaml` поднимает PostgreSQL и Redis. Полный прикладной стек описан в `compose.app.yaml` и требует конфигурации конкретного окружения через `.env`, постоянных ключей и хранилищ. Для остановки без потери данных используйте `npm run infra:stop`, не удаляйте volumes.
Ограничения памяти PostgreSQL задаются конфигурацией конкретного сервера, а не `compose.yaml` репозитория. Пример ограниченной конфигурации для сервера с 4 ГБ памяти: `mem_limit: 640m`, `memswap_limit: 640m`, `shared_buffers=64MB`, `max_connections=30`, `work_mem=2MB`, `maintenance_work_mem=32MB`. Это начальные параметры для проверки под рабочей нагрузкой, а не гарантия достаточности памяти. Одинаковые лимиты памяти и памяти со swap запрещают контейнеру расширять потребление за счёт swap. `packages/db/src/client.ts` ограничивает каждый процесс приложения восемью подключениями; число одновременно выполняемых разборов не равно числу подключений к базе. При нехватке памяти проверяйте журнал ядра и фактическую нагрузку; не увеличивайте одновременно общий лимит, буферы и память операций без измерений. При повторном создании контейнера сохраняйте его постоянный том, учётные данные и остальные настройки.


## Проверки

```sh
npm run typecheck
npm test
npm run build
```

Это команды репозитория для подготовленного окружения, а не заявление о выполнении всех проверок. Интеграционные наборы с `SAQ_*_INTEGRATION` требуют отдельных переменных, сервисов и параметров из соответствующих тестов. Без флагов часть сценариев пропускается. Результаты конкретных проверок и состояние источников — в [FUNCTIONALITY.md](../FUNCTIONALITY.md).
