import { getRegions } from "@saq/db";
import { ResearchIntake } from "../../components/research-intake";
import { requireStaff } from "../../lib/auth";
import { language, type SearchValues } from "../../lib/i18n";

export default async function ResearchPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff();
  const query = await searchParams;
  const lang = language(query.lang);
  const regions = await getRegions();
  const cities = regions.filter(region => region.kind === "city" && region.discoveryEnabled && region.schedulesEnabled)
    .map(region => ({ id: region.id, name: lang === "kz" ? region.nameKk : region.name }));
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <h1>{lang === "kz" ? "Тұрғын үй кешені туралы ақпарат жинау" : "Сбор информации о ЖК"}</h1>
    <ResearchIntake csrf={staff.csrf} initial={[]} cities={cities} lang={lang} canManage={false} />
  </main>;
}
