import { describe, expect, it } from 'vitest'

import type { RunAttempt, RunReport, StageRun } from './api'
import { attemptReason, attemptStory, stageFailure, stageLines } from './attempts'

const attempt = (fields: Partial<RunAttempt>): RunAttempt => ({
  run_id: 'r1', started_at: '2026-11-29T06:00:00Z', finished_at: '2026-11-29T06:00:01Z', outcome: 'skipped', trigger: 'schedule',
  added: { documents: 0, derived: 0 }, subtracted: { vanished: 0, gone: 0, blocked: 0, errored: 0 }, ...fields,
} as RunAttempt)

describe('attemptReason', () => {
  // The sentences `schedule.rs` and `journal.rs` write; a reader is told what happened, not a process id.
  it('says what happened in place of the process the journal names', () => {
    expect(attemptReason('process 2456771 did not finish')).toBe('The process running it ended before it finished')
    expect(attemptReason('a run has been in flight since 0 minutes ago (pid 0)')).toBe('Skipped: another run was still going')
    expect(attemptReason('a run has been in flight since 3 minutes ago (pid 41, schedule `weekly-pull`)')).toBe("Skipped: the weekly-pull schedule's run was still going")
  })

  it('passes on a sentence it does not know, and has nothing to say of none', () => {
    expect(attemptReason('yt-dlp is not installed')).toBe('yt-dlp is not installed')
    expect(attemptReason()).toBe('')
  })
})

describe('attemptStory', () => {
  it('tells what was added first, then what could not be had, and why when nothing changed', () => {
    expect(attemptStory(attempt({ added: { documents: 74, derived: 0 }, subtracted: { vanished: 0, gone: 2, blocked: 0, errored: 1 } } as Partial<RunAttempt>))).toEqual({ gained: 'Added 74 documents', lost: '2 gone · 1 error' })
    expect(attemptStory(attempt({ detail: 'process 9 did not finish' }))).toEqual({ gained: 'The process running it ended before it finished', lost: '' })
    expect(attemptStory(attempt({}))).toEqual({ gained: 'Nothing new', lost: '' })
  })
})

const stage = (name: string, fields: Partial<StageRun> = {}): StageRun => ({ stage: name, status: 'ran', summary: '', new: 0, elapsed_secs: 0, ...fields })
const left = (name: string) => stage(name, { status: 'skipped', reason: '--skip', summary: '--skip' })
const report = (fields: Partial<RunReport>): RunReport => ({ sources: [], derive: [], new_documents: 0, new_chunks: 0, failed_stages: 0, elapsed_secs: 0, dry_run: false, ...fields })
const sourced = (source: string, stages: StageRun[]) => ({ source, kind: 'site' as const, target: `https://${source}.gov/`, stages, elapsed_secs: 1 })

describe('stageFailure', () => {
  it('lifts what a model server said out of the sentence it arrived in', () => {
    const error = 'https://openrouter.ai/api/v1/embeddings answered 429 Too Many Requests: {"error":{"message":"You exceeded your rate limits. Retry after 1 sec.","code":429}} — still failing after 3 attempts; stopping here, and the next run resumes'
    expect(stageFailure(error)).toEqual({
      what: 'https://openrouter.ai/api/v1/embeddings answered 429 Too Many Requests — still failing after 3 attempts; stopping here, and the next run resumes',
      said: 'You exceeded your rate limits. Retry after 1 sec.',
    })
  })

  it('leaves an error with no answer in it as it is', () => {
    expect(stageFailure('yt-dlp is not installed')).toEqual({ what: 'yt-dlp is not installed' })
    expect(stageFailure('could not parse {half a brace')).toEqual({ what: 'could not parse {half a brace' })
  })
})

describe('stageLines', () => {
  it('gives one source\'s stages as they are, then the stages done for the corpus', () => {
    const lines = stageLines(report({
      sources: [sourced('tampa', [left('discover'), stage('collect', { summary: '74 acquired · 74 changed', new: 74, elapsed_secs: 90 })])],
      derive: [stage('extract', { summary: '74 documents', new: 74, elapsed_secs: 12 }), stage('embed', { status: 'failed', error: 'no server', summary: '' })],
    }))
    expect(lines).toEqual([
      { stage: 'discover', status: 'skipped', says: 'Not part of this run', seconds: 0, error: undefined },
      { stage: 'collect', status: 'ran', says: '74 acquired · 74 changed', seconds: 90, error: undefined },
      { stage: 'extract', status: 'ran', says: '74 documents', seconds: 12, error: undefined },
      { stage: 'embed', status: 'failed', says: 'Failed', seconds: 0, error: 'no server' },
    ])
  })

  it('folds several sources into a line a stage: how many it ran for, failed for and left out', () => {
    const lines = stageLines(report({ sources: [
      sourced('tampa', [left('discover'), stage('collect', { new: 74, elapsed_secs: 60 })]),
      sourced('largo', [left('discover'), stage('collect', { status: 'failed', error: 'blocked', elapsed_secs: 5 })]),
      sourced('gulfport', [left('discover'), left('collect')]),
    ] }))
    expect(lines).toEqual([
      { stage: 'discover', status: 'skipped', says: 'Not part of this run', seconds: 0 },
      { stage: 'collect', status: 'failed', says: '1 source · 74 new · 1 failed · 1 left out', seconds: 65 },
    ])
  })
})
