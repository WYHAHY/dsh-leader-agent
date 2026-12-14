import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import semver from 'semver'

// 宿主 evaluatePluginCompatibility 用 includePrerelease: true，不是 npm 默认口径。
// 这个矩阵由宿主 gate 实测过，改区间前先改这里，别只改文本。
const RANGE = '>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0'

/**
 * @param {string} version - 待测 dsh 版本
 * @param {string} range - 待测 engines.dsh 区间
 * @returns {boolean} 宿主 includePrerelease 口径下是否兼容
 */
function compatible(version, range) {
  return semver.satisfies(version, range, { includePrerelease: true })
}

test('engines.dsh 在宿主 includePrerelease 口径下覆盖 0.2.x 与 0.3.0 rc.2 起', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const range = manifest.engines.dsh
  const accepted = [
    '0.2.1-rc.2',
    '0.2.2',
    '0.2.3-alpha.2',
    '0.2.3',
    '0.3.0-rc.2',
    '0.3.0-rc.3',
    '0.3.0',
    '0.3.1-rc.1',
    '0.3.5',
  ]
  const rejected = [
    '0.2.1-rc.1',
    '0.3.0-alpha.1',
    '0.3.0-rc.1',
    '0.4.0',
  ]
  for (const version of accepted) {
    assert.equal(compatible(version, range), true, `${version} 应被接受`)
  }
  for (const version of rejected) {
    assert.equal(compatible(version, range), false, `${version} 应被拒绝`)
  }
  assert.equal(range, RANGE)
})
