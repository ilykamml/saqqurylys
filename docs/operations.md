# Эксплуатация

Полный порядок установки и запуска локального закрытого демо, а также основные операции с доступом, обработчиками и данными.

## Локальное демо

Нужны Node.js 24+, npm, Docker Compose v2, Python 3 с `venv`, OpenSSL и браузер с WebAuthn/passkey. Выполняйте команды из корня репозитория. Используйте только отдельные локальные ресурсы демо.

### 1. Зависимости и конфигурация

```sh
npm ci
cp .env.example .env
python3 -m venv .eve/html-venv
.eve/html-venv/bin/python -m pip install -r packages/connectors/requirements.txt
python3 -m venv .eve/pdf-signature-venv
.eve/pdf-signature-venv/bin/python -m pip install -r packages/pdf-signature/requirements.txt
PLAYWRIGHT_BROWSERS_PATH="$PWD/.eve/browsers" npm exec -- playwright install chromium
```

Используйте одну и ту же абсолютную директорию `.eve/browsers` как `PLAYWRIGHT_BROWSERS_PATH`: команда установки и оба browser-зависимых процесса ниже запускаются из корня репозитория с этим значением.

Перед первым запуском создайте сертификат и ключ PDF-подписи. При значениях `STORAGE_DIR=./storage/demo` из шаблона выполните:

```sh
STORAGE_DIR=./storage/demo npm run pdf-signing:setup
```

Скрипт создаёт частный ключ, сертификат и HMAC-ключ с закрытыми правами. Это разовая настройка: он отказывается заменять уже существующие ключи. Если меняете `STORAGE_DIR` в `.env`, укажите здесь тот же путь. Python-подпись использует отдельное `.eve/pdf-signature-venv` с закреплённым `pyHanko`.

В `.env` оставьте `DEMO_MODE=true`. Замените `POSTGRES_PASSWORD` случайным значением и установите тот же пароль в `DATABASE_URL`. Используйте отдельные `COMPOSE_PROJECT_NAME`, `STORAGE_DIR` и `INTERNAL_DB_PATH` из шаблона; не подключайте рабочие адреса, каталоги или compose-проект. Если меняете `POSTGRES_PORT` или `REDIS_PORT`, обновите соответствующий URL в той же конфигурации. Порт `3300` и origins `APP_ORIGIN` и `ADMIN_ORIGIN` по умолчанию предназначены для локального запуска.

Для анализа укажите случайный `ANALYSIS_SERVICE_TOKEN` длиной не менее 32 символов. Шаблон уже задаёт модель и локальный адрес proxy; ставки в `ANALYSIS_INPUT_USD_PER_MILLION` и `ANALYSIS_OUTPUT_USD_PER_MILLION` задайте согласно используемому доступу. Нулевые значения в шаблоне предназначены для доступа по подписке, они не означают отсутствия платы за саму подписку. Секреты оставляйте в локальном `.env` или закрытых файлах.

### 2. База и полный учебный набор

```sh
npm run infra:up
SAQ_WAIT_FOR=database,redis npm exec -- tsx scripts/wait-for-services.ts --check
npm run db:migrate
npm run db:seed -- --demo
```

`db:seed -- --demo` загружает полный учебный набор, не только названия. SQL/Redis должны быть выделены этому демо.

### 3. Приглашение первому сотруднику

Задайте свои постоянные значения `ACTOR_ID`, `ACTOR_NAME` и `ACTOR_IDENTIFIER`; последнее — уникальный внутренний идентификатор, не обязательно адрес доставки почты. Путь приглашения укажите абсолютный, внутри закрытого каталога хранения, и используйте новый файл:

```sh
export ACTOR_ID='your-stable-actor-id'
export ACTOR_NAME='Your Name'
export ACTOR_IDENTIFIER='your-unique-identifier'
export INVITATION_FILE="$PWD/storage/demo-auth/owner-invitation.txt"
npm run auth -- init
npm run auth -- bootstrap --id "$ACTOR_ID" --name "$ACTOR_NAME" \
  --email "$ACTOR_IDENTIFIER" --output "$INVITATION_FILE"
```

`bootstrap` создаёт приглашение первому пользователю; оно действует 24 часа. Последующие приглашения создаёт администратор через управление доступом или `npm run auth -- invite`.

### 4. Настройка модели и запуск обработчиков

Автоматическая установка CLI proxy поддерживается на Linux x64. Установите proxy, войдите в Codex и соберите eve:

```sh
npm run proxy:setup
npm run proxy:login
npm run analysis:eve -- build
```

После входа запустите каждый процесс в отдельном терминале из корня репозитория:

```sh
npm run proxy:start
npm run analysis:eve -- start
npm run analysis -- worker
PLAYWRIGHT_BROWSERS_PATH="$PWD/.eve/browsers" npm run collector
PLAYWRIGHT_BROWSERS_PATH="$PWD/.eve/browsers" npm run dev -- --port 3300
```

Откройте приглашение из локального файла в браузере на `http://ozek.localhost:3300` и зарегистрируйте passkey. Затем войдите на `http://127.0.0.1:3300`. Эти два origin используют разные сессии. В демо исследования запускаются по явному запросу специалиста.

Пока proxy работает в отдельном терминале, проверьте модель из другого:

```sh
npm run proxy:status
```

Для SQL/Redis readiness-check используется команда из шага 2. После запуска proxy и eve можно проверить их доступность также командой `SAQ_WAIT_FOR=database,redis,analysis npm exec -- tsx scripts/wait-for-services.ts --check`. Настроенный executor можно запросить через `npm run analysis -- status`. Чтобы вручную обработать сохранённый материал, выполните `npm run analysis -- run material MATERIAL_ID`.

Разовый сбор источника запускается командой `npm run collector -- --once --source SOURCE_ID --region REGION_ID --limit 1`. Если ответ возвращает `nextCursor`, продолжайте выдачу с теми же параметрами и переданным явно курсором. Доступность и охват зависят от конкретного источника и его настройки.

## Остановка и сохранность данных

`npm run infra:stop` останавливает локальные PostgreSQL и Redis без удаления volumes. Для восстановления храните резервные копии базы, `STORAGE_DIR` и отдельного `INTERNAL_DB_PATH`. SQLite-хранилище доступа оставляйте в постоянном закрытом каталоге вне сменяемого релиза; резервную копию выполняйте с учётом WAL.

Операторские команды для существующей учётной записи: `npm run auth -- migrate`, `npm run auth -- re-enrol --id ACTOR_ID --output /private/invitation.txt`. `re-enrol` отзывает старые ключи и сессии. Чтобы добавить запасной ключ, используйте `npm run auth -- add-key` с origin, точно разрешённым конфигурацией, либо страницу passkeys. Не используйте `re-enrol` для обычного добавления ключа.

## Контейнеры

`compose.yaml` поднимает PostgreSQL и Redis. Полный прикладной стек задаётся `compose.app.yaml`; он рассчитан на конфигурацию конкретного окружения через `.env`. Для обычной остановки используйте `npm run infra:stop`, не удаляйте volumes.

## Проверки

`npm run typecheck`, `npm test` и `npm run build` — доступные команды репозитория. `npm test` запускает набор из `package.json`; интеграционные наборы с `SAQ_*_INTEGRATION` требуют отдельных переменных, сервисов и параметров, описанных в соответствующих тестах. Проверяйте результат конкретного сценария по его выводу.
