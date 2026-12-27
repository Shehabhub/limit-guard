// Build a PowerShell call whose argv holds no spaces, so no layer re-splits it.

export const utf16Base64 = (s: string): string => {
  let bytes = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    bytes += String.fromCharCode(c & 255, c >> 8)
  }
  return btoa(bytes)
}

/** A single-quoted PowerShell literal. PowerShell also closes on curly quotes. */
export const q = (s: string): string => `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`

// cmd /c, because the Microsoft Store alias of pwsh lives under a path with a space.
export const pwshArgv = (command: string): string[] => [
  'cmd',
  '/c',
  'pwsh',
  '-NoProfile',
  '-NonInteractive',
  '-EncodedCommand',
  utf16Base64(command),
]
