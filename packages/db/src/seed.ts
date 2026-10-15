import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRegions, createSources } from '../../domain/src/demo.js';
import { closeDatabase } from './client.js';
import { demoState, mutateState } from './state.js';
import { getConfig } from '../../config/src/index.js';

export async function seed(options:{demo?:boolean;demoFile?:boolean}={}):Promise<void>{
  if(options.demoFile){
    if(!getConfig().demoMode)throw new Error('--demo-file требует явный DEMO_MODE=true');
    await mutateState(state=>{Object.assign(state,demoState());});
    console.info('Созданы автономные учебные данные: 8 проектов, 12 публикаций и отдельные документы.');
    return;
  }
  await mutateState(state=>{
    for(const region of createRegions())if(!state.regions.some(r=>r.id===region.id))state.regions.push(region);
    for(const source of createSources())if(!state.sources.some(s=>s.id===source.id))state.sources.push(source);
  },{dataset:'production',forceDatabase:true});
  if(options.demo){
    await mutateState(state=>{
      const fixtures=demoState();
      for(const key of ['companies','projects','materials','records','sourceVersions','signals','reportArchive'] as const){
        const existing=new Set(state[key].map(item=>item.id));
        (state[key] as {id:string}[]).push(...fixtures[key].filter(item=>!existing.has(item.id)));
      }
    },{dataset:'demo',forceDatabase:true});
  }
  console.info(options.demo?'Справочники и изолированный учебный набор записаны в PostgreSQL. Производственные чтения не включают demo.':'Справочники регионов и адаптеров записаны в PostgreSQL. Реальные объекты создаются сборщиком или сотрудником.');
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2);
  if(args.some(arg=>!['--demo','--demo-file'].includes(arg))){console.error('Параметры: --demo для изолированного набора PostgreSQL, --demo-file для сброса автономного демо');process.exitCode=1;}
  else seed({demo:args.includes('--demo'),demoFile:args.includes('--demo-file')}).catch(error=>{console.error(error instanceof Error?error.message:error);process.exitCode=1;}).finally(closeDatabase);
}
