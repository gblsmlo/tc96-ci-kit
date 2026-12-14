export type OutputIo = {
  error: (line: string) => void
  /** The file GitHub Actions reads step outputs from (`GITHUB_OUTPUT`), when the run is on Actions. */
  githubOutput: string | undefined
  appendOutput: (path: string, text: string) => Promise<void>
}

export const writeOutputs = async (
  io: OutputIo,
  outputs: Record<string, string | number | boolean>,
): Promise<number> => {
  if (!io.githubOutput) {
    io.error('--github-output needs GITHUB_OUTPUT, which only GitHub Actions sets')
    return 1
  }
  if (Object.values(outputs).some((value) => /[\r\n]/.test(String(value)))) {
    io.error('a step output cannot hold a line break')
    return 1
  }
  const text = Object.entries(outputs)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('')
  await io.appendOutput(io.githubOutput, text)
  return 0
}
