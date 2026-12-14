// compact-guard: compacts this session, or runs one slash command in it, in process,
// for a host where nothing can type into the session (no tmux pane).
//
// Two file contracts, both under ~/.claude/state/ai-harness/mods/compact (or
// $AIH_COMPACT_MOD_ROOT), keyed by the lowercase sha256 of $.session.id():
//   requests/<key>.json   the context supervisor's save-state compaction. The mod claims it
//                         through the supervisor first (`python -m ai_harness.context_supervisor
//                         mod claim`), so the supervisor owns every state change, and reports
//                         a failed compaction back the same way.
//   inject/<key>/<use_case>.json  a prompt-injection library cc-mod request (`inject
//                         --target self` on a cc-mod host). The mod claims it through
//                         `python -m ai_harness.prompt_injection cc-mod claim`, which moves it
//                         out of its slot under the slot lock and records `consumed`, so a
//                         request runs at most once, even across a reload or a concurrent
//                         inject. The mod then writes inject/<key>/verdicts/<attempt_id>.json
//                         as `ran`, `skipped` or `failed`; a running turn hands it back with
//                         `cc-mod release` (`waiting`).

const VERSION = '0.3.1'
const TICK_MS = 5000
const PRESENCE_EVERY_MS = 300000
const BRIDGE_TIMEOUT_MS = 60000

let enabled = true
let busy = false
let draftSeen = null
let turnRunning = false
let lastPresence = -Infinity
const claimed = new Set()

async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function home($) {
  return (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
}

async function runtimeRoot($) {
  const override = await $.env.get('AIH_COMPACT_MOD_ROOT')
  return override || `${await home($)}/.claude/state/ai-harness/mods/compact`
}

async function readJson($, path) {
  try {
    const value = JSON.parse(await $.fs.read(path))
    return value && typeof value === 'object' && value.schema_version === 1 ? value : null
  } catch {
    return null
  }
}

async function writeJson($, path, value) {
  await $.fs.write(path, JSON.stringify({ schema_version: 1, ...value }) + '\n')
}

function message(error) {
  return String(error && error.message ? error.message : error).slice(0, 500)
}

function isExpired(request, now) {
  const deadline = Date.parse(request.expires_at)
  return !Number.isFinite(deadline) || now >= deadline
}

async function python($) {
  const roots = [
    await $.env.get('AI_HARNESS_ROOT'),
    (await $.env.get('PROJECTS_DIR')) ? `${await $.env.get('PROJECTS_DIR')}/ai-harness` : '',
    `${await home($)}/projects/ai-harness`,
  ]
  for (const root of roots) {
    if (!root) continue
    for (const candidate of [`${root}/.venv/bin/python`, `${root}/.venv/Scripts/python.exe`]) {
      if (await $.fs.exists(candidate)) return candidate
    }
  }
  return null
}

async function bridge($, args) {
  const interpreter = await python($)
  if (interpreter === null) return { exitCode: -1, stdout: 'no ai-harness interpreter' }
  return $.process.run([interpreter, '-m', 'ai_harness.context_supervisor', 'mod', ...args], {
    timeoutMs: BRIDGE_TIMEOUT_MS,
  })
}

function failureClass(error) {
  const text = message(error)
  if (text.includes('a turn is running') || text.includes('a turn is in flight')) return 'turn-running'
  if (text.includes('compaction is switched off')) return 'compaction-disabled'
  return 'other'
}

async function presence($, session, now) {
  lastPresence = now
  const { version } = await $.session.version()
  await bridge($, ['presence', '--session', session, '--mod-version', VERSION, '--cc-version', version])
}

async function compact($, args) {
  return args ? $.session.compact({ instructions: args }) : $.session.compact()
}

// The supervisor's save-state request: claim, then compact; a throw is reported back.
async function supervisorPass($, root, key, session, now) {
  const request = await readJson($, `${root}/requests/${key}.json`)
  if (!request || request.session_id !== session || isExpired(request, now)) return false
  const attempt = String(request.attempt_id)
  if (claimed.has(attempt)) return false
  claimed.add(attempt)
  const claim = await bridge($, ['claim', '--session', session, '--attempt', attempt])
  if (claim.exitCode !== 0) return false
  try {
    const result = await compact($, '')
    if (result.skip !== undefined) {
      await bridge($, ['report', '--session', session, '--attempt', attempt, '--failure', 'other', '--message', `skipped: ${result.skip}`])
      return false
    }
    $.ui.log(`compact-guard: compacted for save-state attempt ${attempt}`)
    return true
  } catch (error) {
    const failure = failureClass(error)
    if (failure === 'turn-running') claimed.delete(attempt)
    await bridge($, ['report', '--session', session, '--attempt', attempt, '--failure', failure, '--message', message(error)])
    return false
  }
}

async function libraryRequests($, dir, now) {
  let entries = []
  try {
    entries = await $.fs.list(dir)
  } catch {
    return []
  }
  const runnable = []
  for (const entry of entries) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
    const request = await readJson($, `${dir}/${entry.name}`)
    if (!request || typeof request.attempt_id !== 'string' || typeof request.command !== 'string') continue
    const verdict = await readJson($, `${dir}/verdicts/${request.attempt_id}.json`)
    if (verdict && verdict.attempt_id === request.attempt_id && verdict.state !== 'waiting') continue
    runnable.push(request)
  }
  // A /goal clear before the compaction, as the goal-unblock outlet sends them.
  return runnable.sort((a, b) => (a.command === 'compact') - (b.command === 'compact')
    || String(a.created_at).localeCompare(String(b.created_at)))
}

