import { requireStaff } from "../../lib/auth";
import { PdfVerification } from "../../components/pdf-verification";

export const dynamic = "force-dynamic";

export default async function PdfVerificationPage() {
  const staff = await requireStaff();
  return <main id="main" lang="ru">
    <div className="page-heading"><div><p className="eyebrow brand-color">Сервис для сотрудников</p><h1>Проверка PDF</h1><p className="muted">Проверка подписи сертификатом SAQ QURYLYS и поиск точного экспорта в журнале.</p></div></div>
    <PdfVerification csrf={staff.csrf} />
  </main>;
}
