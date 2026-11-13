// Explicit synthetic collector fixtures, never SSH/GPU commands or real reboot evidence.
// AX results are prerequisites, not a renamed substitute for these separate receipts.
export function collectSyntheticDeliveryProbes(workflow, scenario, observedAt) {
  const node=workflow.node
  const passed=id=>node.checks?.some(c=>c.check_id===id && c.result==='pass' && c.deployment_generation===node.generation)
  return [
    { id:'gpu_load',method:'synthetic-gpu-load/v1',result:passed('AX-09') && scenario!=='gpu_detected_only' ? 'pass' : 'unknown',observed_at:observedAt,source:'simulator' },
    { id:'reboot',method:'synthetic-reboot/v1',result:passed('AX-03') && node.power==='on' && node.write_completed===true ? 'pass' : 'unknown',observed_at:observedAt,source:'simulator' },
  ]
}
