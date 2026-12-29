// SPDX-License-Identifier: Apache-2.0
// The effort is in the first line the model reads. One request with another would read the whole call again.
export const generation = (tokens = 0) => ({ reasoning_effort: 'low', skip_thinking: !tokens, thinking_token_budget: tokens })

export const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' }) // not every language puts spaces between words
export const words = text => new Set(Array.from(segmenter.segment(normalize(text)), ({ segment }) => segment.trim()).filter(Boolean))

// How much each of the sets of words has to do with a text. The rarer a word they share, the more it says.
// One that more than `most` of them hold says nothing: the "the" and "and" of any language.
export function kinship(text, sets, among = sets, most = among.length) {
  const weights = [...words(text)].map(word => [word, among.filter(set => set.has(word)).length])
    .filter(([, count]) => count && count <= Math.max(1, most))
    .map(([word, count]) => [word, Math.log((among.length + 1) / count)])
  return sets.map(set => weights.reduce((sum, [word, weight]) => sum + (set.has(word) ? weight : 0), 0))
}

const pairs = messages => messages.flatMap((_, i) => i % 2 ? [] : [messages.slice(i, i + 2)])
const spoken = pair => words(pair.map(m => m.content).join(' '))

// Evicted turns stay only in this Agent. Keep the original roles and order,
// including corrections. Never promote recalled speech to system instructions.
export class CallContext {
  #earlier = []
  clear() {
    this.#earlier = []
  }

  retain(messages) {
    for (const pair of pairs(messages))
      if (pair.length === 2 && pair.every(m => m.content.length <= 1200)) this.#earlier.push({ pair, words: spoken(pair) })
    this.#earlier = this.#earlier.slice(-36)
  }

  // `recent` is the rest of the call, which shows what keeps coming up in it.
  recall(text, recent = []) {
    if (!this.#earlier.length) return []
    const sets = this.#earlier.map(item => item.words), among = [...sets, ...pairs(recent).map(spoken)]
    const matches = kinship(text, sets, among, among.length / 10)
      .map((score, index) => ({ index, score, pair: this.#earlier[index].pair })).filter(({ score }) => score)
    return matches.sort((a, b) => b.score - a.score || b.index - a.index)
      .slice(0, 2).sort((a, b) => a.index - b.index).flatMap(item => item.pair)
  }
}
