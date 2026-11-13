import type { OnboardingApi, EnrollmentPlan, EnrollmentResult } from '../contracts/onboarding'
import { demoRequest } from './client'
import type {EnrollmentIdentity} from '../contracts/onboarding'
import type {DemoState,StorageApprovalPlan} from '../contracts/demo-api'
// New-node disk approval for the selected node (x-demo-node). No credentials are sent.
export const storageApprovalApi={
  prepare:()=>demoRequest<StorageApprovalPlan>('/storage-approval/prepare','POST',{}),
  execute:(planId:string,confirmation:string)=>demoRequest<DemoState>('/storage-approval/execute','POST',{planId,confirmation}),
  revoke:()=>demoRequest<DemoState>('/storage-approval/revoke','POST',{}),
}
export const registrationApi={
  read:()=>demoRequest<EnrollmentIdentity>('/onboarding/registration/read','POST',{}),
  prepare:(input:EnrollmentIdentity)=>demoRequest<{id:string;confirmation:string;expiresAt:string}>('/onboarding/registration/prepare','POST',input),
  execute:(planId:string,confirmation:string,credentials?:{bmcUsername:string;bmcPassword:string})=>demoRequest('/onboarding/registration/execute','POST',{planId,confirmation,...(credentials?{credentials}:{})}),
  resolve:()=>demoRequest('/onboarding/registration/resolve','POST',{}),
}
export const machineRemovalApi={
  prepare:()=>demoRequest<{id:string;nodeUuid:string;nodeName:string;confirmation:string}>('/onboarding/machine/prepare','POST',{}),
  execute:(planId:string,confirmation:string)=>demoRequest<{deleted:boolean;canPrepareAgain?:boolean;reason?:string}>('/onboarding/machine/execute','POST',{planId,confirmation}),
  resolve:(planId:string)=>demoRequest<{deleted:boolean;reason?:string}>('/onboarding/machine/resolve','POST',{planId}),
}
export const onboardingApi:OnboardingApi={
  prepare:input=>demoRequest<EnrollmentPlan>('/onboarding/prepare','POST',input),
  execute:(planId,input,confirmation)=>demoRequest<EnrollmentResult>('/onboarding/execute','POST',{planId,input,confirmation}),
  resolve:operationId=>demoRequest<EnrollmentResult>('/onboarding/resolve','POST',{operationId}),
}
export const oldRecordApi={
  prepare:()=>demoRequest<{alreadyDeleted?:boolean;id:string;nodeUuid:string;nodeName:string;confirmation:string;expiresAt:string;summary:unknown}>('/onboarding/old/prepare','POST',{}),
  execute:(planId:string,confirmation:string)=>demoRequest<{deleted:boolean;nodeUuid:string;canPrepareAgain?:boolean;reason?:string}>('/onboarding/old/execute','POST',{planId,confirmation}),
  resolve:(planId:string)=>demoRequest<{deleted:boolean;nodeUuid:string;reason?:string}>('/onboarding/old/resolve','POST',{planId}),
}
