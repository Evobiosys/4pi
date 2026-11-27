// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Which user prompt's response is being read: the latest when the transcript follows the end, otherwise
// the last prompt starting at or above the top third of the viewport. promptRows = transcript rows of the
// prompts, ascending. -1 = none.
export function readingPromptIndex(promptRows: number[], scrollTop: number, viewportHeight: number, followingEnd: boolean): number {
  if (followingEnd) return promptRows.length - 1;
  const anchor = scrollTop + Math.floor(viewportHeight / 3);
  let idx = -1;
  for (let i = 0; i < promptRows.length && promptRows[i] <= anchor; i++) idx = i;
  return idx;
}
