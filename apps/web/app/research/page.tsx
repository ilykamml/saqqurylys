import { headers } from "next/headers";
import { getRegions } from "@saq/db";
import { listResearchRequests } from "../../../../packages/db/src/research-requests";
import { ResearchIntake } from "../../components/research-intake";
import { requireStaff } from "../../lib/auth";
import { language, one, type SearchValues } from "../../lib/i18n";
import { isAdminHost, webOrigins } from "../../lib/host-policy";

export default async function ResearchPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff();
  const canManage = staff.role === "admin" && isAdminHost(await headers());
  const query = await searchParams;
  const lang = language(query.lang);
  const [regions, requests] = await Promise.all([getRegions(), listResearchRequests()]);
  const cities = regions.filter(region => region.kind === "city" && region.discoveryEnabled && region.schedulesEnabled)
    .map(region => ({ id: region.id, name: lang === "kz" ? region.nameKk : region.name }));
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <h1>{lang === "kz" ? "Тұрғын үй кешені туралы ақпарат жинау" : "Сбор информации о ЖК"}</h1>
    <ResearchIntake csrf={staff.csrf} initial={requests} cities={cities} lang={lang} initialRequestId={one(query.request)} canManage={canManage} managementOrigin={staff.role === "admin" && !canManage ? webOrigins().admin.origin : undefined} />
  </main>;
}
