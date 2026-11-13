// Static simulator catalog; these records are not execution or acceptance evidence.
export const deploymentStages = Object.freeze([
  { id: 'manage', label: '納入管理', operation: 'node_manage', description: '確認節點管理資訊，將機器納入平台管理。', destructive: false },
  { id: 'inspect_before', label: '部署前盤點', operation: 'inventory_inspect', description: '收集部署前的硬體與儲存資訊，供後續作業檢查。', destructive: false },
  { id: 'erase', label: '完整擦除', operation: 'native_erase', description: '清除磁碟既有資料與配置，並收集擦除結果。', destructive: true },
  { id: 'inspect_after', label: '擦除後盤點', operation: 'inventory_inspect', description: '重新收集擦除後的儲存資訊，供 RAID 建立前檢查。', destructive: false },
  { id: 'raid', label: '建立RAID', operation: 'raid_build', description: '依儲存配置建立 RAID，並收集配置與同步狀態。', destructive: true },
  { id: 'provide', label: '可供部署', operation: 'node_provide', description: '檢查節點部署條件，將節點轉為可供部署狀態。', destructive: false },
  { id: 'network', label: '綁定網路', operation: 'vif_bind', description: '將部署所需網路綁定至節點，供作業系統使用。', destructive: false },
  { id: 'install', label: '安裝OS', operation: 'os_deploy', description: '依映像與部署範本安裝作業系統，並啟動節點。', destructive: true },
  { id: 'acceptance', label: '交付驗收', operation: 'acceptance_check', description: '檢查作業系統、網路與儲存等驗收項目，確認交付條件。', destructive: false },
].map(record => Object.freeze(record)))

export const deploymentScenarios = Object.freeze([
  { id: 'success', label: '正常部署', fault_stage: null, fault: 'success' },
  { id: 'erase-partial', label: '擦除不完整', fault_stage: 'erase', fault: 'partial-erase' },
  { id: 'submit-unknown', label: '提交結果未知', fault_stage: 'erase', fault: 'unknown-submit' },
  { id: 'boot-failed', label: '開機失敗', fault_stage: 'install', fault: 'boot-failed' },
  { id: 'ax-fail', label: '驗收失敗', fault_stage: 'acceptance', fault: 'ax-04-fail' },
  { id: 'ax-unknown', label: '驗收結果未知', fault_stage: 'acceptance', fault: 'ax-12-unknown' },
].map(record => Object.freeze(record)))
