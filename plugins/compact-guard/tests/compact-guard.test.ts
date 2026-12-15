import { expect, mock, test } from 'claude-code/testing'

const HOME = '/var/u'
const SESSION = '11111111-2222-3333-4444-555555555555'
const ROOT = `${HOME}/.claude/state/ai-harness/mods/compact`
const PYTHON = `${HOME}/projects/ai-harness/.venv/bin/python`
const NOW = Date.parse('2026-11-17T12:00:00Z')
let currentClock

// On Windows the runtime hands a handler its own form of the path the mod asked for
// (`/var/u/x` arrives as `C:\var\u\x`), so the in-memory file system keys on the POSIX form.
function posix(path) {
  return path.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')
}

async function sessionKey() {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SESSION))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

function iso(ms) {
  return new Date(ms).toISOString()
}

async function world(on, options = {}) {
  const files = new Map(Object.entries(options.files || {}))
  files.set(PYTHON, '')
  const calls = { compact: [], commands: [], bridge: [], slot: [], writes: [], draft: [], fills: [], toasts: [], order: [] }
  const box = { text: options.draft || '' }
  const clock = mock.clock(on, { now: NOW })
  currentClock = clock
  const dir = `${ROOT}/inject/${await sessionKey()}`
  const claimed = new Map()
  const verdict = (attempt, state, detail) => {
    const value = { schema_version: 1, attempt_id: attempt, session_id: SESSION, state, detail }
    files.set(`${dir}/verdicts/${attempt}.json`, JSON.stringify(value))
    calls.writes.push({ path: `${dir}/verdicts/${attempt}.json`, value })
  }
  // `python -m ai_harness.prompt_injection cc-mod claim|release`, as cc_mod.py does it: the
  // slot file is the request only while it still names that attempt.
  const slot = (verb, useCase, attempt) => {
    const path = `${dir}/${useCase}.json`
    const current = files.has(path) ? JSON.parse(files.get(path)) : null
    if (verb === 'claim') {
      if (!current || current.attempt_id !== attempt) return [3, 'not-in-slot']
      files.delete(path)
      claimed.set(attempt, current)
      if (Date.parse(current.expires_at) <= NOW) {
        verdict(attempt, 'expired', `expired at ${current.expires_at}`)
        return [3, 'expired']
      }
      verdict(attempt, 'consumed', '')
      return [0, JSON.stringify(current)]
    }
    if (current) {
      verdict(attempt, 'superseded', `replaced by ${current.attempt_id} while waiting`)
      return [3, 'superseded']
    }
    files.set(path, JSON.stringify(claimed.get(attempt)))
    verdict(attempt, 'waiting', '')
    return [0, 'waiting']
  }
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? HOME : undefined }))
  on('session.id', () => ({ value: SESSION }))
  on('session.version', () => ({ value: { version: '2.1.326', base: '2.1.326', builtAt: '' } }))
  on('prompt.read', () => {
    // Where a concurrent `inject` lands: after the mod read the slot, before it claims.
    if (options.onPromptRead) options.onPromptRead(files, verdict)
    return { value: { text: box.text, cursor: 0 } }
  })
  on('prompt.fill', (_, e) => {
    calls.fills.push(e.text)
    calls.order.push(`fill:${e.text}`)
    if (options.fillRefused) return { isFilled: false, cause: 'dialog' }
    box.text = e.text
    return { isFilled: true }
  })
  on('ui.toast', (_, e) => {
    calls.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('fs.exists', (_, e) => {
    const path = posix(e.path)
    return { value: files.has(path) || [...files.keys()].some(p => p.startsWith(`${path}/`)) }
  })
  on('fs.read', (_, e) => (files.has(posix(e.path)) ? { value: files.get(posix(e.path)) } : { deny: 'missing' }))
  let writeFailures = options.verdictWriteFailures || 0
  on('fs.write', (_, e) => {
    const path = posix(e.path)
    if (writeFailures > 0 && path.includes('/verdicts/')) {
      writeFailures -= 1
      throw new Error('disk full')
    }
    files.set(path, e.text)
    calls.writes.push({ path, value: JSON.parse(e.text) })
    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    const dir = posix(e.path)
    const names = [...files.keys()]
      .filter(p => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/'))
      .map(p => ({ name: p.slice(dir.length + 1), kind: 'file', size: 1, mtimeMs: 0, isLink: false }))
    return names.length ? { value: names } : { deny: 'missing' }
  })
  const ran = (exitCode, stdout) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  on('process.run', (_, e) => {
    if (e.argv[3] === 'cc-mod-draft') {
      const verb = e.argv[4]
      const stdin = (e.init && e.init.stdin) || ''
      calls.draft.push({ verb, argv: e.argv.slice(5), stdin })
      calls.order.push(`draft-${verb}`)
      if (verb === 'save') {
        if (options.saveRefused) return ran(3, 'write-failed:OSError')
        return ran(0, JSON.stringify({ draft_id: 'd1', path: '/state/prompt-drafts/s/guard/d1.md', sha256: 'x' }))
      }
      const squeezed = stdin.replace(/\s/g, '')
      const action = options.draftAction
        || (!squeezed ? 'proceed' : options.draftMode === 'disabled' ? 'hold'
          : squeezed.length < 5 ? 'delete' : 'save')
      return ran(0, JSON.stringify({
        action, reason: null, mode: options.draftMode || 'restore', chars: squeezed.length,
        stable_window_seconds: 30, invalid: [],
      }))
    }
    if (e.argv[2] === 'ai_harness.prompt_injection') {
      const [, , , , verb, , , , useCase, , attempt] = e.argv
      calls.slot.push([verb, attempt])
      const [code, out] = slot(verb, useCase, attempt)
      if (verb === 'claim' && code === 0 && options.claimStdout !== undefined) return ran(0, options.claimStdout)
      return ran(code, out)
    }
    calls.bridge.push(e.argv.slice(4))
    const verb = e.argv[4]
    return ran(verb === 'claim' ? (options.claimExit ?? 0) : 0, '')
  })
  on('session.compact', (_, e) => {
    calls.compact.push(e)
    calls.order.push('compact')
    if (options.typedDuringCompact !== undefined) box.text = options.typedDuringCompact
    if (options.compactThrows) throw new Error(options.compactThrows)
    return options.compactSkip ? { skip: options.compactSkip } : { messages: [{ role: 'user', text: 'summary', toolUses: [] }] }
  })
  on('command.run', (_, e) => {
    calls.commands.push({ command: e.command, args: e.args })
    return { text: 'ran' }
  })
  on('turn.complete', () => ({ text: '' }))
  return { files, calls, clock, box }
}

async function libraryRequest(useCase, command, args, attempt, { expiresIn = 600000 } = {}) {
  const key = await sessionKey()
  return [`${ROOT}/inject/${key}/${useCase}.json`, JSON.stringify({
    schema_version: 1, session_id: SESSION, attempt_id: attempt, use_case: useCase,
    command, args, created_at: iso(NOW - 1000), expires_at: iso(NOW + expiresIn),
  })]
}

async function verdicts(files, attempt) {
  const key = await sessionKey()
  const text = files.get(`${ROOT}/inject/${key}/verdicts/${attempt}.json`)
  return text ? JSON.parse(text) : null
}

// The mod runs its pass on a zero-delay timer after turn.complete; the mocked clock holds
// that timer until the test moves it.
async function endTurn($, agentId) {
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer', ...(agentId ? { agentId } : {}) })
  await currentClock.advance(0)
}

test('a fresh compact request at the main turn.complete compacts once and records ran', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'a1')
  const { files, calls } = await world(on, { files: { [path]: body } })
  await endTurn($)
  expect(calls.compact.length).toBe(1)
  expect(calls.writes.map(w => w.value.state)).toEqual(['consumed', 'ran'])
  expect((await verdicts(files, 'a1')).state).toBe('ran')
  await endTurn($)
  expect(calls.compact.length).toBe(1)
})

