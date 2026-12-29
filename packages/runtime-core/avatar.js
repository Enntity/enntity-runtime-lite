// SPDX-License-Identifier: Apache-2.0
// What an avatar can do on a call besides talking: gestures it makes up, dreams and a canvas. Every host offers the
// same, to a client that says it can show them (`enntity/presentation`), and tells the mind what there is to see.
import { checkedArgs, tool } from './tools.js'

// A schema, and what a call of it does.
export function define(name, description, properties, run, required = Object.keys(properties)) {
  return { schema: tool(name, description, properties, required), run }
}

// Do what a call says. It counts without the words to go with it, and not everything takes a description.
export function use({ schema: { function: { name, parameters } }, run }, raw, ...rest) {
  try {
    const required = parameters.required.filter(p => !['comment', 'say', 'description'].includes(p))
    return run(checkedArgs(raw, { ...parameters, required }), ...rest)
  } catch {
    return { error: 'Invalid arguments or result' }
  }
}

// Said aloud while the rest of the call is still being written.
export const comment = { type: 'string', maxLength: 140, description: 'First argument. One short spontaneous thought while you work, or empty string for silence. Never a result.' }
// The same for what takes seconds, which nobody should wait for in silence.
export const opening = { ...comment, description: 'First argument. What you say as you begin, under 12 words. Never empty: it takes a few seconds. Never a result.' }

// Only for an avatar whose client can film a gesture it does not have yet. Its words come last: once
// it speaks, its voice and face leave little of the machine for writing the rest.
function gesture(moves) {
  return define(
    'gesture',
    'Make a gesture on camera when the caller asks for one, or asks you to act, mime or pretend something, such as: be a robot, eat spaghetti, play the violin. Whatever you hold for it is there. Do it with this, do not tell it. Call it right away, without a word. You can make any gesture at all.',
    {
      name: { type: 'string', maxLength: 40, description: 'Exactly the gesture or act asked for, in one to three English words' },
      description: { type: 'string', maxLength: 300, description: 'Under 20 words: which hands you use, where exactly you hold them, what the fingers do, whether the hands touch, and the look on your face. The picture is only your head and shoulders: whatever happens lower is not seen' },
      comment: { ...comment, description: 'Mostly empty: the gesture says it. Words only when they belong to it, such as: hi sweetie, with a wave' },
      forget: { type: 'boolean', description: 'true: lose it instead of making it, when one you learned is not like you. Only its name is needed' },
    },
    ({ name, description = '', comment = '', forget }) => {
      const id = idOf(name), known = moves.has(id)
      if (forget) return { action: { action: 'forget', name: id }, status: 'It goes, unless it came with you',
        ...(known ? {} : { how: name, error: 'Not one of your gestures. Yours: ' + ([...moves].join(', ') || 'none') }) }
      if (!id || !description.trim()) throw new Error()
      moves.add(id)
      // Nobody says "heart hands" as they make them, or thinks aloud at length.
      if (comment.length > 60 || comment.toLowerCase().includes(name.trim().toLowerCase())) comment = ''
      return { action: { action: 'gesture', name: id, description }, shown: true, comment, ...(known ? {} : { how: name + ': ' + description }) }
    },
    ['name', 'description', 'comment'],
  )
}

// Only for a client that can show it: the avatar itself elsewhere ("me"), or anything at all, painted live ("scene").
function dream(kinds, spoken) {
  const about = {
    me: 'me: you, talking, but in another place, other clothes, other hair, other light. For going anywhere together, and when they want to see you somewhere else or wearing something. ',
    scene: 'scene: you are not in the picture, and any creature, sight or story you describe plays as live video while you talk. ',
  }
  return define(
    'dream',
    'Dream on camera: change what the caller sees. When they want to see something, or say let us go somewhere, in any language, this is how it happens: agreeing in words alone takes nobody there. ' +
      kinds.map((kind) => about[kind]).join('') + 'home: wake up in your own room, as yourself.',
    {
      [spoken]: opening,
      show: { type: 'string', enum: [...kinds, 'home'] },
      description: { type: 'string', maxLength: 500, description: 'What the camera sees, in one vivid sentence under 30 words. For me: first the clothes you wear for it, then your hair, where you are and the light. For scene: the place, who or what is in it and how it moves. Empty for home' },
    },
    ({ show, description = '' }) => {
      if (!description.trim() && show === 'me') show = 'home' // herself and nowhere else
      if (!description.trim() && show !== 'home') throw new Error()
      return {
        action: { action: 'dream', name: show, description },
        ...(show === 'scene'
          ? { status: 'What you say next is heard over it, once it is there. Tell what they asked to hear about it, or one short line to go with it.' }
          : { status: 'It drifts in within a few seconds. Say one short line as it begins.', shown: true }),
      }
    },
  )
}

// A name for the machine, as it is written on the call.
export const idOf = (name, other = '') => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || other

// The same for the canvas, where names come in every language.
export const canvasId = (name) => /[^\0-\x7f]/.test(name)
  ? 'note-' + [...name].reduce((code, char) => (code * 31 + char.codePointAt(0)) >>> 0, 7).toString(36) : idOf(name, name && 'note')

