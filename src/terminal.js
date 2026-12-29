import { stripVTControlCharacters } from 'node:util'
import { unfinished } from './tools.js'

const PACE = 100, OUTPUT = 12000, BEFORE = 16000 // ms between two changes, and characters kept

const FILES = { list: 'ls ', read: 'cat ', write: 'cat > ', append: 'cat >> ', mkdir: 'mkdir -p ' }
/** What a call would look like typed into a terminal. */
export const typed = {
  workspace_shell: ({ command = '' }) => command,
  workspace_files: ({ action, path = '', content = '' }) => action in FILES ? FILES[action] + path + (content && '\n' + content) : '',
}

// A line that a program writes over, such as progress in percent, is what it says last.
const plain = text => stripVTControlCharacters(text).replace(/\r\n/g, '\n').replace(/^.*\r(?=.)/gm, '')

/** What is run and written in the project, on the canvas as it happens: one terminal for all of a call. */
export class Terminal {
  before = ''
  line = ''
  output = ''
  up = '' // what the page has of it
  constructor(canvas) { this.canvas = canvas }
  /** A command, or as much of it as she has written. */
  type(name, raw) {
    if (!typed[name]) return
    this.writing = [name, raw]
    this.draw()
  }
  put(line) {
    if (this.ran) {
      this.before = this.text().slice(-BEFORE)
      this.output = this.up = '' // all of it is sent once more: somebody may have put it away
      this.ran = false
    }
    this.line = line
  }
  /** It is not only written but runs. */
  run(name, args) {
    this.put(typed[name](args))
    this.ran = true
    this.writing = undefined
    this.draw()
    return text => {
      this.output = (this.output + text).slice(-OUTPUT)
      this.draw()
    }
  }
  text() {
    const text = this.before + '$ ' + this.line + (this.ran ? '\n' + plain(this.output) : '')
    return this.ran && !text.endsWith('\n') ? text + '\n' : text
  }
  draw() {
    this.later ??= setTimeout(() => {
      this.later = undefined
      if (this.writing) {
        const [name, raw] = this.writing, line = typed[name](unfinished(raw) || {})
        this.writing = undefined
        if (line) this.put(line)
        else return
      }
      const text = this.text(), append = !!this.up && text.startsWith(this.up)
      if (text !== this.up) this.canvas({ op: 'show', id: 'terminal', ...(append ? { append, text: text.slice(this.up.length) } : { kind: 'text', title: 'Terminal', text }) })
      this.up = text
    }, PACE)
  }
  close() { clearTimeout(this.later) }
}
