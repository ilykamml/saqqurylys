import { WebAuthnError } from "@simplewebauthn/browser";
import type { StaffIdentity } from "../../lib/auth";

export type AccessIdentity = StaffIdentity;

export class AccessRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "AccessRequestError";
  }
}

export async function accessRequest<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin", cache: "no-store", signal,
    headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data: unknown;
  try { data = await response.json(); }
  catch { throw new AccessRequestError("Сервер вернул недоступный ответ. Повторите попытку.", response.status); }
  if (!response.ok) {
    const message = data && typeof data === "object" && "error" in data && typeof data.error === "string"
      ? data.error : "Не удалось выполнить запрос.";
    throw new AccessRequestError(message, response.status);
  }
  return data as T;
}

export function accessErrorMessage(error: unknown): string {
  if (error instanceof AccessRequestError) return error.message;
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "NotAllowedError")
    || error instanceof WebAuthnError && error.code === "ERROR_CEREMONY_ABORTED") {
    return "Операция отменена или время ожидания истекло. Можно попробовать ещё раз.";
  }
  if (cause instanceof Error && cause.name === "InvalidStateError") return "Этот ключ уже зарегистрирован. Используйте другой ключ доступа.";
  if (cause instanceof Error && cause.name === "SecurityError") return "Ключи доступа недоступны на этом адресе. Откройте настроенный защищённый адрес платформы.";
  if (error instanceof WebAuthnError) return "Не удалось использовать ключ доступа. Выберите другой доступный ключ или устройство и повторите попытку.";
  return "Не удалось связаться с сервером. Проверьте соединение и повторите попытку.";
}