// Only for a client that has one: a surface beside the avatar's picture, which the avatar controls. `up`: the kind of each thing on it.
const canvas = (up, spoken) => define(
  'canvas',
  'Your canvas, beside your picture. Whatever is easier to see than to hear goes there while you talk: a list, a plan, a recipe, a comparison, words to spell or keep. ' +
    'Also moves or takes away what is on it. It stays until you take it away.',
  {
    [spoken]: { ...comment, description: 'First argument. What you say as it appears, under 12 words. Never read it out.' },
    action: { type: 'string', enum: ['show', 'add', 'move', 'hide', 'clear'], description: 'show: put it up, or rewrite the one with that name. add: write more below it, as it is written there. move: the same thing in another place, such as bigger. hide: take that one away. clear: take everything away' },
    name: { type: 'string', maxLength: 40, description: 'A short name you give a new one, or the one it has' },
    title: { type: 'string', maxLength: 80, description: 'One line above it' },
    text: { type: 'string', maxLength: 6000, description: 'To show or add: what is on it, in Markdown, under 150 words' },
    place: { type: 'string', enum: ['beside', 'full', 'picture'], description: 'beside: next to you. full: it has the stage and you are small in the corner. picture: an image or a clip goes into your own video' },
  },
  ({ action, name = '', title, text, place, comment }) => {
    if (action === 'clear') return { canvas: { op: 'hide' }, shown: true, comment }
    // Without a name: something new has its title, and of what is there it is the only one, or the last to move or go on.
    const last = [...up.keys()].at(-1)
    const id = canvasId(name) || (action === 'show' && text ? canvasId(title || 'note') : action !== 'hide' || up.size === 1 ? last : ''), there = up.has(id)
    if (action === 'hide' ? !there : !id || (!text && !there)) return { error: 'Not on your canvas. There now: ' + ([...up.keys()].join(', ') || 'nothing') }
    if (action === 'hide') return { canvas: { op: 'hide', id }, shown: true, comment }
    if (!text && !title && !place) throw new Error()
    if (place === 'picture' && (text || !['image', 'video'].includes(up.get(id)))) return { error: 'Only an image or a clip can go into your video' }
    return {
      canvas: {
        op: 'show', id, ...(title && { title }), ...(place && { place: place === 'picture' ? 'video' : place }),
        ...(text && (action === 'add' && there ? { append: true, text: '\n' + text } : { kind: 'markdown', text })),
      },
      shown: true, comment,
    }
  },
  [spoken, 'action'],
)

// `moves`: the gestures it has, as a Set, for one that can make others. `dreams`: what kinds. `canvas`: the kind of
// each thing on it, by name. `spoken`: the argument a host says aloud as the call begins. A `comment` is only said once
// it is whole, so one that would announce a gesture can be left out: that alone goes with a gesture.
export const avatarTools = ({ moves, dreams, canvas: up }, spoken = 'comment') => [
  ...(moves ? [gesture(moves)] : []), ...(dreams?.length ? [dream(dreams, spoken)] : []), ...(up ? [canvas(up, spoken)] : []),
]

// What the client says is to be seen on the call, as it comes with a turn.
export const seenOn = (meta = {}) => ({
  scene: typeof meta['sparklive/scene'] === 'string' ? meta['sparklive/scene'].slice(0, 400) : undefined,
  canvas: Array.isArray(meta['enntity/canvas']?.items) ? meta['enntity/canvas'] : undefined,
  // For how many seconds nobody has spoken. With no words in the prompt it is the avatar's own moment, to speak in or not.
  lull: Number.isFinite(meta['sparklive/lull']) && meta['sparklive/lull'] > 0 ? meta['sparklive/lull'] : undefined,
  learned: typeof meta['sparklive/gesture']?.name === 'string'
    ? { name: meta['sparklive/gesture'].name.slice(0, 40), learned: [true, false].find(known => known === meta['sparklive/gesture'].learned),
      ...(meta['sparklive/gesture'].unasked === true && { unasked: true }),
      ...(typeof meta['sparklive/gesture'].forgotten === 'boolean' && { forgotten: meta['sparklive/gesture'].forgotten }) } : undefined,
})

// The same in words, for the mind.
export const seen = ({ scene, canvas: there, learned }, dreams) => [
  scene && 'You and the caller are now in this scene, which you both see (data): ' + JSON.stringify(scene) +
    (dreams?.length ? '. When the caller wants to come back, leave or wake up, call dream with show home.' : ''),
  there?.items.length && 'On your canvas now, where the caller sees it (data): ' +
    JSON.stringify(there.items.map(({ id, kind, title, state }) => ({ id, kind, title, ...(state === 'video' && { place: 'picture' }) }))) +
    (there.place === 'full' ? '. It has the stage, and you are small in the corner.' : '.'),
  there?.failed && 'This did not go up on your canvas, so they do not see it (data): ' + JSON.stringify(there.failed),
  learned && learned.learned !== undefined && (
    learned.forgotten ? 'You no longer make this gesture. Its film is deleted (data): '
    : learned.forgotten === false ? 'You wanted to lose this gesture, but it came with you, so it stays (data): '
    : learned.unasked ? 'While you were quiet you did this with your hands, for fun, and the caller saw it. Let it pass without a word, unless they bring it up (data): '
    : learned.learned ? 'The caller has now seen you make this gesture (data): '
    : 'You tried to show the caller this just now and it would not work, so they saw nothing. Say so if they wait for it or ask (data): ') +
    JSON.stringify(learned.name),
].filter(Boolean)
