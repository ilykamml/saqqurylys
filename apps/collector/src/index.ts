import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDatabase } from '../../../packages/db/src/client.js';
import { closeQueues, dispatchPendingJobs } from '../../../packages/db/src/queue.js';
import { enqueueSelectedPublicDocumentPreview } from '../../../packages/db/src/document-previews.js';
import { collectOnce, enqueueCollection, runCollectionJob, startCollector } from './worker.js';
import { automaticCollectionSchema, collectionRequestSchema } from './targets.js';
export { collectOnce, enqueueCollection, runCollectionJob, scheduleDueJobs, startCollector } from './worker.js';
export { createConnectorContext } from './context.js';
export type { AutomaticCollectionRequest, CollectionRequest } from './worker.js';

const USAGE = `Без аргументов: worker и регулярное расписание.
Автоматический сбор: --enqueue --project <реальный-ID> --sources <источник,источник> [--limit 3]
Компания: --enqueue --company <реальный-ID> [--source <источник>] [--region <активный-город>]
Без --sources выбираются включенные целевые источники. Повтор в том же слоте не создает дублей.
Разовый сбор: --once --source homeportal-search --region oskemen --limit 2
Цель: --project <ID>, --company <ID> или --target '<JSON SourceTarget с реальным ID>'
Параметры источника: --external-ids '<JSON>' --query <текст> --domain <домен> --advertiser-id <ID>
Конкретная запись: --external-id <стабильный-ID> --url <URL>; продолжение: --cursor <курсор>
Предпросмотр сохранённого PDF: --enqueue --document-preview <material-ID> --version <materialVersion-ID>
Выполнение сохраненного задания: --once --job <ID>. --help показывает эту справку.`;

async function main():Promise<void>{
  const args=process.argv.slice(2);
  const options:Record<string,string>={};
  for(let i=0;i<args.length;i++){
    const key=args[i]!;
    if(['--once','--enqueue','--help'].includes(key)){options[key.slice(2)]='true';continue;}
    if(!['--source','--sources','--region','--project','--company','--target','--external-ids','--limit','--external-id','--url','--query','--domain','--advertiser-id','--job','--cursor','--document-preview','--version'].includes(key)||!args[i+1]||args[i+1]!.startsWith('--'))throw new Error(USAGE);
    if(options[key.slice(2)]!==undefined)throw new Error(`Параметр ${key} повторяется`);
    options[key.slice(2)]=args[++i]!;
  }
  if(options.help){console.info(USAGE);return;}
  if(options.once&&options.enqueue)throw new Error('Выберите --once или --enqueue');
  if(options.source&&options.sources)throw new Error('Выберите --source или --sources');
  if(options.limit&&!/^\d+$/.test(options.limit))throw new Error('--limit должен быть целым числом от 1 до 1000');
  if(options.version&&!options['document-preview'])throw new Error('--version применяется только к --document-preview');
  if(options.once||options.enqueue){
    try{
      if(options['document-preview']){
        if(!options.enqueue||!options.version||Object.keys(options).some(key=>!['enqueue','document-preview','version'].includes(key)))throw new Error('Укажите только --enqueue --document-preview <material-ID> --version <materialVersion-ID>');
        console.info(JSON.stringify(await enqueueSelectedPublicDocumentPreview(options['document-preview'],options.version),null,2));
      }else if(options.enqueue){
        if(options.job||options.target||options['external-ids']||options['external-id']||options.url||options.query||options.domain||options['advertiser-id']||options.cursor)throw new Error(`Для --enqueue используются настройки источников, а не ручные страницы.\n${USAGE}`);
        const request=automaticCollectionSchema.parse({projectId:options.project,companyId:options.company,regionId:options.region,sourceIds:options.sources?options.sources.split(','):options.source?[options.source]:undefined,limit:options.limit?Number(options.limit):undefined});
        console.info(JSON.stringify(await enqueueCollection(request),null,2));
      }else if(options.job){
        if(Object.keys(options).some(key=>!['once','job'].includes(key)))throw new Error('--job не совмещается с параметрами нового сбора');
        console.info(JSON.stringify(await runCollectionJob(options.job),null,2));
      }else{
        if(!options.source||options.sources)throw new Error(`Для --once укажите один --source.\n${USAGE}`);
        const request=collectionRequestSchema.parse({sourceId:options.source,regionId:options.region,projectId:options.project,companyId:options.company,
          target:options.target?JSON.parse(options.target):undefined,externalIds:options['external-ids']?JSON.parse(options['external-ids']):undefined,
          limit:options.limit?Number(options.limit):2,externalId:options['external-id'],url:options.url,query:options.query,domain:options.domain,advertiserId:options['advertiser-id'],cursor:options.cursor,immediateAnalysis:true});
        const result=await collectOnce(request);
        console.info(JSON.stringify(result,null,2));
        if(result.access.status!=='available')process.exitCode=2;
      }
      await dispatchPendingJobs();
    }finally{await closeQueues();await closeDatabase();}
    return;
  }
  if(args.length)throw new Error(USAGE);
  await startCollector();
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error instanceof Error?error.message:error);process.exitCode=1;});
