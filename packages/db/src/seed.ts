import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRegions } from '../../domain/src/demo.js';
import { createSources } from '../../domain/src/sources.js';
import { closeDatabase } from './client.js';
import { demoState, mutateState } from './state.js';

export async function seed(options:{demo?:boolean;demoNamesOnly?:boolean}={}):Promise<void>{
  if (!options.demoNamesOnly) await mutateState(state=>{
    for(const region of createRegions())if(!state.regions.some(r=>r.id===region.id))state.regions.push(region);
    for (const source of createSources()) {
      const existing = state.sources.find(candidate => candidate.id === source.id);
      if (!existing) { state.sources.push(source); continue; }
      const { globalDiscovery: _obsoleteGlobalDiscovery, targetRequirements: _derivedTargetRequirements, ...configuration } = existing.config;
      Object.assign(existing, {
        name: source.name, adapterId: source.adapterId, baseUrl: source.baseUrl, transport: source.transport,
        authorization: source.authorization, enabled: source.enabled, discoveryEnabled: source.discoveryEnabled, rights: source.rights,
        config: { ...source.config, ...configuration, ...(source.config.searchable === false ? { searchable: false } : {}) },
        coverage: source.coverage.map(defaultCoverage => {
          const configured = existing.coverage.find(coverage => coverage.regionId === defaultCoverage.regionId);
          if (!configured) return defaultCoverage;
          const { typeName: configuredType, ...externalIds } = configured.externalIds;
          return { ...configured, ...defaultCoverage, externalIds: { ...defaultCoverage.externalIds, ...externalIds,
            ...(configuredType && configuredType !== 'egkn:uk_05_085' ? { typeName: configuredType } : {}) } };
        }).concat(existing.coverage.filter(coverage => !source.coverage.some(item => item.regionId === coverage.regionId))),
      });
    }
  },{dataset:'production',forceDatabase:true});
  if(options.demo || options.demoNamesOnly){
    await mutateState(state=>{
      const fixtures=demoState();
      if (!options.demoNamesOnly) {
        for(const key of ['companies','projects','materials','records','sourceVersions','signals','reportArchive','jobs','audit','identityQueue'] as const){
          const existing=new Set(state[key].map(item=>item.id));
          (state[key] as {id:string}[]).push(...fixtures[key].filter(item=>!existing.has(item.id)));
        }
      }
      // Refresh only canonical fictional display labels, never collected projects or saved evidence.
      const projectsById = new Map(fixtures.projects.map(project => [project.id, project]));
      const entitiesById = new Map(fixtures.companies.flatMap(company => company.legalEntities).map(entity => [entity.id, entity]));
      const refreshProjectName = (project: typeof state.projects[number] | typeof state.companies[number]['projects'][number]) => {
        const fixture = projectsById.get(project.id);
        if (!fixture || project.dataset !== 'demo' || !project.synthetic) return;
        project.name = fixture.name;
        project.formerNames = fixture.formerNames;
        project.companyName = fixture.companyName;
        for (const participant of 'participants' in project ? project.participants : []) {
          const entity = entitiesById.get(participant.legalEntityId);
          if (entity) participant.legalEntityName = entity.name;
        }
      };
      for (const project of state.projects) refreshProjectName(project);
      for (const company of state.companies) {
        const fixture = fixtures.companies.find(candidate => candidate.id === company.id);
        if (!fixture || company.dataset !== 'demo' || !company.synthetic) continue;
        company.name = fixture.name;
        company.formerNames = fixture.formerNames;
        for (const entity of company.legalEntities) {
          const canonical = entitiesById.get(entity.id);
          if (canonical) { entity.name = canonical.name; entity.formerNames = canonical.formerNames; }
        }
        for (const project of company.projects) refreshProjectName(project);
      }
      for (const signal of state.signals) {
        const project = projectsById.get(signal.projectId);
        if (project && signal.synthetic) signal.projectName = project.name;
      }
    },{dataset:'demo',forceDatabase:true});
  }
  console.info(options.demoNamesOnly?'Обновлены только названия существующих вымышленных демообъектов и компаний; материалы и история сохранены.':options.demo?'Справочники и изолированный учебный набор записаны в PostgreSQL. Производственные чтения не включают demo.':'Справочники регионов и адаптеров записаны в PostgreSQL. Реальные объекты создаются автоматическим сбором.');
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2);
  if(args.some(arg=>!['--demo','--demo-names-only'].includes(arg)) || args.includes('--demo') && args.includes('--demo-names-only')){console.error('Параметры: --demo для полного изолированного набора PostgreSQL или --demo-names-only только для названий существующих демообъектов; JSON --demo-file удалён');process.exitCode=1;}
  else seed({demo:args.includes('--demo'),demoNamesOnly:args.includes('--demo-names-only')}).catch(error=>{console.error(error instanceof Error?error.message:error);process.exitCode=1;}).finally(closeDatabase);
}
