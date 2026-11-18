import { createHash } from 'node:crypto'
import { currentIpa, previousRamdisks } from './ipa-baseline.mjs'
import { uuid } from './batch-core.mjs'

export class ImageApprovalError extends Error {
  constructor(status, message) { super(message); this.status = status }
}
const fail = (status, message) => { throw new ImageApprovalError(status, message) }
const digest = image => createHash('sha256').update(JSON.stringify(image)).digest('hex')
const label = s => typeof s === 'string' && s.trim().length > 0 && s.length <= 128 && !/[\u0000-\u001f]/.test(s)
const source = 'Demo 操作者核准'

export function effectiveImages(controller) {
  return controller.imageApprovals?.effective(controller.profile) ?? controller.profile.approvedImages ?? []
}

export class ImageApprovals {
  constructor(fleet) {
    this.fleet = fleet
    this.db = fleet.store.db
    this.previews = new Map()
    this.db.exec('CREATE TABLE IF NOT EXISTS approved_images (id TEXT PRIMARY KEY, record TEXT NOT NULL, revoked_at TEXT)')
  }
  row(id) {
    const row = this.db.prepare('SELECT record,revoked_at FROM approved_images WHERE id=?').get(id)
    return row && {...JSON.parse(row.record), revokedAt:row.revoked_at}
  }
  effective(profile) {
    const images = new Map((profile.approvedImages ?? []).map(image => [image.id,image]))
    for (const image of this.fleet.legacy.profile.approvedImages ?? []) images.set(image.id,image)
    for (const row of this.db.prepare('SELECT record FROM approved_images WHERE revoked_at IS NULL ORDER BY id').all()) {
      const image = JSON.parse(row.record)
      if (!images.has(image.id)) images.set(image.id,image)
    }
    return [...images.values()]
  }
  builtin(id) {
    return [this.fleet.legacy,...this.fleet.controllers.values()].some(c=>c.profile.approvedImages?.some(i=>i.id===id))
  }
  excluded(id) {
    if ([currentIpa.kernel,currentIpa.ramdisk,...previousRamdisks].includes(id)) return true
    return [this.fleet.legacy,...this.fleet.controllers.values()].some(c=>{
      const b=c.burninImage ?? c.profile.burninImage
      return [c.profile.kernel,c.profile.ramdisk,...(c.profile.previousRamdisks??[]),b?.kernelImageId,b?.initrdImageId,b?.id].includes(id)
    })
  }
  view(image) {
    const row=this.row(image.id)
    const approval=this.builtin(image.id)?'builtin':row?(row.revokedAt?'revoked':'approved'):'none'
    const reasons=[], warnings=[]
    const add=(code,message)=>reasons.push({code,message})
    if (!uuid(image.id)) add('INVALID_ID','映像 UUID 無效')
    if (approval==='builtin'||approval==='approved') add('APPROVED','此映像已核准')
    if (image.nonOs || this.excluded(image.id) || ['aki','ari'].includes(image.diskFormat)) add('NON_OS','IPA、跑測或開機元件不能用作部署映像')
    if (image.status!=='active') add('INACTIVE','映像須為 active')
    if (image.containerFormat!=='bare') add('CONTAINER','容器格式須為 bare')
    if (!['qcow2','raw'].includes(image.diskFormat)) add('FORMAT','磁碟格式須為 raw 或 qcow2')
    if (image.hashAlgo!=='sha512'||typeof image.sha512!=='string'||!/^[a-f0-9]{128}$/.test(image.sha512)) add('HASH','缺少有效的 SHA512')
    if (image.architecture==null) warnings.push({code:'ARCH_UNMARKED',message:'未標記架構，將以 x86_64 核准'})
    else if (image.architecture!=='x86_64') add('ARCH','僅支援 x86_64')
    if (!label(image.osDistro)||!image.wholeDiskCompatible) add('DEPLOY_METADATA','缺少 os_distro 或不符合既有 whole-disk 部署條件')
    const {nonOs,wholeDiskCompatible,updatedAt,...fields}=image
    return {...fields, approval, eligible:!reasons.length, reasons, warnings}
  }
  async read(imageId) {
    try {
      const reply=await this.fleet.legacy.bridge.invoke('glance-candidates', imageId ? {imageId} : {})
      if (reply.ok && Array.isArray(reply.images) && (!imageId || (reply.images.length===1 && reply.images[0]?.id===imageId))) return reply.images
    } catch {}
    fail(502,'無法向 Glance 核對映像，請重新整理清單')
  }
  async list(session) {
    const images=await this.read()
    const entries=images.map(image=>this.view(image))
    this.previews.delete(session)
    if (this.previews.size>=128) this.previews.delete(this.previews.keys().next().value)
    this.previews.set(session,new Map(images.map(image=>[image.id,digest(image)])))
    return {images:entries}
  }
  async approve(input, operator, session) {
    const {imageId,distro,variant,raid1}=input
    if (Object.keys(input).some(k=>!['imageId','distro','variant','raid1'].includes(k)) ||
        !uuid(imageId)||!label(distro)||!label(variant)||typeof raid1!=='boolean') fail(400,'請核對映像、發行版、版本名稱及 RAID1 設定')
    const previews=this.previews.get(session), seen=previews?.get(imageId)
    if (!seen) fail(409,'請先重新整理 Glance 映像清單')
    const [image]=await this.read(imageId)
    if (previews!==this.previews.get(session)||seen!==previews.get(imageId)||seen!==digest(image)) fail(409,'映像已變更，請重新整理後核准')
    const {reasons}=this.view(image)
    if (reasons.length) fail(409,reasons[0].message)
    if (distro.trim()!==image.osDistro) fail(409,'發行版與 Glance os_distro 不符')
    const rootfsUuid=uuid(image.rootfsUuid)?image.rootfsUuid:null
    const row={id:imageId,name:image.name,distro:distro.trim(),variant:variant.trim(),architecture:'x86_64',
      sha512:image.sha512,diskFormat:image.diskFormat,rootfsUuid,raidImageReady:raid1 && !!rootfsUuid,
      raidImageReason:!rootfsUuid?'映像未提供 rootfs_uuid，只能單碟部署':raid1?'操作者宣告 RAID1 可用':'操作者核准單碟部署',
      approvalSource:source,approvedBy:operator,approvedAt:new Date().toISOString(),revokedAt:null}
    this.db.prepare('INSERT INTO approved_images(id,record) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record,revoked_at=NULL').run(imageId,JSON.stringify(row))
    this.forget(imageId)
    return row
  }
  forget(id) {
    for (const seen of this.previews.values()) seen.delete(id)
  }
  revoke(id) {
    if (this.builtin(id)) fail(409,'設定檔內建映像不可撤銷')
    const row=this.row(id)
    if (!row) fail(404,'找不到映像核准紀錄')
    if (row.revokedAt) return row
    for (const c of new Set([this.fleet.legacy,...this.fleet.controllers.values()])) {
      if (c.store.db.prepare(`SELECT 1 FROM jobs j JOIN plans p ON p.id=j.plan_id
        WHERE j.action='deploy' AND (j.status IN ('queued','running') OR (j.status='unknown' AND j.retried_by IS NULL))
        AND json_extract(p.value,'$.image.id')=? LIMIT 1`).get(id)) fail(409,'部署工作正在使用此映像或等待核對')
    }
    const exists=name=>this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
    if ((exists('batch_runs') && this.db.prepare(`SELECT 1 FROM batch_runs r JOIN batch_plans p ON p.id=r.plan_id
        WHERE r.status NOT IN ('completed','partial','cancelled','closed_unresolved')
        AND json_extract(p.value,'$.image.id')=? LIMIT 1`).get(id)) ||
        (exists('batch_auto_chains') && this.db.prepare("SELECT 1 FROM batch_auto_chains WHERE phase='running' AND json_extract(plan,'$.imageId')=? LIMIT 1").get(id))) fail(409,'批次部署正在使用此映像或等待核對')
    row.revokedAt=new Date().toISOString()
    this.db.prepare('UPDATE approved_images SET revoked_at=? WHERE id=?').run(row.revokedAt,id)
    this.forget(id)
    for (const c of new Set([this.fleet.legacy,...this.fleet.controllers.values()])) {
      const catalog=c.store.get('catalog')
      if (catalog?.images.some(i=>i.id===id)) c.store.set('catalog',{...catalog,images:catalog.images.filter(i=>i.id!==id)})
    }
    return row
  }
}
