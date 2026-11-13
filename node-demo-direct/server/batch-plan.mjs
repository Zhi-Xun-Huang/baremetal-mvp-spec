import { randomUUID } from 'node:crypto'
import { batchDigest, batchError, uuid, object, MAX_BATCH_NODES, MAX_BATCH_CONCURRENCY, BATCH_PLAN_TTL_MS } from './batch-core.mjs'
import { actionsFor, defaultBatchActions } from './batch-actions.mjs'
export { batchDigest, batchError, MAX_BATCH_NODES, MAX_BATCH_CONCURRENCY, BATCH_PLAN_TTL_MS } from './batch-core.mjs'

// Shared member validation always runs before adapter parsing.
export function parseBatchPlan(input, adapter=defaultBatchActions.requireId('deploy')) {
  if (!object(input) || !Array.isArray(input.members) || !input.members.length || input.members.length>MAX_BATCH_NODES
      || !input.members.every(member=>object(member)&&uuid(member.nodeUuid))
      || new Set(input.members.map(member=>member.nodeUuid.toLowerCase())).size!==input.members.length
      || (input.concurrency!==undefined && (!Number.isInteger(input.concurrency)||input.concurrency<1||input.concurrency>MAX_BATCH_CONCURRENCY))) {
    throw batchError(400,'BATCH_INPUT_INVALID','請核對節點、映像及批次台數或並行上限')
  }
  const normalized={...input,concurrency:input.concurrency??1,members:input.members.map(member=>({...member,nodeUuid:member.nodeUuid.toLowerCase()}))}
  const expectedConcurrency=normalized.concurrency, expectedMembers=normalized.members.map(member=>member.nodeUuid)
  const request=adapter.parse(normalized)
  if(request.concurrency!==expectedConcurrency || batchDigest(request.members?.map(m=>m.nodeUuid))!==batchDigest(expectedMembers)) {
    throw batchError(400,'BATCH_INPUT_INVALID','轉接器不得變更批次成員或並行上限')
  }
  return request
}
export function batchOperator(operator) {
  if (typeof operator !== 'string' || !operator.trim() || operator.length > 128 || /[\x00-\x1f\x7f]/.test(operator)) {
    throw batchError(403, 'BATCH_OPERATOR_REQUIRED', '需要可核對的操作者身分')
  }
  return operator
}
export function captureBatch(input,fleet,deps={}) {
  return (deps.adapter??actionsFor(fleet).requireId('deploy')).capture(input,fleet,deps)
}
function splitCapture(captured,adapter) {
  const {eligible,nodes,...frozen}=captured, privateFields={}
  for(const key of adapter.privateFields){privateFields[key]=frozen[key];delete frozen[key]}
  return {eligible,nodes,frozen,privateFields}
}
export function createBatchPlan(input,operator,fleet,{now=Date.now(),id=randomUUID(),action='deploy',...dependencies}={}) {
  const adapter=actionsFor(fleet).requireId(action)
  const request=parseBatchPlan(input,adapter), createdBy=batchOperator(operator)
  const expectedConcurrency=request.concurrency, expectedMembers=request.members.map(member=>member.nodeUuid)
  const captured=adapter.capture(request,fleet,dependencies)
  if(!captured.eligible)return captured
  const {eligible,nodes,frozen,privateFields}=splitCapture(captured,adapter)
  if(frozen.concurrency!==expectedConcurrency || batchDigest(frozen.members?.map(m=>m.nodeUuid))!==batchDigest(expectedMembers)
      || ['id','action','digest','createdBy','createdAt','expiresAt','confirmation','request'].some(key=>Object.hasOwn(frozen,key))) {
    throw batchError(409,'BATCH_CAPTURE_INVALID','批次擷取結果不符合框架邊界')
  }
  const confirmation=adapter.confirmation(structuredClone(frozen))
  if(typeof confirmation!=='string'||!confirmation.trim())throw batchError(409,'BATCH_CAPTURE_INVALID','批次確認碼不符合框架邊界')
  const publicFields={id,action:adapter.planAction,createdBy,createdAt:new Date(now).toISOString(),
    expiresAt:new Date(now+BATCH_PLAN_TTL_MS).toISOString(),confirmation,...frozen}
  const plan={...publicFields,digest:batchDigest(publicFields)}
  return {eligible,nodes,plan,privatePlan:{...plan,request,...privateFields}}
}
export function publicBatchPlan(plan,actions=defaultBatchActions) {
  const view={...plan};delete view.request;delete view.configDrives
  for(const key of actions.byPlan(plan)?.privateFields??[])delete view[key]
  return view
}
export function parseBatchConfirmation(input,actions=defaultBatchActions) {
  if(!object(input)||!uuid(input.planId)||!uuid(input.idempotencyKey))throw batchError(400,'BATCH_CONFIRMATION_INVALID','批次確認欄位或冪等識別碼格式不符')
  const base=['planId','digest','confirmation','idempotencyKey']
  if(Object.keys(input).some(key=>!base.includes(key)&&!actions.consentFields.includes(key)))throw batchError(400,'BATCH_CONSENT_REQUIRED','批次同意欄位不符')
  return {...input,planId:input.planId.toLowerCase(),idempotencyKey:input.idempotencyKey.toLowerCase()}
}
export function verifyBatchConfirmation(plan,input,operator,fleet,{now=Date.now(),...dependencies}={}) {
  const actions=actionsFor(fleet),adapter=actions.requirePlan(plan)
  if(plan.createdBy!==operator)throw batchError(403,'BATCH_OPERATOR_MISMATCH','只能確認自己建立的計畫')
  if(Date.parse(plan.expiresAt)<=now||!Number.isFinite(Date.parse(plan.expiresAt)))throw batchError(409,'BATCH_PLAN_EXPIRED','計畫已過期，請重新準備')
  const {digest,...fields}=publicBatchPlan(plan,actions)
  if(input.digest!==digest||batchDigest(fields)!==digest)throw batchError(409,'BATCH_DIGEST_MISMATCH','計畫摘要不符，請重新準備')
  const base=['planId','digest','confirmation','idempotencyKey']
  const consent = adapter.requiredConsent ? [...adapter.consent, ...adapter.requiredConsent(plan)] : adapter.consent
  if(input.confirmation!==plan.confirmation||consent.some(key=>input[key]!==true)
      ||Object.keys(input).some(key=>!base.includes(key)&&!consent.includes(key)))throw batchError(400,'BATCH_CONSENT_REQUIRED',
        adapter.requiredConsent ? '請輸入確認碼並勾選所需的批次同意' : '請輸入確認碼並勾選維護窗與磁碟覆寫同意')
  let captured
  try{captured=adapter.capture(plan.request,fleet,dependencies)}catch{throw batchError(409,'BATCH_PLAN_DRIFT','批次輸入已改變，請重新準備整批計畫')}
  const {eligible,frozen,privateFields}=splitCapture(captured,adapter)
  const {id,action,createdBy,createdAt,expiresAt,confirmation,...originalFrozen}=fields
  // Optional comparison-only projection. Give adapters copies: neither the
  // persisted plan nor the digest's full frozen content may be rewritten.
  let currentView=frozen, originalView=originalFrozen
  try {
    if(adapter.driftView) {
      currentView=adapter.driftView(structuredClone(frozen))
      originalView=adapter.driftView(structuredClone(originalFrozen))
    }
  } catch { throw batchError(409,'BATCH_PLAN_DRIFT','批次比對未完成，請重新準備整批計畫') }
  if(!eligible||batchDigest(currentView)!==batchDigest(originalView)||adapter.privateFields.some(key=>batchDigest(privateFields[key])!==batchDigest(plan[key]))) {
    throw batchError(409,'BATCH_PLAN_DRIFT','節點、盤點或部署基準已改變，請重新準備整批計畫')
  }
}
