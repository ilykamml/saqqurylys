import { closeSync, fchmodSync, fsyncSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AccessError, initializeInternalStore, withInternalStore } from "../../../packages/db/src/internal-store";
import type { AccessRole, InvitationPurpose } from "../../../packages/db/src/internal-store";
import { webOrigins } from "../lib/host-policy";

const usage = `Доступ платформы (только локальный оператор):
  npm run auth -- init
  npm run auth -- migrate
  npm run auth -- bootstrap --id ACTOR_ID --name "Имя" --email EMAIL --output /private/invitation.txt
  npm run auth -- invite --id ACTOR_ID --name "Имя" --email EMAIL [--role analyst|admin] --output /private/invitation.txt
  npm run auth -- re-enrol --id ACTOR_ID --output /private/invitation.txt
  npm run auth -- add-key --id ACTOR_ID --origin APPROVED_ADMIN_ORIGIN --output /private/invitation.txt
Приглашение действует 24 часа. Файл создаётся с правами 0600 без перезаписи.
bootstrap разрешён только до первого пользователя; учётная запись появляется после WebAuthn.
re-enrol немедленно отзывает прежние ключи и сессии, сохраняет Actor.id и роль.
add-key выдаёт одноразовое приглашение действующему администратору без отзыва ключей и сессий.
Для отдельной developer identity используйте invite (по умолчанию analyst); обхода входа нет.
`;

function main(): void {
  const [command, ...args] = process.argv.slice(2);
  if (command === "--help" || command === "help") { process.stdout.write(usage); return; }
  if (command === "init" || command === "migrate") {
    if (args.length) throw new AccessError("Инициализация не принимает дополнительные аргументы");
    initializeInternalStore(undefined, { legacyAdminOrigin: webOrigins().admin.origin });
    process.stdout.write("Внутреннее хранилище доступа инициализировано/мигрировано; существующие пользователи и ключи сохранены.\n");
    return;
  }
  if (command !== "bootstrap" && command !== "invite" && command !== "re-enrol" && command !== "add-key") throw new AccessError(usage);
  const allowed: Readonly<Record<string, true>> = command === "add-key" ? { id: true, origin: true, output: true } : command === "re-enrol" ? { id: true, output: true } : command === "bootstrap" ? { id: true, name: true, email: true, output: true } : { id: true, name: true, email: true, role: true, output: true };
  const flags: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]?.replace(/^--/u, "");
    const value = args[index + 1];
    if (!args[index]?.startsWith("--") || !key || !Object.hasOwn(allowed, key) || key in flags || !value || value.startsWith("--")) throw new AccessError("Некорректные или повторные аргументы. Используйте auth -- help.");
    flags[key] = value;
  }
  if (!flags.id || !flags.output || (command !== "re-enrol" && command !== "add-key" && (!flags.name || !flags.email)) || (command === "add-key" && !flags.origin)) throw new AccessError("Явно задайте id, output, для нового пользователя name/email, для add-key — origin.");
  if (flags.role !== undefined && flags.role !== "admin" && flags.role !== "analyst") throw new AccessError("Роль должна быть analyst или admin");
  const origins = webOrigins();
  const enrollmentOrigin = command === "add-key" ? [origins.admin, ...(origins.additionalAdmins ?? [])].find(origin => origin.origin === flags.origin) : undefined;
  if (command === "add-key" && !enrollmentOrigin) throw new AccessError("Укажите точный разрешённый origin администратора");
  const output = resolve(flags.output);
  // Reserve the caller-selected file before issuing a secret; never overwrite a file or print the URL.
  const fd = openSync(output, "wx", 0o600);
  let invitationId: string | null = null;
  try {
    fchmodSync(fd, 0o600);
    const purpose: InvitationPurpose = command === "add-key" ? "additional-key" : command === "re-enrol" ? "re-enrolment" : command === "bootstrap" ? "bootstrap" : "signup";
    const issued = withInternalStore(store => store.createOperatorInvitation({ purpose, id: flags.id!, name: flags.name, email: flags.email, role: flags.role as AccessRole | undefined, origin: enrollmentOrigin?.origin }));
    invitationId = issued.invitation.id;
    const invitationURL = new URL("/invite", enrollmentOrigin ?? (issued.invitation.role === "admin" ? origins.admin : origins.public));
    invitationURL.hash = new URLSearchParams({ token: issued.token }).toString();
    writeFileSync(fd, `${invitationURL.href}\n`, "utf8");
    fsyncSync(fd);
  } catch (error) {
    let revokeFailed = false;
    if (invitationId) {
      try { withInternalStore(store => store.revokeInvitation(invitationId!, null)); }
      catch { revokeFailed = true; }
    }
    unlinkSync(output);
    if (revokeFailed) throw new AccessError("Ошибка записи файла и отзыва приглашения; требуется операторская проверка хранилища.");
    throw error;
  } finally { closeSync(fd); }
  process.stdout.write("Одноразовое приглашение записано в указанный файл 0600. Ссылка не выводится.\n");
}

try { main(); }
catch (error) {
  process.stderr.write(`${error instanceof AccessError ? error.message : "Операция доступа не выполнена. Проверьте инициализацию хранилища, права и путь выходного файла."}\n`);
  process.exitCode = 1;
}
