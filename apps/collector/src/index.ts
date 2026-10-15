import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDatabase } from '../../../packages/db/src/client.js';
import { closeQueues, dispatchPendingJobs } from '../../../packages/db/src/queue.js';
import { collectOnce, runCollectionJob, startCollector } from './worker.js';
export { collectOnce, runCollectionJob, scheduleDueJobs, startCollector } from './worker.js';

async function main():Promise<void>{
  const args=process.argv.slice(2);
  const options:Record<string,string>={};
  for(let i=0;i<args.length;i++){
    const key=args[i]!;
    if(key==='--once'){options.once='true';continue;}
    if(!['--source','--region','--limit','--external-id','--url','--query','--domain','--advertiser-id','--job'].includes(key)||!args[i+1])throw new Error('Использование: --once --source homeportal-search --region oskemen --limit 2; реклама: --once --source meta-ads --query "точное название" или --source google-ads --domain example.kz или --advertiser-id подтвержденный-ID; --url задает конкретную страницу; без аргументов запускается worker');
    options[key.slice(2)]=args[++i]!;
  }
  if(options.once){
    try{
      if(options.job)console.info(JSON.stringify(await runCollectionJob(options.job),null,2));
      else{
        if(!options.source)throw new Error('Для --once укажите --source');
        if(options.limit&&(!/^\d+$/.test(options.limit)||Number(options.limit)<1||Number(options.limit)>1000))throw new Error('--limit должен быть от 1 до 1000');
        const result=await collectOnce({sourceId:options.source,regionId:options.region,limit:options.limit?Number(options.limit):2,externalId:options['external-id'],url:options.url,query:options.query,domain:options.domain,advertiserId:options['advertiser-id'],immediateAnalysis:true});
        console.info(JSON.stringify(result,null,2));
        if(result.access.status!=='available')process.exitCode=2;
      }
      await dispatchPendingJobs();
    }finally{await closeQueues();await closeDatabase();}
    return;
  }
  if(args.length)throw new Error('Для единичного запуска добавьте --once');
  await startCollector();
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error instanceof Error?error.message:error);process.exitCode=1;});
