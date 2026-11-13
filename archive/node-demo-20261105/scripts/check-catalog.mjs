// Live Glance read only. No image/node changes and no hardware actions.
import { SshBridge } from '../server/bridge.mjs'
const result = await new SshBridge().invoke('catalog')
if (!result.ok) throw new Error(result.reason ?? 'Glance 查詢失敗')
console.log(JSON.stringify({ images: result.catalog.images.map(({ id, name, architectureSource }) => ({ id, name, architectureSource })), count: result.catalog.images.length, hardwareActionsExecuted: false }, null, 2))
