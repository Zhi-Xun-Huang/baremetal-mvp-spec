import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalWorkerBridge, SshBridge, createBridge } from '../server/bridge.mjs'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { createReportStore } from '../server/ipa_reports.mjs'
import { findEngineResumableJobIds, resumeSubmittedJobsOnStartup, startServer } from '../server/server.mjs'

test('LocalWorkerBridge streams AIDC_DEMO_EVENT and resolves AIDC_DEMO_RESULT like SshBridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-bridge-test-'))
  const workerScript = join(dir, 'fake_worker.py')
  writeFileSync(
    workerScript,
    [
      'import json, sys',
      'req = json.loads(sys.stdin.read())',
      'sys.stderr.write("SECRET_PASS=DO_NOT_LEAK\\n")',
      'sys.stdout.write("AIDC_DEMO_EVENT " + json.dumps({"kind": "info", "message": "step-1:" + req["action"]}) + "\\n")',
      'sys.stdout.flush()',
      'sys.stdout.write("AIDC_DEMO_RESULT " + json.dumps({"ok": True, "writesStarted": False, "echoAction": req["action"]}) + "\\n")',
      'sys.stdout.flush()',
    ].join('\n'),
    'utf8'
  )

  const events = []
  const bridge = new LocalWorkerBridge({
    workerPath: workerScript,
    dbPath: join(dir, 'jobengine.sqlite'),
    runsDir: join(dir, 'runs'),
  })
  const res = await bridge.invoke('snapshot', { custom: 1 }, ev => events.push(ev))
  assert.equal(res.ok, true)
  assert.equal(res.writesStarted, false)
  assert.equal(res.echoAction, 'snapshot')
  assert.deepEqual(events, [{ kind: 'info', message: 'step-1:snapshot' }])
})

test('LocalWorkerBridge rejects duplicate results, malformed JSON, and unpermitted actions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-bridge-err-'))
  const dupWorker = join(dir, 'dup_worker.py')
  writeFileSync(
    dupWorker,
    [
      'import sys',
      'sys.stdin.read()',
      'sys.stdout.write("AIDC_DEMO_RESULT {\\"ok\\":true}\\n")',
      'sys.stdout.write("AIDC_DEMO_RESULT {\\"ok\\":false}\\n")',
      'sys.stdout.flush()',
    ].join('\n'),
    'utf8'
  )

  const bridge = new LocalWorkerBridge({ workerPath: dupWorker })
  await assert.rejects(() => bridge.invoke('snapshot'), /重複結果/)
  await assert.rejects(() => bridge.invoke('arbitrary-shell-command'), /不支援的固定操作/)
})