// The library's slot is changed only in Python under its lock: the mod's $.fs has no rename,
// so it claims through `python -m ai_harness.prompt_injection cc-mod claim`, which moves the
// request out of its slot (checking expiry then) and prints what it claimed. A request a
// newer inject replaced after this pass read it is refused here and never runs.
async function slot($, verb, request, session, detail) {
  const interpreter = await python($)
  if (interpreter === null) return { exitCode: -1, stdout: 'no ai-harness interpreter' }
  const args = ['-m', 'ai_harness.prompt_injection', 'cc-mod', verb, '--session', session,
    '--use-case', String(request.use_case), '--attempt', String(request.attempt_id)]
  if (detail) args.push('--detail', detail)
  return $.process.run([interpreter, ...args], { timeoutMs: BRIDGE_TIMEOUT_MS })
}

// A claim records `consumed` and takes the request out of its slot, so after it nothing runs
// the attempt again: an exit that did not run the command must close it as `failed`, or the
// library waits on a command that is not coming.
// Only while it still reads `consumed`: a `superseded` the library wrote stands.
async function abandon($, dir, seen, session, now, why) {
  const path = `${dir}/verdicts/${seen.attempt_id}.json`
  try {
    const current = await readJson($, path)
    if (current && current.state !== 'consumed') return
    await writeJson($, path, {
      attempt_id: seen.attempt_id, session_id: session, use_case: seen.use_case,
      state: 'failed', detail: message(why), at: new Date(now).toISOString(),
    })
  } catch (error) {
    $.ui.log(`compact-guard: could not record failed for attempt ${seen.attempt_id}: ${message(error)}`)
  }
}

async function libraryPass($, requests, dir, session, now, compacted) {
  for (const seen of requests) {
    if (seen.session_id !== session) continue
    const taken = await slot($, 'claim', seen, session, '')
    if (taken.exitCode !== 0) continue
    let request
    try {
      request = JSON.parse(taken.stdout)
    } catch {
      await abandon($, dir, seen, session, now, `the claim printed no request: ${String(taken.stdout).trim()}`)
      continue
    }
    const path = `${dir}/verdicts/${request.attempt_id}.json`
    // Recording the outcome is apart from producing it: a verdict write that throws after the
    // command ran leaves the claim's `consumed` verdict, which the library reads as
    // unconfirmed once the request expires, never as a command that failed.
    const verdict = async (state, detail) => {
      try {
        await writeJson($, path, {
          attempt_id: request.attempt_id, session_id: session, use_case: request.use_case,
          state, detail, at: new Date(now).toISOString(),
        })
      } catch (error) {
        $.ui.log(`compact-guard: could not record ${state} for attempt ${request.attempt_id}: ${message(error)}`)
      }
    }
    if (request.command === 'compact' && compacted && !request.args) {
      await verdict('ran', 'covered by the compaction this pass already ran')
      continue
    }
    let outcome
    try {
      if (request.command === 'compact') {
        const result = await compact($, request.args)
        if (result.skip !== undefined) {
          outcome = ['skipped', String(result.skip)]
        } else {
          compacted = true
          outcome = ['ran', '']
        }
      } else {
        await $.command.run({ command: request.command, args: request.args || '' })
        outcome = ['ran', '']
      }
    } catch (error) {
      if (failureClass(error) === 'turn-running') {
        let released
        try {
          released = await slot($, 'release', request, session, message(error))
        } catch (failure) {
          released = { exitCode: -1, stdout: message(failure) }
        }
        if (released.exitCode !== 0) {
          await abandon($, dir, request, session, now, `a turn was running and the hand-back failed: ${String(released.stdout).trim()}`)
        }
        continue
      }
      outcome = ['failed', message(error)]
    }
    await verdict(...outcome)
    if (outcome[0] === 'ran') {
      $.ui.log(`compact-guard: ran /${request.command} for attempt ${request.attempt_id}`)
    }
  }
  return compacted
}

async function draftBridge($, verb, text, args) {
  const interpreter = await python($)
  if (interpreter === null) return { exitCode: -1, stdout: 'no ai-harness interpreter' }
  return $.process.run([interpreter, '-m', 'ai_harness.prompt_injection', 'cc-mod-draft', verb, ...args], {
    stdin: text, timeoutMs: BRIDGE_TIMEOUT_MS,
  })
}

function parsed(result) {
  if (result.exitCode !== 0) return null
  try {
    return JSON.parse(result.stdout)
  } catch {
    return null
  }
}

async function hold($, why) {
  await $.ui.status(`compact-guard: waiting for your draft before compacting (${why})`)
  return null
}

