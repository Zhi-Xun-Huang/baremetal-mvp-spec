// Display aliases only. Never apply these labels to API inputs, stored records or digests.
const labels: Record<string, string> = {
  '完整擦除（模擬）': '完整擦除',
  'simulator-only': '未驗證',
  'offline-candidate-only': '內建設定',
  'local-outbox-only': '尚未投遞',
  'simulator-frozen-profile': '固定驗收設定',
  'simulated-only-no-SSH': '觀測待驗證',
  'fixed-simulator-terminal-report': '步驟結果回報',
  'simulation-only': '任務紀錄',
  'simulated-write': 'write-result',
  'no_synthetic_admission_for_missing_job': 'missing_job_admission_blocked',
  'simulator_observe': 'observe',
  'simulator_advance': 'advance',
  'simulator_restart': 'restart',
  'isolated_crash_lab': 'crash_lab',
  'boot_simulated_ipa': 'boot_ipa',
  'attach_simulated_vif': 'attach_vif',
  '重啟後只對帳，不重送；離線模擬': '重啟後只對帳，不自動重送。',
  '已接受模擬任務，不等於完成；fence 已持久化': '任務已受理，尚未完成；資源鎖已保存。',
  '模擬必要步驟完成': '必要步驟已完成。',
  '重新驗證 frozen plan／approved refs；全部是模擬 gate': '重新驗證凍結計畫與核准參照。',
  '模擬觀察仍不足；保留隔離，不把人按確認當停止證據': '現有觀察不足；維持隔離，人工確認不能替代停止證據。',
  'sender generation 1 capability revoked (memory-only, not a DB epoch)': '發送者世代 1 的發送能力已撤銷。',
  'sender generation 2 capability revoked (memory-only, not a DB epoch)': '發送者世代 2 的發送能力已撤銷。',
  'old sender revocation cannot be confirmed via memory capability; refusing new admission': '無法確認舊發送者已撤銷；拒絕新的提交。',
  'restore rolls platform back from sending to prepared; it cannot revoke the old memory capability; restored checkpoint: prepared': '還原至 prepared；舊發送者的發送能力仍需另行撤銷。',
  'the old sender, still not truly revoked, delivered one buffered call after restore; a DB epoch counter would not have stopped it, only memory-capability revocation does': '還原後舊發送者送出一筆已排程呼叫；必須撤銷其發送能力才能阻擋。',
}

export function platformText(value: string): string {
  if (Object.hasOwn(labels, value)) return labels[value]!
  return value.replaceAll(' 完成（模擬）', ' 完成')
    .replaceAll(' 提交意圖已保存；僅離線模擬', ' 提交意圖已保存；結果確認前不重送')
}

export function evidenceJson(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => key === 'simulated' ? undefined : typeof item === 'string' ? platformText(item) : item, 2)
}