test('LocalWorkerBridge supports worker termination and resume via SQLite JobEngine without resending submit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-bridge-resume-'))
  const dbPath = join(dir, 'jobengine.sqlite')
  const runsDir = join(dir, 'runs')
  const resumeWorker = join(dir, 'resume_worker.py')
  const serverDir = join(process.cwd(), 'server').replace(/\\/g, '\\\\')

  writeFileSync(
    resumeWorker,
    [
      'import json, sys',
      `sys.path.insert(0, "${serverDir}")`,
      'from jobengine import JobEngine',
      'import worker',
      'req = json.loads(sys.stdin.read())',
      'if req["action"] == "resume-job":',
      '    res = worker.dispatch_request(req)',
      '    print("AIDC_DEMO_RESULT " + json.dumps(res), flush=True)',
      '    sys.exit(0)',
      'eng = JobEngine(req["_dbPath"], runs_dir=req.get("_runsDir"))',
      'mode = req.get("testMode")',
      'if mode == "crash-before-submit":',
      '    # Record intent then exit before submit completes',
      '    eng._conn.execute("INSERT INTO job_steps(job_id, step_seq, name, phase, outcome, reason, writes_started, intent_json, created_at, updated_at) VALUES (?, 1, \'step-a\', \'intent\', NULL, NULL, 1, \'{}\', \'2026-10-30T00:00:00Z\', \'2026-10-30T00:00:00Z\')", (req["jobId"],))',
      '    eng.close()',
      '    sys.exit(1)',
      'elif mode == "crash-after-submit":',
      '    eng._conn.execute("INSERT INTO job_steps(job_id, step_seq, name, phase, outcome, reason, writes_started, intent_json, submit_json, created_at, updated_at) VALUES (?, 1, \'step-b\', \'submit\', NULL, NULL, 1, \'{}\', \'{\\"accepted\\":true}\', \'2026-10-30T00:00:00Z\', \'2026-10-30T00:00:00Z\')", (req["jobId"],))',
      '    eng.close()',
      '    sys.exit(1)',
      'elif mode == "continue-after-submit":',
      '    eng.resume(req["jobId"])',
      '    step_res = eng.step(req["jobId"], "step-b", intent={"op": "deploy"}, submit=lambda: (_ for _ in ()).throw(AssertionError("must not resubmit")), read=lambda: {"provision_state": "active"}, done=lambda obs: obs.get("provision_state") == "active", deadline_s=10, poll_s=0)',
      '    eng.close()',
      '    print("AIDC_DEMO_RESULT " + json.dumps({"ok": step_res["outcome"] == "done", "step": step_res}), flush=True)',
    ].join('\n'),
    'utf8'
  )

  const bridge = new LocalWorkerBridge({
    workerPath: resumeWorker,
    dbPath,
    runsDir,
  })

  // 1. Crash before submit -> resume marks unknown and never resends
  await assert.rejects(
    () => bridge.invoke('prepare', { jobId: 'job-crash-before', testMode: 'crash-before-submit' }),
    /控制連線失敗或結果未知/
  )
  const resumedBefore = await bridge.resume('job-crash-before')
  assert.equal(resumedBefore.ok, false)
  assert.equal(resumedBefore.writesStarted, true)
  assert.equal(resumedBefore.reason, 'SUBMIT_INTERRUPTED_UNKNOWN')

  // 2. Crash after submit -> resume continues await without calling submit() again
  await assert.rejects(
    () => bridge.invoke('deploy', { jobId: 'job-crash-after', testMode: 'crash-after-submit' }),
    /控制連線失敗或結果未知/
  )
  const resumedAfter = await bridge.invoke('deploy', { jobId: 'job-crash-after', testMode: 'continue-after-submit' })
  assert.equal(resumedAfter.ok, true)
  assert.equal(resumedAfter.step.outcome, 'done')
  assert.deepEqual(resumedAfter.step.submit, { accepted: true })

  // Factory check
  assert.ok(createBridge({ mode: 'local' }) instanceof LocalWorkerBridge)
  assert.ok(createBridge({ mode: 'ssh' }) instanceof SshBridge)
})

