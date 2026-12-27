import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { SchemaManifest, SchemaTableManifest } from '../src/index.js'
import { compareSchemaManifest, migrationChecksum } from '../src/index.js'

const movements: SchemaTableManifest = {
  columns: { id: { type: 'text', nullable: false }, memo: { type: 'text', nullable: true } },
  indexes: { movements_account: 'CREATE INDEX movements_account ON movements (account)' },
  constraints: { movements_pkey: 'PRIMARY KEY (id)' },
  triggers: { movements_immutable: 'BEFORE UPDATE' },
}
const manifest = (tables: Record<string, SchemaTableManifest>): SchemaManifest => ({ version: 3, tables })

describe('migrationChecksum', () => {
  it('is the lowercase hex SHA-256 of the SQL text', () => {
    const sql = 'CREATE TABLE t (id text);\n'
    expect(migrationChecksum(sql)).toBe(createHash('sha256').update(sql, 'utf8').digest('hex'))
    expect(migrationChecksum(sql)).toMatch(/^[0-9a-f]{64}$/)
    expect(migrationChecksum(sql)).not.toBe(migrationChecksum(`${sql} `))
  })
})

describe('compareSchemaManifest', () => {
  it('finds no differences between identical schemas', () => {
    expect(compareSchemaManifest(manifest({ movements }), manifest({ movements: { ...movements } }))).toEqual({ ok: true, differences: [] })
  })

  it('reports a missing table without looking inside it, and an extra one', () => {
    const result = compareSchemaManifest(manifest({ movements }), manifest({ journal: movements }))
    expect(result.ok).toBe(false)
    expect(result.differences).toEqual([
      { kind: 'table', name: 'movements', status: 'missing' },
      { kind: 'table', name: 'journal', status: 'extra' },
    ])
  })

  it('reports missing, extra and changed columns, by type and by nullability', () => {
    const actual: SchemaTableManifest = {
      ...movements,
      columns: { id: { type: 'integer', nullable: false }, note: { type: 'text', nullable: true } },
    }
    expect(compareSchemaManifest(manifest({ movements }), manifest({ movements: actual })).differences).toEqual([
      { kind: 'column', name: 'movements.id', status: 'different', expected: 'text NOT NULL', actual: 'integer NOT NULL' },
      { kind: 'column', name: 'movements.memo', status: 'missing' },
      { kind: 'column', name: 'movements.note', status: 'extra' },
    ])
    const nullable: SchemaTableManifest = { ...movements, columns: { ...movements.columns, id: { type: 'text', nullable: true } } }
    expect(compareSchemaManifest(manifest({ movements }), manifest({ movements: nullable })).differences).toEqual([
      { kind: 'column', name: 'movements.id', status: 'different', expected: 'text NOT NULL', actual: 'text NULL' },
    ])
    expect(compareSchemaManifest(manifest({ movements: nullable }), manifest({ movements })).differences).toEqual([
      { kind: 'column', name: 'movements.id', status: 'different', expected: 'text NULL', actual: 'text NOT NULL' },
    ])
  })

  it('reports missing, extra and changed indexes, constraints and triggers with their definitions', () => {
    const actual: SchemaTableManifest = {
      columns: movements.columns,
      indexes: { movements_account: 'CREATE INDEX movements_account ON movements (account, id)', movements_extra: 'CREATE INDEX movements_extra ON movements (memo)' },
      constraints: {},
      triggers: { movements_immutable: 'BEFORE UPDATE', movements_audit: 'AFTER INSERT' },
    }
    expect(compareSchemaManifest(manifest({ movements }), manifest({ movements: actual })).differences).toEqual([
      {
        kind: 'index',
        name: 'movements.movements_account',
        status: 'different',
        expected: 'CREATE INDEX movements_account ON movements (account)',
        actual: 'CREATE INDEX movements_account ON movements (account, id)',
      },
      { kind: 'index', name: 'movements.movements_extra', status: 'extra', actual: 'CREATE INDEX movements_extra ON movements (memo)' },
      { kind: 'constraint', name: 'movements.movements_pkey', status: 'missing', expected: 'PRIMARY KEY (id)' },
      { kind: 'trigger', name: 'movements.movements_audit', status: 'extra', actual: 'AFTER INSERT' },
    ])
  })
})
