import test from 'node:test'
import assert from 'node:assert/strict'
import { parseRichText } from '../public/rich-text.js'

test('拓展讲解按知识点自由组织：标题、列表、引用、代码块和表格都能解析', () => {
  const blocks = parseRichText([
    '## 先看结论',
    'React.memo 默认对每个 prop 做浅比较。',
    '',
    '- `Object.is` 比较基本类型的值',
    '- 对象和数组比较引用地址',
    '',
    '1. 先确认 prop 类型',
    '2. 再决定要不要缓存引用',
    '',
    '> 只有所有 prop 都比较相等，才会跳过渲染。',
    '',
    '```js',
    'const MemoChild = memo(Child)',
    '```',
    '',
    '| 类型 | 比较什么 |',
    '| --- | --- |',
    '| number | 值 |',
    '| object | 引用 |',
  ].join('\n'))
  assert.deepEqual(blocks.map((block) => block.type), ['heading', 'paragraph', 'list', 'list', 'quote', 'code', 'table'])
  assert.equal(blocks[0].text, '先看结论')
  assert.equal(blocks[2].ordered, false)
  assert.match(blocks[2].items[0], /Object\.is 比较基本类型的值/)
  assert.equal(blocks[3].ordered, true)
  assert.match(blocks[4].text, /才会跳过渲染/)
  assert.equal(blocks[5].language, 'js')
  assert.equal(blocks[5].text, 'const MemoChild = memo(Child)')
  assert.deepEqual(blocks[6].headers, ['类型', '比较什么'])
  assert.deepEqual(blocks[6].rows[1], ['object', '引用'])
})