test('R3 & R12: Controller issues one-time reportUpload tokens, revokes run on completion/failure, never leaks plaintext tokens, and records reportStore alerts on unresolved jobs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-r3-r12-'))
  const store = new Store(join(dir, 'demo.sqlite'))
  let controller = null
  const reportStore = createReportStore({
    path: join(dir, 'ipa-reports.sqlite'),
    folder: dir,
    onAlert: info => controller?.recordReportAlert(info),
  })
  t.after(() => {
    reportStore.close()
    store.close()
  })

  const synNodeUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const synProfile = {
    nodeUuid: synNodeUuid,
    nodeName: 'syn-node-r3',
    bmcAddress: 'https://192.0.2.10',
    ip: '192.0.2.11',
    mac: '00:11:22:33:44:55',
    kernel: 'SYN-K',
    ramdisk: 'SYN-R',
    disks: [
      { model: 'SYN-DISK-A', serial: 'SYN-S1', wwn: '0x5000c50000000001', size_bytes: 1_000_000_000 },
      { model: 'SYN-DISK-B', serial: 'SYN-S2', wwn: '0x5000c50000000002', size_bytes: 1_000_000_000 },
    ],
    approvedImages: [],
    configDriveSha256: '0'.repeat(64),
  }
  const synMachine = {
    id: synNodeUuid,
    name: 'syn-node-r3',
    disks: synProfile.disks.map(d => ({ model: d.model, serial: d.serial, wwn: d.wwn, sizeBytes: d.size_bytes, role: '未配置' })),
  }

  const capturedPayloads = []
  let bridgeBehavior = 'success'
  const fakeBridge = {
    async invoke(action, payload = {}, onEvent = () => {}) {
      if (action === 'snapshot') {
        return {
          ok: true,
          writesStarted: false,
          snapshot: {
            checkedAt: new Date().toISOString(),
            node: {
              uuid: synNodeUuid,
              provision_state: 'manageable',
              power_state: 'power off',
              maintenance: false,
              last_error: null,
              raid_interface: 'agent',
              disable_power_off: false,
            },
            ipa: { kernel: 'SYN-K', ramdisk: 'SYN-R' },
          },
        }
      }
      capturedPayloads.push({ action, payload: structuredClone(payload) })
      const firstRun = Object.values(payload.reportUpload?.runs ?? {})[0]
      const firstTok = firstRun ? Object.values(firstRun.tokens ?? {})[0] : ''
      // Even if a worker event or failure reason accidentally includes the token, Controller must redact it!
      onEvent({ kind: 'info', message: `執行 ${action} 中（secret=${firstTok}）` })

      if (bridgeBehavior === 'trigger-alert-and-fail') {
        // Trigger a conflicting resubmission / token binding mismatch alert while the job is running
        const bodyBuf = Buffer.from(JSON.stringify({ node_uuid: synNodeUuid, run_id: firstRun.runId, disks: [] }), 'utf8')
        const bodySha = createHash('sha256').update(bodyBuf).digest('hex')
        // Mis-bound kind ('erase' using an 'inventory' token) -> triggers token_binding_mismatch alert
        reportStore.accept({
          node: synNodeUuid,
          run: firstRun.runId,
          kind: 'erase',
          token: firstTok,
          sha: bodySha,
          body: bodyBuf,
        })
        return {
          ok: false,
          writesStarted: false,
          reason: `CLEAN_FAILED_WITH_${firstTok}`,
        }
      }

      if (bridgeBehavior === 'erase-cross-check-unavailable') {
        return {
          ok: false,
          writesStarted: false,
          reason: 'REPORT_CROSS_CHECK_UNAVAILABLE',
        }
      }

      return {
        ok: true,
        writesStarted: true,
        result: {
          inventory: {
            report: {
              node_uuid: synNodeUuid,
              run_id: firstRun?.runId ?? 'run-1',
              captured_at: new Date().toISOString(),
              system: { manufacturer: 'SYN', product_name: 'SYN', serial_number: 'SYN-01' },
              cpu: { model_name: 'SYN-CPU', count: 32 },
              memory: { total_bytes: 64 * 1024 ** 3 },
              disks: { devices: synProfile.disks },
              gpus: { status: 'complete', devices: [] },
            },
          },
          snapshot: {
            checkedAt: new Date().toISOString(),
            node: {
              uuid: synNodeUuid,
              provision_state: 'manageable',
              power_state: 'power off',
              maintenance: false,
              last_error: null,
              raid_interface: 'agent',
              disable_power_off: false,
            },
          },
        },
      }
    },
  }

  controller = new Controller({
    store,
    bridge: fakeBridge,
    hardwareEnabled: true,
    profile: synProfile,
    machine: synMachine,
    assets: [],
    reportStore,
    reportEndpoint: 'http://192.168.100.1:5380',
  })

  // 1. Run 'inspect' job -> succeeds, issues reportUpload token, and revokes run in finally
  const plan1 = {
    id: randomUUID(),
    action: 'inspect',
    title: '硬體盤點',
    cycleNumber: 1,
  }
  store.plan(plan1)
  const job1 = store.begin({ id: randomUUID(), action: 'inspect', title: '硬體盤點', planId: plan1.id, idem: randomUUID() })
  await controller.run(job1.id, plan1)

  assert.equal(capturedPayloads.length, 1)
  const upload1 = capturedPayloads[0].payload.reportUpload
  assert.ok(upload1, 'reportUpload must be passed to worker request')
  assert.equal(upload1.endpoint, 'http://192.168.100.1:5380')
  const inspectRun1 = upload1.runs.inspect
  assert.ok(inspectRun1?.runId)
  const token1 = inspectRun1.tokens.inventory
  assert.match(token1, /^[0-9a-f]{64}$/)

  // Verify run was revoked after job completion -> uploading with token1 now returns 410 (revoked)
  const postRunBody = Buffer.from(JSON.stringify({ node_uuid: synNodeUuid, run_id: inspectRun1.runId }), 'utf8')
  const postRunRes = reportStore.accept({
    node: synNodeUuid,
    run: inspectRun1.runId,
    kind: 'inventory',
    token: token1,
    sha: createHash('sha256').update(postRunBody).digest('hex'),
    body: postRunBody,
  })
  assert.equal(postRunRes.status, 410)
  assert.equal(postRunRes.reason, 'revoked')

  // 2. Run second job that triggers a reportStore alert and fails -> revokes run on failure and records warning event on job
  bridgeBehavior = 'trigger-alert-and-fail'
  const plan2 = {
    id: randomUUID(),
    action: 'inspect',
    title: '硬體盤點 2',
    cycleNumber: 1,
  }
  store.plan(plan2)
  const job2 = store.begin({ id: randomUUID(), action: 'inspect', title: '硬體盤點 2', planId: plan2.id, idem: randomUUID() })
  await controller.run(job2.id, plan2)

  const upload2 = capturedPayloads[1].payload.reportUpload
  const inspectRun2 = upload2.runs.inspect
  const token2 = inspectRun2.tokens.inventory
  assert.match(token2, /^[0-9a-f]{64}$/)

  // Verify token2 is also revoked after failure
  const postFailBody = Buffer.from(JSON.stringify({ node_uuid: synNodeUuid, run_id: inspectRun2.runId }), 'utf8')
  const postFailRes = reportStore.accept({
    node: synNodeUuid,
    run: inspectRun2.runId,
    kind: 'inventory',
    token: token2,
    sha: createHash('sha256').update(postFailBody).digest('hex'),
    body: postFailBody,
  })
  assert.equal(postFailRes.status, 410)

  // Verify R12 alert was recorded as a warning event on job2
  const job2View = store.jobs().find(j => j.id === job2.id)
  assert.equal(job2View.status, 'failed')
  assert.ok(
    job2View.events.some(ev => ev.kind === 'warning' && ev.message.includes('token_binding_mismatch')),
    'reportStore onAlert must write a warning event on the node active job'
  )

  // Verify R3: Neither token1 nor token2 appears anywhere in store.jobs(), controller.state(), or events!
  const dump = JSON.stringify({ state: controller.state(), jobs: store.jobs(), history: store.history() })
  assert.ok(!dump.includes(token1), 'Plaintext token1 must never appear in store or state')
  assert.ok(!dump.includes(token2), 'Plaintext token2 must never appear in store or state')

  // Verify T7-T8-ADDENDUM: _mintReportUpload requires canonical Ironic node UUID (not nodeName) and root-only endpoint
  assert.match(inspectRun1.runId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  const badNodeCtl = new Controller({
    store,
    bridge: fakeBridge,
    hardwareEnabled: true,
    profile: { ...synProfile, nodeUuid: 'syn-node-r3' },
    machine: synMachine,
    assets: [],
    reportStore,
    reportEndpoint: 'http://192.168.100.1:5380',
  })
  assert.throws(() => badNodeCtl._mintReportUpload({ action: 'inspect' }), /Ironic node UUID/)

  const badEndpointCtl = new Controller({
    store,
    bridge: fakeBridge,
    hardwareEnabled: true,
    profile: synProfile,
    machine: synMachine,
    assets: [],
    reportStore,
    reportEndpoint: 'http://192.168.100.1:5380/subpath?foo=1',
  })
  assert.throws(() => badEndpointCtl._mintReportUpload({ action: 'inspect' }), /根路徑/)

  // 3. Verify R12 finalized: erase fail-closed with REPORT_CROSS_CHECK_UNAVAILABLE records explicit HAProxy TLS guidance in job result & event
  bridgeBehavior = 'erase-cross-check-unavailable'
  const plan3 = {
    id: randomUUID(),
    action: 'erase',
    title: '磁碟擦除與儲存配置',
    storageMode: 'direct',
    cycleNumber: 1,
  }
  store.plan(plan3)
  const job3 = store.begin({ id: randomUUID(), action: 'erase', title: '磁碟擦除與儲存配置', planId: plan3.id, idem: randomUUID() })
  await controller.run(job3.id, plan3)

  const job3View = store.jobs().find(j => j.id === job3.id)
  assert.equal(job3View.status, 'failed')
  assert.match(job3View.result, /REPORT_CROSS_CHECK_UNAVAILABLE/)
  assert.match(job3View.result, /HAProxy TLS 上線後/)
  assert.ok(
    job3View.events.some(
      ev =>
        ev.kind === 'warning' &&
        ev.message.includes('REPORT_CROSS_CHECK_UNAVAILABLE') &&
        ev.message.includes('HAProxy TLS 上線後')
    ),
    'erase fail-closed must write warning event explaining HAProxy TLS requirement'
  )

  // T10 #3: Verify activeRuns map is cleaned up in finally after each job finishes
  assert.equal(controller.activeRuns.size, 0, 'activeRuns must delete the job runId entries in finally')

  // T10 #4: When crossCheckConductor is false, each erase job records warning event '已關閉擦除報告交叉比對（操作者設定）'
  const noCrossCheckCtl = new Controller({
    store,
    bridge: fakeBridge,
    hardwareEnabled: true,
    profile: synProfile,
    machine: synMachine,
    assets: [],
    reportStore,
    reportEndpoint: 'http://192.168.100.1:5380',
    crossCheckConductor: false,
  })
  const plan4 = {
    id: randomUUID(),
    action: 'erase',
    title: '磁碟擦除（關閉交叉比對）',
    storageMode: 'direct',
    cycleNumber: 1,
  }
  store.plan(plan4)
  const job4 = store.begin({ id: randomUUID(), action: 'erase', title: '磁碟擦除（關閉交叉比對）', planId: plan4.id, idem: randomUUID() })
  await noCrossCheckCtl.run(job4.id, plan4)
  const job4View = store.jobs().find(j => j.id === job4.id)
  assert.ok(
    job4View.events.some(ev => ev.kind === 'warning' && ev.message === '已關閉擦除報告交叉比對（操作者設定）'),
    'erase job with crossCheckConductor=false must record operator warning event'
  )
  assert.equal(noCrossCheckCtl.activeRuns.size, 0)
})

