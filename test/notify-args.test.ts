// tg-notify's flags (src/notify-args.ts): --silent and --critical set the level; bad flags are refused.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseNotifyArgs } from '../src/notify-args.ts'

test('tg-notify flags: no flag is the default level; --silent and --critical set it', () => {
  assert.equal(parseNotifyArgs(['build', 'done']).level, 'default')
  assert.equal(parseNotifyArgs(['--silent', 'progress']).level, 'silent')
  assert.equal(parseNotifyArgs(['--critical', 'blocked']).level, 'critical')
  assert.deepEqual(parseNotifyArgs(['--silent', 'a', 'b']).words, ['a', 'b'], 'the level flag is not a word')
})

test('tg-notify flags: --silent with --critical is refused', () => {
  assert.throws(() => parseNotifyArgs(['--silent', '--critical', 'x']), /cannot be used together/)
  assert.throws(() => parseNotifyArgs(['--critical', '--silent', 'x']), /cannot be used together/)
})

test('tg-notify flags: the other flags still parse, with --file in both forms', () => {
  const a = parseNotifyArgs(['--raw', '--plain', '--silent', '--file', '/tmp/a.png', '--file=/tmp/b.png', 'done'])
  assert.equal(a.raw, true)
  assert.equal(a.plain, true)
  assert.equal(a.level, 'silent')
  assert.deepEqual(a.files, ['/tmp/a.png', '/tmp/b.png'])
  assert.deepEqual(a.words, ['done'])
  assert.throws(() => parseNotifyArgs(['--file']), /--file needs a path/)
})

test('tg-notify flags: --help and -h set help and send nothing', () => {
  assert.equal(parseNotifyArgs(['--help']).help, true)
  assert.equal(parseNotifyArgs(['-h']).help, true)
  assert.equal(parseNotifyArgs(['done']).help, false)
})

test('tg-notify flags: an unknown --option before the message is refused', () => {
  assert.throws(() => parseNotifyArgs(['--foo']), /unknown option: --foo/)
  assert.throws(() => parseNotifyArgs(['--raw', '--foo', 'x']), /unknown option: --foo/)
})

test('tg-notify flags: after the first message word, --options are words', () => {
  const a = parseNotifyArgs(['hello', '--foo'])
  assert.deepEqual(a.words, ['hello', '--foo'])
})
