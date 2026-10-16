import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRegions } from '../../domain/src/demo.js';
import { createSources } from '../../domain/src/sources.js';
import { closeDatabase } from './client.js';
import { demoState, mutateState } from './state.js';
import { getConfig } from '../../config/src/index.js';

export async function seed(options:{demo?:boolean;demoFile?:boolean}={}):Promise<void>{
  if(options.demoFile){
    if(!getConfig().demoMode)throw new Error('--demo-file требует явный DEMO_MODE=true');
    await mutateState(state=>{Object.assign(state,demoState({cardsOnly:true}));});
    console.info('Созданы 8 вымышленных карточек Оскемена с условными точками карты. Отчёты, риски, сигналы и публикации не создавались.');
    return;
  }
  await mutateState(state=>{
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
  if(options.demo){
    await mutateState(state=>{
      const fixtures=demoState({cardsOnly:true});
      for(const key of ['companies','projects','materials','records','sourceVersions','signals','reportArchive'] as const){
        const existing=new Set(state[key].map(item=>item.id));
        (state[key] as {id:string}[]).push(...fixtures[key].filter(item=>!existing.has(item.id)));
      }
    },{dataset:'demo',forceDatabase:true});
  }
  console.info(options.demo?'Справочники и изолированный учебный набор записаны в PostgreSQL. Производственные чтения не включают demo.':'Справочники регионов и адаптеров записаны в PostgreSQL. Реальные объекты создаются автоматическим сбором.');
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2);
  if(args.some(arg=>!['--demo','--demo-file'].includes(arg))){console.error('Параметры: --demo для изолированного набора PostgreSQL, --demo-file для сброса автономного демо');process.exitCode=1;}
  else seed({demo:args.includes('--demo'),demoFile:args.includes('--demo-file')}).catch(error=>{console.error(error instanceof Error?error.message:error);process.exitCode=1;}).finally(closeDatabase);
}