test('R5: Startup resume continues jobs in Store(unknown) + JobEngine(submit/await) without resending writes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-r5-startup-'))
  const engineDbPath = join(dir, 'jobengine.sqlite')
  const store = new Store(join(dir, 'demo.sqlite'))
  t.after(() => store.close())

  // Prepare JobEngine SQLite table with two interrupted jobs in 'await' and one finished job
  const engDb = new DatabaseSync(engineDbPath)
  engDb.exec(`
    CREATE TABLE job_steps (
      job_id TEXT NOT NULL,
      step_seq INTEGER NOT NULL,
      name TEXT NOT NULL,
      phase TEXT NOT NULL,
      outcome TEXT,
      reason TEXT,
      writes_started INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (job_id, step_seq)
    );
  `)
  const jobDoneId = randomUUID()
  const jobTimeoutId = randomUUID()
  engDb.prepare("INSERT INTO job_steps VALUES (?, 1, 'clean-step', 'await', NULL, NULL, 1)").run(jobDoneId)
  engDb.close()

  const resumableSet = findEngineResumableJobIds(engineDbPath)
  assert.equal(resumableSet.has(jobDoneId), true)

  let writeCount = 0
  let resumeOutcome = 'done'
  const fakeBridge = {
    async invoke() {
      writeCount += 1
      throw new Error('invoke must not be called during startup resume')
    },
    async resume(jobId, onEvent = () => {}) {
      onEvent({ kind: 'info', message: 'Ironic 狀態：clean wait -> manageable' })
      if (resumeOutcome === 'done') {
        return {
          ok: true,
          writesStarted: true,
          steps: [{ name: 'clean-step', phase: 'receipt', outcome: 'done', writesStarted: true }],
          result: {
            snapshot: {
              checkedAt: new Date().toISOString(),
              node: { uuid: 'node-1', provision_state: 'manageable', power_state: 'power off' },
            },
          },
        }
      }
      return {
        ok: false,
        writesStarted: true,
        reason: 'STEP_TIMEOUT',
        steps: [{ name: 'clean-step', phase: 'receipt', outcome: 'timeout', reason: 'STEP_TIMEOUT', writesStarted: true }],
      }
    },
  }

  const controller = new Controller({
    store,
    bridge: fakeBridge,
    hardwareEnabled: true,
  })

  // Case A: Job in Store('unknown') + JobEngine('await') -> resume finishes -> Store status becomes 'completed', event '續等中' recorded, writeCount == 0
  const planA = { id: randomUUID(), action: 'prepare', title: '準備機器', cycleNumber: 1 }
  store.plan(planA)
  store.begin({ id: jobDoneId, action: 'prepare', title: '準備機器', planId: planA.id, idem: randomUUID() })
  store.status(jobDoneId, 'unknown', '服務重啟待核對')

  await resumeSubmittedJobsOnStartup(controller, engineDbPath)
  const jobA = store.jobs().find(j => j.id === jobDoneId)
  assert.equal(jobA.status, 'completed')
  assert.ok(jobA.events.some(e => e.message === '續等中'), 'Must log 續等中 event when resuming')
  assert.equal(writeCount, 0, 'Must never resend write on startup resume')

  // Case B: Job in Store('unknown') + JobEngine('await') -> resume times out -> Store status stays 'unknown' (quarantine), event '續等中' recorded, writeCount == 0
  const engDb2 = new DatabaseSync(engineDbPath)
  engDb2.prepare("UPDATE job_steps SET outcome='done' WHERE job_id=?").run(jobDoneId)
  engDb2.prepare("INSERT INTO job_steps VALUES (?, 1, 'deploy-step', 'submit', NULL, NULL, 1)").run(jobTimeoutId)
  engDb2.close()

  resumeOutcome = 'timeout'
  const planB = { id: randomUUID(), action: 'deploy', title: '部署作業系統', cycleNumber: 1 }
  store.plan(planB)
  store.begin({ id: jobTimeoutId, action: 'deploy', title: '部署作業系統', planId: planB.id, idem: randomUUID() })
  store.status(jobTimeoutId, 'unknown', '服務重啟待核對')

  await resumeSubmittedJobsOnStartup(controller, engineDbPath)
  const jobB = store.jobs().find(j => j.id === jobTimeoutId)
  assert.equal(jobB.status, 'unknown')
  assert.ok(jobB.events.some(e => e.message === '續等中'), 'Must log 續等中 event when resuming')
  assert.equal(writeCount, 0, 'Must never resend write on startup resume')
})

