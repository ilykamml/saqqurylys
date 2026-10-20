import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Actor } from "@saq/domain";

export type ReportStampInput = {
  exportId: string;
  exportDate: string;
  report: { id: string; version: number; generatedAt: string } | null;
  authorName: string;
  authorRole: Actor["role"];
};

export type StampPlacement = { x: number; y: number; angle: number };

const stampSize = 31.16;
const esc = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

async function secret(): Promise<Buffer> {
  const configured = process.env.REPORT_STAMP_HMAC_SECRET;
  if (configured) {
    const key = Buffer.from(configured, "base64");
    if (key.length !== 32 || key.toString("base64") !== configured) throw new Error("REPORT_STAMP_HMAC_SECRET must be canonical base64 for exactly 32 bytes");
    return key;
  }
  const keyPath = resolve(process.env.STORAGE_DIR || "./storage", "private/report-stamp-hmac.key");
  const key = await readFile(keyPath);
  if (key.length !== 32) throw new Error("Report stamp HMAC key must contain exactly 32 raw bytes");
  return key;
}

export async function stampPlacement(input: ReportStampInput, rect: { x: number; y: number; width: number; height: number }): Promise<StampPlacement> {
  const { x: left, y: top, width, height } = rect;
  if (![left, top, width, height].every(Number.isFinite) || width < stampSize || height < stampSize) throw new Error("Stamp placement rectangle is smaller than the 31.16 mm stamp");
  const canonical = JSON.stringify([input.report?.id ?? null, input.report?.version ?? null, input.report?.generatedAt ?? null, input.exportDate, input.exportId]);
  const digest = createHmac("sha256", await secret()).update(canonical, "utf8").digest();
  const sample = (index: number) => Number(digest.readBigUInt64BE(index) >> 11n) / 9007199254740992;
  const ratio = Math.min(width, height) / stampSize;
  const maxAngle = Math.max(0, Math.min(30, Math.asin(Math.min(1, ratio / Math.SQRT2)) * 180 / Math.PI - 45));
  const angle = (2 * sample(16) - 1) * maxAngle;
  const extent = stampSize * (Math.cos(Math.abs(angle) * Math.PI / 180) + Math.sin(Math.abs(angle) * Math.PI / 180));
  const inset = (extent - stampSize) / 2;
  return { x: left + inset + (width - extent) * sample(0), y: top + inset + (height - extent) * sample(8), angle };
}

export async function reportStampSvg(input: ReportStampInput): Promise<string> {
  const [asset, font] = await Promise.all([
    readFile(resolve("apps/web/lib/report-stamp-template.svg"), "utf8"),
    readFile(resolve("apps/web/lib/report-stamp-font.ttf")),
  ]);
  const withoutBakedFields = asset.replace(/<path\b[^>]*\/>\s*<g\b[^>]*>\s*<use\b[^>]*href="#glyph-(\d+)-0"[^>]*\/>\s*<\/g>/g, (pair, id: string) => Number(id) < 58 ? "" : pair);
  if (withoutBakedFields === asset) throw new Error("Report stamp template glyph paths were not found");
  const role = input.authorRole === "admin" ? "Администратор" : "Аналитик";
  const personLine = `${role} ${input.authorName}`.toLocaleUpperCase("ru-RU");
  const exportDateTime = new Intl.DateTimeFormat("ru-RU", { timeZone: "Asia/Almaty", dateStyle: "short", timeStyle: "short" }).format(new Date(input.exportDate));
  const dateLine = input.report ? `${exportDateTime} - ВЕРСИЯ ОТЧЁТА ${input.report.version}` : `${exportDateTime} - БЕЗ СОХРАНЁННОЙ ВЕРСИИ ОТЧЁТА`;
  const fontFace = `<style>@font-face{font-family:"Liberation Sans Narrow";font-style:normal;font-weight:700;src:url(data:font/ttf;base64,${font.toString("base64")}) format("truetype");}</style>`;
  const dynamic = `<path id="stamp-name-arc" d="M 22.5729,69.4418 A 73,73 0 0 1 161.4271,69.4418" fill="none"/><path id="stamp-meta-arc" d="M 23.7797,129.8152 A 78,78 0 0 0 157.4163,134.4819" fill="none"/><text fill="rgb(22,77,59)" font-family="Liberation Sans Narrow" font-size="7.5" font-weight="700" textLength="183" lengthAdjust="spacingAndGlyphs"><textPath href="#stamp-name-arc" startOffset="50%" text-anchor="middle">${esc(personLine)}</textPath></text><text fill="rgb(22,77,59)" font-family="Liberation Sans Narrow" font-size="7.5" font-weight="700" textLength="160" lengthAdjust="spacingAndGlyphs"><textPath href="#stamp-meta-arc" startOffset="50%" text-anchor="middle">${esc(dateLine)}</textPath></text>`;
  return withoutBakedFields.replace("</svg>", `${fontFace}${dynamic}</svg>`);
}
