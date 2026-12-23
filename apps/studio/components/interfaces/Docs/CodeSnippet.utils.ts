/** Keep published SDK imports intact while naming the configured Openstead client. */
export function brandDataApiCode(code: string) {
  return code
    .replaceAll('SUPABASE_', 'OPENSTEAD_')
    .replace(/\bsupabaseUrl\b/g, 'opensteadUrl')
    .replace(/\bsupabaseKey\b/g, 'opensteadKey')
    .replace(/\bsupabase(?=\s*(?:[.(=]|$))/gm, 'openstead')
}
