import { describe, expect, it } from 'vitest'

import { brandDataApiCode } from './CodeSnippet.utils'

describe('Openstead Data API examples', () => {
  it('keeps the real SDK import while consistently renaming client variables and environment keys', () => {
    expect(
      brandDataApiCode(`import { createClient } from '@supabase/supabase-js'
const supabaseUrl = 'http://localhost:8083/project/ref'
const supabaseKey = process.env.SUPABASE_KEY
const supabase = createClient(supabaseUrl, supabaseKey)
const {data} = await supabase
 .from('supabase')
const result = await supabase.rpc('echo')`)
    ).toBe(`import { createClient } from '@supabase/supabase-js'
const opensteadUrl = 'http://localhost:8083/project/ref'
const opensteadKey = process.env.OPENSTEAD_KEY
const openstead = createClient(opensteadUrl, opensteadKey)
const {data} = await openstead
 .from('supabase')
const result = await openstead.rpc('echo')`)
  })
  it('preserves request payloads and substitutes Bash key placeholders', () => {
    expect(
      brandDataApiCode(
        `curl 'http://localhost:8083/project/ref/rest/v1/supabase' -H 'apikey: SUPABASE_KEY' -d '{"supabase":"name"}'`
      )
    ).toBe(
      `curl 'http://localhost:8083/project/ref/rest/v1/supabase' -H 'apikey: OPENSTEAD_KEY' -d '{"supabase":"name"}'`
    )
  })
})
