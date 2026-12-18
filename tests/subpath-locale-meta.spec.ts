import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

/**
 * The plugin manager reads a subpath plugin's display metadata from its
 * exported locale JSON: `<specifier>/locale/<language>.json` must resolve
 * through the package exports map. Without it the memory and step-budget
 * component rows show only their module name and no description.
 */

const require = createRequire(import.meta.url)

describe('subpath plugin display metadata', () => {
  for (const subpath of ['memory', 'step-budget']) {
    it(`${subpath} exports title and description locales`, () => {
      for (const language of ['en', 'zh']) {
        const file = require.resolve(`dsh-workbuddy-connect/${subpath}/locale/${language}.json`)
        const json = JSON.parse(readFileSync(file, 'utf8')) as { meta?: { title?: string; description?: string } }
        expect(json.meta?.title?.trim()).toBeTruthy()
        expect(json.meta?.description?.trim()).toBeTruthy()
      }
    })
  }
})
