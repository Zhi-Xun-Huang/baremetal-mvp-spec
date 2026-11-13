import { request } from './client'
import type { EvidenceList, EvidenceView } from './evidence-types'
export const evidenceApi = {
  list: () => request<EvidenceList>('/delivery-evidence'),
  get: (id:string) => request<EvidenceView>('/delivery-evidence/'+encodeURIComponent(id)),
  observe: (id:string,input:{scenario:string;expected_binding_digest:string},key:string) => request<EvidenceView>('/delivery-evidence/'+encodeURIComponent(id)+'/observe',input,key),
  signoff: (id:string,input:{report_id:string;digest:string;expected_binding_digest:string}) => request<EvidenceView>('/delivery-evidence/'+encodeURIComponent(id)+'/signoff',input),
}
