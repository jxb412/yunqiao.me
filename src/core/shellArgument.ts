/** Quote a single literal argument for a command copied into the user's terminal. */
export function shellLiteral(value: string, platform: NodeJS.Platform): string {
  // Windows PowerShell recognises curly single quotes as delimiters too.
  return platform === 'win32' ? "'" + value.replace(/['\u2018-\u201b]/g, char => char + char) + "'"
    : "'" + value.replace(/'/g, "'\"'\"'") + "'";
}
