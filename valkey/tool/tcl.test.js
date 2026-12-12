import { expect, test } from 'bun:test'
import { tclParse, wordLiteral } from './tcl.js'
import { caseCollect } from './tclEval.js'
import { exprEval } from './tclExpr.js'
import { caseReason } from './valkeyCap.js'
import { listFormat, listParse } from './tclValue.js'

const WORD_LEN = 0,
  NAME = 0,
  TEXT = 1,
  STATUS = 2,
  REASON = 3,
  firstCommand = (src) => tclParse(src)[0],
  caseReasonOf = (body_src) => {
    const script = tclParse(`start_server {tags {t}} {\n test "case" {\n${body_src}\n } {}\n}`)
    const collected = caseCollect(script, 'unit.tcl')
    return caseReason(collected.case_li[0], collected.proc_li)
  }

test('parses comments, braces and quoted substitutions', () => {
  const script = tclParse('# comment\nset x "a$b [expr {1+2}]"\nset y {braced $x}')
  expect(script.length).toBe(2)
  expect(wordLiteral(firstCommand('set y {braced $x}').word_li[2])).toBe('braced $x')
  expect(wordLiteral(firstCommand('set x "q"').word_li[2])).toBe('q')
})

test('keeps a single colon outside a variable name', () => {
  const command = firstCommand('set label $pop:value')
  const word = command.word_li[2]
  expect(word.part_li[WORD_LEN].kind).toBe(2)
  expect(word.part_li[WORD_LEN].name).toBe('pop')
  expect(word.part_li[TEXT].text).toBe(':value')
})

test('splits {*} expansion from the following word', () => {
  const command = firstCommand('r eval {*}$args')
  expect(command.word_li.length).toBe(4)
  expect(wordLiteral(command.word_li[2])).toBe('*')
})

test('evaluates expressions with empty and list substitutions', () => {
  const env = {
    var: (name) => (name === 'x' ? '' : name === 'list' ? 'a b' : ''),
    cmd: () => ''
  }
  expect(exprEval('$x ne "value"', env)).toBe(1)
  expect(exprEval('$list eq "a b"', env)).toBe(1)
})

test('collects cases from servers, tags and foreach loops', () => {
  const script = tclParse(`
start_server {tags {server}} {
  proc helper {} { return ok }
  foreach value {one two} {
    test "case $value" { set x 1 } {1} {needs:debug}
  }
}`)
  const collected = caseCollect(script, 'unit.tcl')
  expect(collected.error_li).toEqual([])
  expect(collected.case_li.length).toBe(2)
  expect(collected.case_li[NAME].tag_li).toContain('server')
  expect(collected.case_li[NAME].tag_li).toContain('needs:debug')
  expect(collected.proc_li.length).toBe(1)
})

test('marks DEBUG and CONFIG SET cases as skipped', () => {
  expect(caseReasonOf('r debug object key')).toBe('requires DEBUG')
  expect(caseReasonOf('r config set maxmemory 1')).toBe('requires CONFIG SET')
  expect(caseReasonOf('r get key')).toBeNull()
})

test('round-trips Tcl lists', () => {
  const item_li = ['a', 'b c', '{}', 'x']
  expect(listParse(listFormat(item_li))).toEqual(item_li)
})

test('reports an unclassified command as a skip reason', () => {
  expect(caseReasonOf('r nosuchcommand key')).toBe('requires command NOSUCHCOMMAND')
})