test('a consumed request does nothing', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'a2')
  const key = await sessionKey()
  const consumed = JSON.stringify({ schema_version: 1, attempt_id: 'a2', state: 'consumed' })
  const { calls } = await world(on, { files: { [path]: body, [`${ROOT}/inject/${key}/verdicts/a2.json`]: consumed } })
  await endTurn($)
  expect(calls.compact.length).toBe(0)
  expect(calls.writes.length).toBe(0)
})

test('an expired request does nothing and records why', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'a3', { expiresIn: -1 })
  const { files, calls } = await world(on, { files: { [path]: body } })
  await endTurn($)
  expect(calls.compact.length).toBe(0)
  const verdict = await verdicts(files, 'a3')
  expect(verdict.state).toBe('expired')
  expect(verdict.detail).toContain('expired at')
})

test('a subagent turn.complete does nothing', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'a4')
  const { calls } = await world(on, { files: { [path]: body } })
  await endTurn($, 'agent-1')
  expect(calls.compact.length).toBe(0)
  expect(calls.writes.length).toBe(0)
})

test('a /goal clear request goes through command.run, before the compaction', async ($, on) => {
  const [goalPath, goalBody] = await libraryRequest('goal-clear', 'goal', 'clear', 'g1')
  const [compactPath, compactBody] = await libraryRequest('compact', 'compact', '', 'c1')
  const { files, calls } = await world(on, { files: { [compactPath]: compactBody, [goalPath]: goalBody } })
  await endTurn($)
  expect(calls.commands).toEqual([{ command: 'goal', args: 'clear' }])
  expect(calls.compact.length).toBe(1)
  expect(calls.writes.map(w => w.value.attempt_id)).toEqual(['g1', 'g1', 'c1', 'c1'])
  expect((await verdicts(files, 'g1')).state).toBe('ran')
})

