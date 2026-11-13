import type { SimRuntime } from './types'
export type EvidenceResult = 'pass' | 'pending' | 'fail' | 'unknown' | 'stale'
export type EvidenceStatus = 'missing' | 'pending' | 'blocked' | 'ready_for_review' | 'accepted'
export interface EvidenceBinding { deployment_id:string;node_id:string;generation:number;deployment_digest:string;job_refs:{id:string;plan_digest:string;state:string}[] }
export interface EvidenceCheck { id:string;title:string;result:EvidenceResult;reason:string|null;observed_at:string;source:'simulator' }
export interface EvidenceProbe { id:'gpu_load'|'reboot';result:'pass'|'unknown';method:string;observed_at:string;source:'simulator' }
export interface EvidenceReport { id:string;deployment_id:string;binding:EvidenceBinding;binding_digest:string;scenario:string;checks:EvidenceCheck[];probe_evidence:EvidenceProbe[];created_by:string;created_at:string;digest:string }
export interface EvidenceCertificate { id:string;deployment_id:string;report_id:string;report_digest:string;binding_digest:string;created_by:string;created_at:string;digest:string }
export interface EvidenceScenario { id:string;label:string }
export interface EvidenceView { deployment_id:string;title:string;node_id:string;node_name:string;workflow_state:string;workflow_accepted:boolean;binding:EvidenceBinding;binding_digest:string;status:EvidenceStatus;blocked_reason:string|null;latest:EvidenceReport|null;effective_checks:EvidenceCheck[];reports:EvidenceReport[];certificates:EvidenceCertificate[];can_observe:boolean;can_signoff:boolean;runtime:SimRuntime;request_report_id?:string }
export interface EvidenceList { items:EvidenceView[];scenarios:EvidenceScenario[];runtime:SimRuntime }
