import type { ActionId, ActionPlan, Acceptance, AssetMetadata, DemoState, StorageMode,StorageTarget,ConfigDriveDocument } from '../contracts/demo-api'
let csrf = ''
let selectedNode = ''
let selectionRevision = 0
function operationId() {
  const bytes=crypto.getRandomValues(new Uint8Array(16))
  bytes[6]=(bytes[6]!&15)|64;bytes[8]=(bytes[8]!&63)|128
  const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
}
// CSRF + selected-node headers for callers that need the raw Response (e.g. KVM status codes).
export function demoHeaders(): Record<string,string> { return { 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf,...(selectedNode?{'X-Demo-Node':selectedNode}:{}) } }
async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const nodeAtRequest=selectedNode
  const revisionAtRequest=selectionRevision
  const response = await fetch('/demo-api' + path, {
    method, headers: demoHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const value = await response.json()
  if(nodeAtRequest!==selectedNode || revisionAtRequest!==selectionRevision)throw new Error('已切換機器，忽略前一台的回應；沒有自動重送')
  if (!response.ok) throw new Error(value.error ?? '操作失敗；請查看目前狀態，不要重複送出。')
  return value as T
}
export const demoRequest=request
export const demoApi = {
  async bootstrap() { selectedNode='';++selectionRevision;const value = await request<{ csrf: string; state: DemoState }>('/bootstrap'); csrf = value.csrf;selectedNode=value.state.machine.id; return value.state },
  async selectNode(id:string) {
    const old=selectedNode, revision=++selectionRevision
    selectedNode=id
    try{return await request<DemoState>('/state')}
    catch(error){if(selectionRevision===revision){selectedNode=old;++selectionRevision}throw error}
  },
  state: () => request<DemoState>('/state'),
  refresh: () => request<DemoState>('/refresh', 'POST', {}),
  images: () => request<DemoState>('/images', 'POST', {}),
  prepare: (action: ActionId, imageId?: string, storageMode?: StorageMode,storageTarget?:StorageTarget) => request<ActionPlan>('/plans', 'POST', { action, ...(imageId ? { imageId } : {}), ...(storageMode ? { storageMode } : {}),...(storageTarget?{storageTarget}:{}) }),
  execute: (plan: ActionPlan, confirmation: string, exclusiveWindow: boolean, overwriteDisks: boolean) =>
    request<{ jobId: string }>('/execute', 'POST', { planId: plan.id, confirmation, exclusiveWindow, overwriteDisks, idempotencyKey: operationId() }),
  saveAsset: (metadata: AssetMetadata) => request<DemoState>('/asset', 'POST', metadata),
  accept: (value: Acceptance) => request<DemoState>('/acceptance', 'POST', value),
  startCycle: (expectedCycleNumber:number) => request<DemoState>('/cycles','POST',{expectedCycleNumber,confirmed:true}),
  readConfigDrive:()=>request<ConfigDriveDocument>('/configdrive/read','POST',{}),
  saveConfigDrive:(text:string,expectedVersionId:string)=>request<DemoState>('/configdrive/save','POST',{text,expectedVersionId}),
}