test('a request waits while a main-loop turn runs and runs at its turn.complete', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'a5')
  const clockless = await world(on, { files: { [path]: body } })
  on('command.register', () => ({ value: { command: 'compact-guard' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'work', turnId: 't1' })
  await clockless.clock.advance(20000)
  expect(clockless.calls.compact.length).toBe(0)
  await endTurn($)
  expect(clockless.calls.compact.length).toBe(1)
})

test('a hook veto is recorded as skipped with its reason', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'a6')
  const { files } = await world(on, { files: { [path]: body }, compactSkip: 'off' })
  await endTurn($)
  const verdict = await verdicts(files, 'a6')
  expect(verdict.state).toBe('skipped')
  expect(verdict.detail).toBe('off')
})

test('a draft in the composer holds every request', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'a7')
  const { calls } = await world(on, { files: { [path]: body }, draft: 'half a sentence' })
  await endTurn($)
  expect(calls.compact.length).toBe(0)
  expect(calls.writes.length).toBe(0)
})

async function supervisorRequest(attempt, expiresIn = 600000) {
  const key = await sessionKey()
  return [`${ROOT}/requests/${key}.json`, JSON.stringify({
    schema_version: 1, session_id: SESSION, key: 'k', attempt_id: attempt,
    bound_at: iso(NOW - 1000), expires_at: iso(NOW + expiresIn),
  })]
}

test('a supervisor request is claimed before the compaction, and the library /compact it covers is not run again', async ($, on) => {
  const [path, body] = await supervisorRequest('s1')
  const [libraryPath, libraryBody] = await libraryRequest('compact', 'compact', '', 'c2')
  const { files, calls } = await world(on, { files: { [path]: body, [libraryPath]: libraryBody } })
  await endTurn($)
  const claims = calls.bridge.filter(args => args[0] === 'claim')
  expect(claims).toEqual([['claim', '--session', SESSION, '--attempt', 's1']])
  expect(calls.compact.length).toBe(1)
  expect((await verdicts(files, 'c2')).detail).toContain('covered')
})

test('a refused claim never compacts', async ($, on) => {
  const [path, body] = await supervisorRequest('s2')
  const { calls } = await world(on, { files: { [path]: body }, claimExit: 3 })
  await endTurn($)
  expect(calls.compact.length).toBe(0)
})

test('a compaction that throws after a claim is reported, and not compacted again', async ($, on) => {
  const [path, body] = await supervisorRequest('s3')
  const { calls } = await world(on, { files: { [path]: body }, compactThrows: 'boom' })
  await endTurn($)
  await endTurn($)
  const reports = calls.bridge.filter(args => args[0] === 'report')
  expect(reports.length).toBe(1)
  expect(reports[0].slice(0, 6)).toEqual(['report', '--session', SESSION, '--attempt', 's3', '--failure'])
  expect(reports[0][6]).toBe('other')
  expect(calls.compact.length).toBe(1)
})

