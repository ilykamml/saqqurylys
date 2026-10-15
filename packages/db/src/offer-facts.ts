import { createHash } from 'node:crypto';
import { deriveVerifiedOfferFactors } from '../../analysis-contracts/src/index.js';
import type { Material } from '../../domain/src/index.js';
import type { StoreState } from './state.js';

/** Only a confirmed, single-project advertisement can produce these two literal factors. */
export function recordOfferFactsInState(state:StoreState,material:Material):void{
  const prefix=`offer-${material.id}-`;
  state.riskFacts=state.riskFacts.filter(row=>!row.id.startsWith(prefix));
  const links=material.links.filter(link=>link.confirmed&&link.subject.type==='project');if(links.length!==1)return;
  const link=links[0]!;const project=state.projects.find(p=>p.id===link.subject.id);const version=material.versions.find(v=>v.id===material.currentVersionId);if(!project||!version)return;
  const parts=project.parts.filter(part=>!link.partIds.length||link.partIds.includes(part.id));
  const projectStage=parts.length?(parts.every(part=>part.stage==='construction'||part.stage==='paused')?'construction':parts.every(part=>part.stage===parts[0]!.stage)?parts[0]!.stage:'unknown'):project.stage;
  const entities=state.companies.flatMap(company=>company.legalEntities).filter(entity=>entity.id===link.legalEntityId);
  const facts=deriveVerifiedOfferFactors({materialKind:material.kind,projectStage,bindingVerified:project.identityStatus==='confirmed',scope:{projectId:project.id,partIds:[...link.partIds],companyBins:entities.map(entity=>entity.bin)},fragments:version.fragments});
  for(const fact of facts)state.riskFacts.push({id:`${prefix}${fact.factor}-${createHash('sha256').update(project.id).digest('hex').slice(0,16)}`,subject:{type:'material',id:material.id},sourceVersionIds:[version.sourceVersionId],fact});
}
