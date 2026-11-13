// Synthetic acceptance catalog only; records are not execution evidence.
export const acceptanceChecks = Object.freeze([
  { check_id: 'AX-01', label: '身分與世代' },
  { check_id: 'AX-02', label: '映像與部署配方' },
  { check_id: 'AX-03', label: '作業系統與開機' },
  { check_id: 'AX-04', label: 'Cloud-init' },
  { check_id: 'AX-05', label: '主機與存取' },
  { check_id: 'AX-06', label: '網路' },
  { check_id: 'AX-07', label: '掛載與佈局' },
  { check_id: 'AX-08', label: 'RAID與同步' },
  { check_id: 'AX-09', label: 'NVIDIA GPU' },
  { check_id: 'AX-10', label: 'DOCA與RDMA' },
  { check_id: 'AX-11', label: '安全與執行環境' },
  { check_id: 'AX-12', label: '時間與新鮮度' },
].map(record => Object.freeze(record)))

export const acceptanceScenarios = Object.freeze(acceptanceChecks.flatMap(check =>
  ['fail', 'unknown'].map(result => Object.freeze({
    id: `${check.check_id.toLowerCase()}-${result}`,
    check_id: check.check_id,
    result,
    label: `${check.label}：${result === 'fail' ? '失敗' : '未知'}`,
  }))))

export function acceptanceFault(fault) {
  if (typeof fault !== 'string') return null
  return acceptanceScenarios.find(record => record.id === fault) ?? null
}