const nothingToRestore = { restore: async () => undefined }

async function guardDraft($, session, due, now) {
  const { text } = await $.prompt.read()
  if (!text.trim()) {
    draftSeen = null
    return nothingToRestore
  }
  const decision = parsed(await draftBridge($, 'check', text, ['--use-case', due.useCase]))
  if (!decision) return hold($, 'the draft guard did not answer')
  if (decision.action === 'proceed') return nothingToRestore
  if (decision.action !== 'delete' && decision.action !== 'save') return hold($, decision.reason || decision.action)
  if (decision.action === 'save') {
    if (!draftSeen || draftSeen.text !== text) draftSeen = { text, since: now }
    const window = Number(decision.stable_window_seconds) * 1000
    if (now - draftSeen.since < window) {
      return hold($, `saved and cleared once unchanged for ${decision.stable_window_seconds}s`)
    }
  }
  let saved = null
  if (decision.action === 'save') {
    const result = await draftBridge($, 'save', text, ['--use-case', due.useCase, '--session', session, '--attempt', due.attempt])
    saved = parsed(result)
    if (!saved || typeof saved.path !== 'string') return hold($, `the draft could not be saved: ${message(result.stdout).trim()}`)
  }
  if ((await $.prompt.read()).text !== text) return hold($, 'the draft changed')
  const cleared = await $.prompt.fill({ text: '', mode: 'replace' })
  if (!cleared.isFilled) return hold($, 'the prompt box could not be cleared')
  draftSeen = null
  if (!saved) {
    $.ui.log(`compact-guard: deleted a trivial draft (${decision.reason}) before compacting`)
    return nothingToRestore
  }
  return {
    restore: async () => {
      if (decision.mode === 'keep-file') {
        $.ui.toast(`compact-guard: your draft was saved to ${saved.path}`)
        return
      }
      if ((await $.prompt.read()).text.trim()) {
        $.ui.toast(`compact-guard: you typed during the compaction; your earlier draft is saved at ${saved.path}`)
        return
      }
      const restored = await $.prompt.fill({ text, mode: 'replace' })
      if (!restored.isFilled) {
        $.ui.toast(`compact-guard: your draft could not be put back; it is saved at ${saved.path}`)
        return
      }
      $.ui.log(`compact-guard: restored your draft (saved at ${saved.path})`)
    },
  }
}

async function dueRequest($, root, key, session, requests, now) {
  const supervisor = await readJson($, `${root}/requests/${key}.json`)
  if (supervisor && supervisor.session_id === session && !isExpired(supervisor, now)
    && !claimed.has(String(supervisor.attempt_id))) {
    return { useCase: 'compact', attempt: String(supervisor.attempt_id) }
  }
  const live = requests.filter(r => r.session_id === session && !isExpired(r, now))
  if (!live.length) return null
  const first = live.find(r => r.command === 'compact') || live[0]
  return { useCase: String(first.use_case), attempt: String(first.attempt_id) }
}

async function pass($) {
  if (!enabled || busy) return
  busy = true
  try {
    const session = await $.session.id()
    const now = await $.clock.now()
    // Before the turn check: the supervisor reads presence during the save-state
    // turn itself, so a long turn that skipped this let the record go stale and the lifecycle
    // declined. A running turn holds only the requests below.
    if (now - lastPresence >= PRESENCE_EVERY_MS) await presence($, session, now)
    if (turnRunning) return
    const root = await runtimeRoot($)
    const key = await sha256(session)
    const libraryDir = `${root}/inject/${key}`
    const requests = await libraryRequests($, libraryDir, now)
    if (!requests.length && !(await $.fs.exists(`${root}/requests/${key}.json`))) return
    const due = await dueRequest($, root, key, session, requests, now)
    const guard = due ? await guardDraft($, session, due, now) : nothingToRestore
    if (guard === null) return
    try {
      const commands = requests.filter(r => r.command !== 'compact')
      const compactions = requests.filter(r => r.command === 'compact')
      await libraryPass($, commands, libraryDir, session, now, false)
      const compacted = await supervisorPass($, root, key, session, now)
      await libraryPass($, compactions, libraryDir, session, now, compacted)
    } finally {
      await guard.restore()
    }
  } finally {
    busy = false
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'compact-guard', description: 'Turn compact-guard off for this session', argumentHint: 'off', immediate: true })
    await presence($, await $.session.id(), await $.clock.now())
    $.clock.every(TICK_MS, () => { pass($).catch(() => undefined) })
    $.clock.after(0, () => { pass($).catch(() => undefined) })
    return started
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) turnRunning = true
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    turnRunning = false
    // Off the hook, not inside it: $.command.run rejects inside a hook the turn waits on.
    $.clock.after(0, () => { pass($).catch(() => undefined) })
    return result
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'compact-guard' }, async ($, e) => {
    if (e.args.trim() === 'off') {
      enabled = false
      return { text: 'compact-guard off for this session.' }
    }
    return { text: enabled ? 'compact-guard is on. /compact-guard off turns it off.' : 'compact-guard is off.' }
  }).catch(() => ({ text: 'compact-guard: command failed.' }))
}
