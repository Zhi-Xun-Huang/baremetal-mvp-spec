// Live read-only smoke test. Never passes an action other than snapshot.
import { SshBridge } from '../server/bridge.mjs'
const result = await new SshBridge().invoke('snapshot')
if (!result.ok) throw new Error(result.reason ?? '唯讀查詢失敗')
const n = result.snapshot.node
console.log(JSON.stringify({ ok: true, node: n.name, uuid: n.uuid, provisionState: n.provision_state,
  powerState: n.power_state, checkedAt: result.snapshot.checkedAt, hardwareActionsExecuted: false }, null, 2))
