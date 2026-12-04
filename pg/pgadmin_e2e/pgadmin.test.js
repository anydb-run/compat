import { describe, expect, test } from 'bun:test'
import { cfgBuild } from './db.js'
import {
  CONSOLE_ALLOW_RE_LI,
  GUI_ENUM,
  GUI_PUBLICATION,
  GUI_ROLE,
  GUI_SEQUENCE,
  GUI_TABLE,
  GUI_TRIGGER,
  GUI_VIEW,
  consoleErrorSplit,
  gridCellLi,
  pgadminRun,
  treePathLi
} from './pgadmin_spec.js'

describe('console error filtering', () => {
  test('drops benign browser noise and keeps real errors', () => {
    const split = consoleErrorSplit(
      [
        'Failed to load resource: the server responded with a status of 401',
        'favicon.ico 404',
        'ResizeObserver loop limit exceeded',
        'Uncaught TypeError: x is not a function',
        'WebSocket connection closed'
      ],
      ['Uncaught ReferenceError: y is not defined']
    )
    expect(split.fatal).toEqual([
      'Uncaught TypeError: x is not a function',
      'Uncaught ReferenceError: y is not defined'
    ])
    expect(split.ignored.length).toBe(4)
    expect(CONSOLE_ALLOW_RE_LI.length).toBeGreaterThan(0)
  })

  test('keeps every page error even when no console error exists', () => {
    expect(consoleErrorSplit([], ['boom']).fatal).toEqual(['boom'])
  })
})

describe('object tree paths', () => {
  test('builds the expansion paths the spec walks', () => {
    const path = treePathLi('anydbd', 'anydb'),
      columns = [
        'anydbd',
        'Databases',
        'anydb',
        'Schemas',
        'public',
        'Tables',
        GUI_TABLE,
        'Columns'
      ]
    expect(path.columns).toEqual(columns)
    expect(path.tables.at(-1)).toBe('Tables')
    expect(path.views.at(-1)).toBe('Views')
    expect(path.sequences.at(-1)).toBe('Sequences')
    expect(path.publications.at(-1)).toBe('Publications')
    expect(path.types.at(-1)).toBe('Types')
    expect(path.triggers.at(-1)).toBe('Triggers')
    expect(path.login_roles).toEqual(['Login/Group Roles'])
    expect(GUI_TABLE).toBe('e2e_gui')
    expect(GUI_VIEW).toBe('e2e_gui_view')
    expect(GUI_SEQUENCE).toBe('e2e_gui_seq')
    expect(GUI_PUBLICATION).toBe('e2e_gui_pub')
    expect(GUI_ENUM).toBe('e2e_gui_mood')
    expect(GUI_TRIGGER).toBe('e2e_gui_trg')
    expect(GUI_ROLE).toBe('e2e_gui_role')
  })
})

describe('DataGrid cell extraction', () => {
  test('drops the row-number gutter so count(*) 0 is not the row index', () => {
    const state = [
      {
        cell_li: [
          { text: '1', gutter: true },
          { text: '0', gutter: false }
        ]
      }
    ]
    expect(gridCellLi(state, 1)).toEqual(['0'])
    expect(gridCellLi(state, 0)).toEqual(['0'])
  })

  test('realigns by header width when the gutter carries no class', () => {
    const state = [
      {
        cell_li: [
          { text: '1', gutter: false },
          { text: 'a', gutter: false },
          { text: 'b', gutter: false }
        ]
      }
    ]
    expect(gridCellLi(state, 2)).toEqual(['a', 'b'])
    expect(gridCellLi(state, 0)).toEqual(['1', 'a', 'b'])
  })
})

describe('live pgAdmin suite', () => {
  test.skipIf(process.env.PGADMIN_E2E !== '1')(
    'logs in, switches tenant, explains and inspects the tree',
    async () => {
      const report = await pgadminRun(cfgBuild(process.env))
      expect(report.console_error_li).toEqual([])
      expect(report.ok).toBe(true)
    },
    300000
  )
})
