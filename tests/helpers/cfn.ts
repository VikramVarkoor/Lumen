import { parse } from 'yaml'
import { readFileSync } from 'fs'
import { join } from 'path'

// Reads a CloudFormation template. The short forms (!Ref, !Sub, ...) are turned into their long JSON forms
// ({"Ref": ...}, {"Fn::Sub": ...}) so tests can inspect them as plain data.
const scalar = (name: string, long: string) => ({ tag: `!${name}`, resolve: (s: string) => ({ [long]: s }) })
const seq = (name: string, long: string) => ({ tag: `!${name}`, collection: 'seq' as const, resolve: (v: { toJSON: () => unknown }) => ({ [long]: v.toJSON() }) })

const tags = [
  scalar('Ref', 'Ref'),
  scalar('GetAtt', 'Fn::GetAtt'),
  { tag: '!Sub', resolve: (s: string) => ({ 'Fn::Sub': s }) },
  { tag: '!Sub', collection: 'seq' as const, resolve: (v: { toJSON: () => unknown }) => ({ 'Fn::Sub': v.toJSON() }) },
  { tag: '!GetAtt', collection: 'seq' as const, resolve: (v: { toJSON: () => unknown }) => ({ 'Fn::GetAtt': v.toJSON() }) },
  seq('Join', 'Fn::Join'),
  seq('Split', 'Fn::Split'),
  seq('Select', 'Fn::Select'),
  seq('If', 'Fn::If'),
  seq('Equals', 'Fn::Equals'),
  seq('Not', 'Fn::Not'),
  scalar('Base64', 'Fn::Base64'),
]

export function loadTemplate(file: string): any {
  return parse(readFileSync(join(__dirname, '..', '..', file), 'utf8'), { customTags: tags as never, schema: 'core' })
}
export const resources = (t: any): [string, any][] => Object.entries(t.Resources)
export const ofType = (t: any, type: string) => resources(t).filter(([, r]) => r.Type === type)