test('session start records presence through the supervisor bridge', async ($, on) => {
  const { calls } = await world(on)
  on('command.register', () => ({ value: { command: 'compact-guard' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(calls.bridge[0]).toEqual(['presence', '--session', SESSION, '--mod-version', '0.3.1', '--cc-version', '2.1.326'])
})

// The supervisor asks whether the mod is loaded DURING the save-state turn, and
// reads a presence record older than presence_ttl_seconds (900 s) as absent. A long turn
// must therefore keep refreshing presence, or the lifecycle declines with reason=tmux-version.
test('a main-loop turn longer than the presence cadence still refreshes presence', async ($, on) => {
  const { calls, clock } = await world(on)
  on('command.register', () => ({ value: { command: 'compact-guard' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'save-state', turnId: 't1' })
  await clock.advance(600000)
  const presences = calls.bridge.filter(args => args[0] === 'presence')
  expect(presences.length).toBeGreaterThanOrEqual(2)
  expect(calls.compact.length).toBe(0)
})

test('/compact-guard off stops every later request', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'a8')
  const { calls } = await world(on, { files: { [path]: body } })
  const answer = await $.command.run({ command: 'compact-guard', args: 'off' })
  expect(answer.text).toBe('compact-guard off for this session.')
  await endTurn($)
  expect(calls.compact.length).toBe(0)
})

// The review's interleaving: the pass reads request A, then (while it awaits prompt.read)
// an inject replaces A with B in the slot and closes A as superseded. A must never run; B
// runs once, on the next pass.
async function replacedMidPass(on, useCase, command, args) {
  const [path, bodyA] = await libraryRequest(useCase, command, args, 'old-a')
  const [, bodyB] = await libraryRequest(useCase, command, args, 'new-b')
  let swapped = false
  return world(on, {
    files: { [path]: bodyA },
    onPromptRead: (files, verdict) => {
      if (swapped) return
      swapped = true
      files.set(path, bodyB)
      verdict('old-a', 'superseded', 'replaced by new-b')
    },
  })
}

test('a compaction replaced after the pass read it runs only the replacement, once', async ($, on) => {
  const { files, calls } = await replacedMidPass(on, 'compact', 'compact', '')
  await endTurn($)
  await endTurn($)
  await endTurn($)
  expect(calls.compact.length).toBe(1)
  expect((await verdicts(files, 'old-a')).state).toBe('superseded')
  expect((await verdicts(files, 'new-b')).state).toBe('ran')
  expect(calls.slot).toEqual([['claim', 'old-a'], ['claim', 'new-b']])
})

test('a /goal clear replaced after the pass read it runs only the replacement, once', async ($, on) => {
  const { files, calls } = await replacedMidPass(on, 'goal-clear', 'goal', 'clear')
  await endTurn($)
  await endTurn($)
  expect(calls.commands).toEqual([{ command: 'goal', args: 'clear' }])
  expect((await verdicts(files, 'old-a')).state).toBe('superseded')
  expect((await verdicts(files, 'new-b')).state).toBe('ran')
})

for (const [useCase, command, args, attempt] of [['compact', 'compact', '', 'w1'], ['goal-clear', 'goal', 'clear', 'w2']]) {
  test(`a /${command} that ran but whose verdict write failed is not recorded as failed`, async ($, on) => {
    const [path, body] = await libraryRequest(useCase, command, args, attempt)
    const { files, calls } = await world(on, { files: { [path]: body }, verdictWriteFailures: 1 })
    await endTurn($)
    const runs = command === 'compact' ? calls.compact.length : calls.commands.length
    expect(runs).toBe(1)
    expect(calls.writes.map(w => w.value.state)).toEqual(['consumed'])
    expect((await verdicts(files, attempt)).state).toBe('consumed')
    await endTurn($)
    expect(command === 'compact' ? calls.compact.length : calls.commands.length).toBe(1)
  })
}

const STILL = 31000
const SAVED = '/state/prompt-drafts/s/guard/d1.md'

test('a trivial draft is deleted and the compaction runs on that pass', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 't1')
  const { files, calls, box } = await world(on, { files: { [path]: body }, draft: 'x' })
  await endTurn($)
  expect(calls.draft.map(d => d.verb)).toEqual(['check'])
  expect(calls.draft[0].argv).toEqual(['--use-case', 'compact'])
  expect(calls.draft[0].stdin).toBe('x')
  expect(calls.order).toEqual(['draft-check', 'fill:', 'compact'])
  expect(box.text).toBe('')
  expect((await verdicts(files, 't1')).state).toBe('ran')
})

test("a person's draft waits for the stable window, then is saved, cleared, compacted and put back", async ($, on) => {
  const draft = 'please refactor the loader next'
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r1')
  const { files, calls, clock, box } = await world(on, { files: { [path]: body }, draft })
  await endTurn($)
  expect(calls.compact.length).toBe(0)
  expect(calls.fills).toEqual([])
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.compact.length).toBe(1)
  const save = calls.draft.find(d => d.verb === 'save')
  expect(save.stdin).toBe(draft)
  expect(save.argv).toEqual(['--use-case', 'compact', '--session', SESSION, '--attempt', 'r1'])
  expect(calls.order.slice(-4)).toEqual(['draft-save', 'fill:', 'compact', `fill:${draft}`])
  expect(box.text).toBe(draft)
  expect((await verdicts(files, 'r1')).state).toBe('ran')
})

test('a draft that changed inside the window restarts it', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r2')
  const { calls, clock, box } = await world(on, { files: { [path]: body }, draft: 'first version of it' })
  await endTurn($)
  await clock.advance(20000)
  box.text = 'second version of it'
  await endTurn($)
  await clock.advance(20000)
  await endTurn($)
  expect(calls.compact.length).toBe(0)
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.compact.length).toBe(1)
  expect(box.text).toBe('second version of it')
})