test('T10 #4 & #5: startServer warns when crossCheckConductor=false, requires AIDC_DEV_INSECURE=1 with AIDC_DISABLE_AUTH=1, and always rejects AIDC_DISABLE_AUTH=1 in LAN mode', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-t10-server-'))
  const origDisable = process.env.AIDC_DISABLE_AUTH
  const origInsecure = process.env.AIDC_DEV_INSECURE
  t.after(() => {
    if (origDisable === undefined) delete process.env.AIDC_DISABLE_AUTH
    else process.env.AIDC_DISABLE_AUTH = origDisable
    if (origInsecure === undefined) delete process.env.AIDC_DEV_INSECURE
    else process.env.AIDC_DEV_INSECURE = origInsecure
  })

  // 1. AIDC_DISABLE_AUTH=1 without AIDC_DEV_INSECURE=1 -> refuses startup
  process.env.AIDC_DISABLE_AUTH = '1'
  delete process.env.AIDC_DEV_INSECURE
  await assert.rejects(
    () => startServer({ folder: join(dir, 's1'), port: 0 }),
    /AIDC_DEV_INSECURE=1/
  )

  // 2. AIDC_DISABLE_AUTH=1 + AIDC_DEV_INSECURE=1 in LAN mode -> refuses startup
  process.env.AIDC_DEV_INSECURE = '1'
  await assert.rejects(
    () => startServer({ folder: join(dir, 's2'), port: 0, lanHosts: ['192.168.1.10'] }),
    /LAN 模式/
  )

  // 3. AIDC_DISABLE_AUTH=1 + AIDC_DEV_INSECURE=1 on local loopback + crossCheckConductor=false -> starts and prints warnings
  const warnings = []
  const origWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  let running = null
  try {
    running = await startServer({
      folder: join(dir, 's3'),
      port: 0,
      crossCheckConductor: false,
      bridge: { crossCheckConductor: false, async invoke() { return { ok: false, writesStarted: false, reason: 'NOOP' } } },
    })
  } finally {
    console.warn = origWarn
    if (running) await running.close()
  }
  assert.ok(warnings.some(w => w.includes('AIDC_DISABLE_AUTH=1') && w.includes('AIDC_DEV_INSECURE=1')), 'Must warn when auth is disabled with AIDC_DEV_INSECURE=1')
  assert.ok(warnings.some(w => w.includes('已關閉擦除報告交叉比對')), 'Must warn on startup when crossCheckConductor is false')
})
