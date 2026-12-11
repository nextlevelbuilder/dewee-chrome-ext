/**
 * The debugger build's `extract` for kinds `links` and `table` never lists what sits inside a
 * sensitive field: a rich-text secret editable's links, rows and cells are that field's value.
 */
import { describe, expect, it } from 'vitest';
import { axLinks, axTable, indexAx } from '@/browser/adapters/cdp/cdp-read';
import type { AXNode, DomInfo } from '@/browser/adapters/cdp/cdp-outline';

const ax = (nodeId: string, role: string, backend: number, childIds: string[] = [], name?: string, parentId?: string): AXNode =>
  ({ nodeId, role: { type: 'role', value: role }, backendDOMNodeId: backend, childIds, parentId, ignored: false, ...(name === undefined ? {} : { name: { type: 'computedString', value: name } }) }) as AXNode;
const info = (tag: string, attrs: Record<string, string> = {}, secretEditable = false): DomInfo => ({ tag, attrs: new Map(Object.entries(attrs)), frame: 'main', ...(secretEditable ? { secretEditable } : {}) }) as DomInfo;

// main
//   textbox "Password" (secret contenteditable) > link "SECRET-123456" > text
//   link "Public" > text
//   table > row > cell "Shown" ; textbox "Password" (secret) > row > cell "SECRET-654321"
const nodes = [
  ax('1', 'main', 1, ['2', '5', '8'], 'Area'),
  ax('2', 'textbox', 2, ['3'], 'Password', '1'),
  ax('3', 'link', 3, ['4'], 'SECRET-123456', '2'),
  ax('4', 'StaticText', 4, [], 'SECRET-123456', '3'),
  ax('5', 'link', 5, ['6'], 'Public', '1'),
  ax('6', 'StaticText', 6, [], 'Public', '5'),
  ax('8', 'table', 8, ['9', '12'], 'Codes', '1'),
  ax('9', 'row', 9, ['10'], undefined, '8'),
  ax('10', 'cell', 10, ['11'], 'Shown', '9'),
  ax('11', 'StaticText', 11, [], 'Shown', '10'),
  ax('12', 'textbox', 12, ['13'], 'Password', '8'),
  ax('13', 'row', 13, ['14'], undefined, '12'),
  ax('14', 'cell', 14, ['15'], 'SECRET-654321', '13'),
  ax('15', 'StaticText', 15, [], 'SECRET-654321', '14'),
];
const dom = new Map<number, DomInfo>([
  [1, info('MAIN')],
  [2, info('DIV', { contenteditable: 'true', 'aria-label': 'Password' }, true)],
  [3, info('A', { href: 'https://x.test/secret-123456' })],
  [5, info('A', { href: 'https://x.test/public' })],
  [8, info('DIV', { role: 'table' })],
  [9, info('DIV', { role: 'row' })],
  [10, info('DIV', { role: 'cell' })],
  [12, info('DIV', { contenteditable: 'true', 'aria-label': 'Password' }, true)],
  [13, info('DIV', { role: 'row' })],
  [14, info('DIV', { role: 'cell' })],
]);

describe('debugger extract inside a sensitive field', () => {
  const index = indexAx(nodes);
  const main = index.byId.get('1')!;

  it('lists no link inside a secret editable', () => {
    const { links } = axLinks(index, main, dom, 'https://x.test/', 20_000);
    expect(links).toEqual([{ text: 'Public', href: 'https://x.test/public' }]);
    expect(JSON.stringify(links)).not.toMatch(/SECRET|secret-123456/);
  });

  it('reads no row or cell inside a secret editable, even through a node inside one', () => {
    expect(axTable(index, main, dom, 20_000)).toEqual({ rows: [['Shown']], truncated: false });
    expect(axTable(index, index.byId.get('14')!, dom, 20_000)).toEqual({ rows: [['Shown']], truncated: false });
  });

  it('reads nothing of a table that sits inside a secret editable', () => {
    const inner = [ax('1', 'main', 1, ['2']), ax('2', 'textbox', 2, ['3'], 'Password', '1'), ax('3', 'table', 3, ['4'], undefined, '2'), ax('4', 'row', 4, ['5'], undefined, '3'), ax('5', 'cell', 5, ['6'], undefined, '4'), ax('6', 'StaticText', 6, [], 'SECRET', '5')];
    const innerDom = new Map<number, DomInfo>([[1, info('MAIN')], [2, info('DIV', { contenteditable: 'true' }, true)], [3, info('TABLE')], [4, info('TR')], [5, info('TD')]]);
    const idx = indexAx(inner);
    expect(axTable(idx, idx.byId.get('5')!, innerDom, 20_000)).toEqual({ rows: [], truncated: false });
  });
});