test('the supervisor save-state compaction goes through the same draft guard', async ($, on) => {
  const draft = 'a note to myself about the plan'
  const [path, body] = await supervisorRequest('s9')
  const { calls, clock, box } = await world(on, { files: { [path]: body }, draft })
  await endTurn($)
  expect(calls.compact.length).toBe(0)
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.compact.length).toBe(1)
  expect(calls.draft.find(d => d.verb === 'save').argv).toEqual(['--use-case', 'compact', '--session', SESSION, '--attempt', 's9'])
  expect(box.text).toBe(draft)
})

test('a draft the store refused to save is never cleared and the compaction waits', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r3')
  const { calls, clock, box } = await world(on, { files: { [path]: body }, draft: 'do not lose this text', saveRefused: true })
  await endTurn($)
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.fills).toEqual([])
  expect(calls.compact.length).toBe(0)
  expect(box.text).toBe('do not lose this text')
})

test('a guard switched off for the use case holds the request with the draft untouched', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r4')
  const { calls, clock } = await world(on, { files: { [path]: body }, draft: 'a real sentence here', draftMode: 'disabled' })
  await endTurn($)
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.fills).toEqual([])
  expect(calls.compact.length).toBe(0)
})

test('keep-file mode saves and clears the draft, compacts, and names the file instead of putting it back', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r5')
  const { calls, clock, box } = await world(on, { files: { [path]: body }, draft: 'keep this one in a file', draftMode: 'keep-file' })
  await endTurn($)
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.compact.length).toBe(1)
  expect(box.text).toBe('')
  expect(calls.toasts.some(t => t.includes(SAVED))).toBe(true)
})

test('text typed during the compaction is never overwritten; the saved draft is named', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r6')
  const { calls, clock, box } = await world(on, { files: { [path]: body }, draft: 'the older draft text', typedDuringCompact: 'new words' })
  await endTurn($)
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.compact.length).toBe(1)
  expect(box.text).toBe('new words')
  expect(calls.toasts.some(t => t.includes(SAVED))).toBe(true)
})

test('a box that refuses the clear holds the compaction with the draft in place', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r10')
  const { calls, clock, box } = await world(on, { files: { [path]: body }, draft: 'a draft I am writing', fillRefused: true })
  await endTurn($)
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.compact.length).toBe(0)
  expect(calls.fills).toEqual([''])
  expect(box.text).toBe('a draft I am writing')
})

test('a compaction that throws still puts the draft back', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r7')
  const { calls, clock, box } = await world(on, { files: { [path]: body }, draft: 'restore me after a failure', compactThrows: 'boom' })
  await endTurn($)
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.compact.length).toBe(1)
  expect(box.text).toBe('restore me after a failure')
})

test('a draft holding a paste placeholder is held, never cleared', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r8')
  const { calls, clock } = await world(on, { files: { [path]: body }, draft: '[Pasted text #1 +40 lines] fix this', draftAction: 'hold' })
  await endTurn($)
  await clock.advance(STILL)
  await endTurn($)
  expect(calls.fills).toEqual([])
  expect(calls.compact.length).toBe(0)
})

test('an expired request never touches the draft', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'r9', { expiresIn: -1 })
  const { calls } = await world(on, { files: { [path]: body }, draft: 'x' })
  await endTurn($)
  expect(calls.draft).toEqual([])
  expect(calls.fills).toEqual([])
})

// Measured on a Windows host: an attempt read `consumed` for over 17 minutes, with no
// compaction and no later verdict. The claim had moved the request out of its slot, so a
// pass that then dropped it without a verdict left an attempt nothing would ever run again,
// which the library reads as a compaction still on its way.
test('a claim whose output is not the request it took records failed and never compacts', async ($, on) => {
  const [path, body] = await libraryRequest('compact', 'compact', '', 'k1')
  const { files, calls } = await world(on, { files: { [path]: body }, claimStdout: 'WARNING: something\n{"attempt_id": "k1"' })
  await endTurn($)
  expect(calls.compact.length).toBe(0)
  const verdict = await verdicts(files, 'k1')
  expect(verdict.state).toBe('failed')
  expect(verdict.detail).toContain('WARNING: something')
  await endTurn($)
  expect(calls.compact.length).toBe(0)
})
