// Presentation-only enrollment contract. No node records or credentials are embedded here.
export type BootInterface = 'redfish-virtual-media' | 'ipxe' | 'pxe'

export interface EnrollmentIdentity {
  displayName: string
  nodeName: string
  bmcAddress: string
  redfishSystemId: string
  bootInterface?: BootInterface
  mac: string
  ip: string
  subnetId?: string
  verifyCa: boolean
}

export interface EnrollmentInput extends EnrollmentIdentity {
  bmcUsername: string
  bmcPassword: string
}

export interface EnrollmentPlan {
  id: string
  nodeUuid: string
  nodeName: string
  displayName: string
  confirmation: string
  expiresAt: string
  summary: string[]
}

export interface EnrollmentResult {
  status: 'registered' | 'unknown' | 'failed'
  nodeId?: string
  operationId: string
  reason?: string
}

export interface OnboardingApi {
  prepare(input: EnrollmentIdentity): Promise<EnrollmentPlan>
  execute(planId: string, input: EnrollmentInput, confirmation: string): Promise<EnrollmentResult>
  resolve(operationId: string): Promise<EnrollmentResult>
}
