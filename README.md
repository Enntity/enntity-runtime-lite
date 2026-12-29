# Enntity Runtime Lite

A small, local voice agent for a user-initiated conversation. Lite speaks a subset of the Agent Client Protocol (ACP) over stdio. It follows the Runtime pattern of a model requesting tools, receiving their results and continuing the answer. This is a standalone implementation with no dependency on the full Runtime or an entity's private state.

**Status** · 1.0.1, for a trusted single-user host. Node.js 22.13 or later with built-in SQLite. The Node runtime uses built-ins. Optional workspace tools use a separate container. Model, speech recognition, voice and video are supplied separately.

## Registered calls and shared core

It ships the versioned call contract and turn helpers in `packages/runtime-core`. The standalone command needs no other repository. A host such as SparkLive starts it with an owner-only `ENNTITY_CALL_BINDING` file for the character on the call. A missing or incompatible credential fails before a caller notebook opens. Only explicit notes may outlive the session. Use a separate deployment account with no access to another runtime's data.

It also shares the gestures, dreams and canvas an avatar has on a call, the streaming chat reader, HTTP deadlines, web gateway requests, image generation and edit formats, function discovery, argument checks, attachment descriptions and child process output collection. The host selects the route, grants, catalog and limits. The process helper receives a child that the host has already authorized and started. It cannot choose a command or mount a workspace.

Edit the core here. Run `node scripts/sync-core.mjs --write`, then `node scripts/sync-core.mjs --check` and `node --test`. Pass downstream checkout directories to update or check their snapshots. The updater copies public package files and the schema in one direction. Review and release the consuming snapshots together.

## Quick start

Point Lite at a local OpenAI-compatible streaming chat server that supports function tools, tool results, streamed tool call deltas and the SSE completion marker. The default is http://127.0.0.1:8791/v1 and model ID default. The local adapter sends the optional Glitter fields for turning thinking off. Use a server that accepts them or provide a custom model adapter in the library.

    npm test
    LITE_MODEL_BASE=http://127.0.0.1:8791/v1 LITE_MODEL=default node src/cli.js acp

The last command waits for newline-delimited JSON-RPC on standard input. For an interactive smoke test from the source directory, run the following with Node in module mode.

    import { Agent } from './src/agent.js'
    const assistant = new Agent({ name: 'Sam' })
    await assistant.turn({
      text: 'Roll a die, then multiply the result by seventeen.',
      emit(event) {
        if (event.text) process.stdout.write(event.text)
        if (event.tool) console.error(event.tool)
      }
    })
    assistant.memory.close()

Use one Agent per caller and avatar. The model endpoint must be an HTTP IPv4 or IPv6 loopback literal. Redirects are disabled. Command execution, project files, image generation and public web access are disabled by default. The built-in tools are arithmetic, a random die, local time by IANA zone, note lookup, an optional display of three to five RGB swatches and, for an avatar that can learn gestures, a gesture on camera. Without a tool host, each turn allows up to four generation steps and four tool calls with a 20-second deadline. With a tool host, Lite allows seven steps and seven tool calls with a 30-second deadline. The last step is reserved for an answer. A model that keeps calling tools can exhaust the turn even when its commands succeed.

## How a turn works

1. The client sends initialize, then session/new. Presentation metadata can specify a display name, pack ID, available gestures, support for a color palette and, in `learnsGestures`, whether the client can film a gesture the avatar does not have. A client with a canvas beside the avatar says so in `canvas`.
2. The client sends session/prompt with sessionId and an array of text blocks in prompt. The runtime streams session/update notifications. Clients speak agent_message_chunk content only. The optional enntity/avatarAction and enntity/liteTool metadata describe presentation requests and tool outcomes. A gesture request carries a name and, for one the client has to film, a description. When the call shows a scene in place of the avatar's room, put its words (up to 400 characters) in `_meta` under sparklive/scene. Once it has filmed a gesture, or failed to, put { name, learned } under sparklive/gesture. What the avatar puts on its canvas comes as a session/update with the command under enntity/canvas, some of it between turns. Put what is up under the same name in the next session/prompt. SparkLive's docs/CANVAS.md is the standard. Tool arguments, model reasoning fields and raw note results are excluded from the tool events.
3. For tentative microphone input, supply a fresh enntity/turnId string and boolean enntity/draft in _meta. Buffer all draft output privately. The enntity/speechComplete marker lets a client prepare the last clause early. Send session/commit or session/cancel with the same sessionId and _meta turn ID. A different ID cannot approve a pending turn. A normal prompt is already confirmed. A cancelled draft never runs a tool, appends history or changes saved notes. Cancellation after confirmation does not undo an already completed operation.
4. A session/warm request can prime the model prefix. It generates no reply. Close stdin when the call ends. Use a fresh process for the next call.

If the runtime advertises `callMoments`, a quiet moment on a live call is the
avatar's own. The client sends a session/prompt without words and the seconds
nobody has spoken under `sparklive/lull` in `_meta`, as often as there is one.
A quick judgement decides whether it is a moment to speak in: not when they
asked for one, are busy, said goodbye or no longer answer. The turn is empty
then. What the avatar says is part of the conversation and can be cut off like
any reply.

If the client has the caller's camera on, it puts one JPEG picture as an
`image` block beside the text of session/prompt. The avatar sees it for that
turn; the picture is not kept. A client that offers
`enntity/perception/snapshot` is asked for a picture of the avatar itself, as
the caller sees it, when the talk turns to its looks. Both need a model that
takes images.

If it advertises `callPause`, the client may send `session/pause` with the
session ID for a word beside the conversation: about a gesture that would not
work, named in `failed`, or to pass the time while a job runs. A job that takes
long, like a drawing, says `long` in its first progress event. The answer
contains `id` and `line`, or is empty. Send `session/pause_spoken` with the
matching `id` on audio acceptance, or `session/discard_pause` on interruption.
Only an accepted line extends the previous assistant message.

A single process accepts one session with one active turn. It has no heartbeat, autonomous planning cycle, self-maintained identity, background goal queue, scheduled wake-up, outbound contact or unattended tool runner. The host owns media rendering, user authentication, conversation boundaries and permission to use the microphone. These are software constraints. They provide no test of subjective awareness.

## Working and saved memory

Short-term dialogue lives in RAM for the current call. Lite keeps up to 12 recent exchanges in the prompt. When it moves four older pairs out, it keeps up to 36 of those pairs in a separate in-memory list. Pairs with a message longer than 1,200 characters skip that list. Up to two older pairs that share words with the latest line come back into the prompt, in chronological order with the original speaker roles. Rare words count most. Words in more than a tenth of the call's exchanges do not count, so no list of filler words is needed for any language. A match can miss a paraphrase or surface an outdated detail.

Only confirmed exchanges enter either window. Forgetting a saved note, or all of them, empties both. Hanging up disposes of the call process and both windows. Embedders should create one Agent per call, close its memory and drop the Agent on disconnect. No conversation archive or ongoing identity is created.

Only what callers say themselves can change saved notes, in any words and any language. After each confirmed reply, one quick question to the engine's scorer (/v1/systemone) judges whether they asked to have something remembered or forgotten. It waits until nothing else needs the model, so replies are not held up. Another one finds the note they mean. The model words a note, and has no tool to change one. A server without a scorer is asked for a single word instead, which is less reliable.

- “Can you keep in mind that my boat is named Juniper?” saves a note.
- “What's my boat called?” can retrieve it.
- “Olvida cómo se llama mi barco.” deletes that note, and others that say the same.
- “Forget everything you know about me.” deletes this profile's notes for this avatar.

Forgetting a saved note also clears working history. Similar but differently worded statements may coexist. Each scope keeps the newest 64 unique notes, up to 300 characters each. Every prompt carries up to five, those that share the rarest words with the latest line first, then the newest. The avatar is told to leave them out unless they matter. The model can still make mistakes. Verify important information.

Persistence requires both a private SQLite file path in LITE_MEMORY and a stable random 32-byte caller capability encoded as 64 lowercase hex characters in _meta under enntity/profile. Pass that same value with every prompt. Create the parent directory with mode 0700. A missing path or capability gives session-only memory. The CLI sets a restrictive umask. It stores a hash of the avatar and capability, the note and normalized key, source and time. Notes are plaintext. Protect the database, host logs and backups. No transcript is written by Lite. The model and the host receive caller content and may have their own logging policies.

Do not expose stdio, the model server or a shared media gateway directly to untrusted callers. Browser storage on a shared device represents one profile. Losing the capability loses access to its notes, so clear notes before clearing site data. Speech recognition can mishear a request and the scorer can misjudge one. Check what is saved when it matters. Operators must provide authenticated access, media isolation and a retention and deletion policy before hosting this for others.

## SparkLive

Lite is in the gateway image of [SparkLive](https://github.com/Enntity/sparklive) 1.0, and answers for every avatar whose mind is the model on the box. Nothing has to be registered. A gateway you run by hand uses it once it has the command:

    export SPARKLIVE_LITE_CMD="node /opt/runtime-lite/src/cli.js acp"
    export SPARKLIVE_LITE_AVATAR=vela,mira                      # optional: only for these avatars
    export LITE_MEMORY=/var/lib/runtime-lite/notes.sqlite       # optional: keep what callers ask to remember

The gateway makes the credential of each call by itself, and gives the avatar the name, persona and manner of its pack. `src/cli.js` started by hand for a SparkLive client without that credential refuses to answer. Use an absolute Node path when launching as a service. The bridge supplies the local engine address and sends the caller's delivery cues with the turn. The web SDK supplies a random per-origin profile on same-host secure connections, including loopback. Other supported connections can use session-only memory. A call-scoped process exits when the caller disconnects. The SparkLive renderer may still animate, and a local model may remain loaded. An explicitly requested task can finish during the call while the caller keeps talking.

## Optional research and project tools

The operator chooses the providers. Only enable this on a trusted single-user machine. Use an unprivileged Docker configuration where possible. Building the image downloads the base images and Python packages.

    docker build -t enntity-lite-workspace:0.2.1 sandbox
    export LITE_WORKSPACE_IMAGE=enntity-lite-workspace:0.2.1
    export LITE_TOOLS=1
    export LITE_IMAGES=1
    export LITE_WEB_BASE=https://gateway.example.org/v1
    export LITE_WEB_KEY_FILE=/run/secrets/lite-read-only

Use a private inference credential without administrative access. Keep the owner-readable key file outside the checkout. The web gateway accepts POST requests to web/search and web/read. Search terms and requested URLs go to this gateway and its providers. Search fails closed on a configured gateway error. For a slow page read Lite also tries a direct public HTTPS read after 1.2 seconds. The built-in direct client checks DNS, pins the connection and revalidates redirects. The gateway operator must enforce destination policy inside the remote reader too. Omitting the gateway opts into best-effort DuckDuckGo or Bing search and direct HTTPS reads. Image generation and editing require a compatible local images/generations and images/edits provider. Test the provider before setting LITE_IMAGES. Describing images requires a vision-capable local model.

A trusted host sends session/authorize after session/new and before the first prompt with the sessionId and boolean enntity/tools in _meta. The SparkLive integration restricts this grant to a same-origin loopback call, including local SSH forwarding. It accepts that call's microphone over the call WebSocket. Use the paired WebSocket audio and video path. A profile never grants tool access. The loopback check assumes no reverse proxy forwarding arbitrary callers to the listener. Configure transport access controls outside Lite. Model-directed actions in this profile have no per-operation confirmation. Avoid confidential inputs and untrusted projects.

- The agent can discover functions, search, read a public page, check URL routing, inspect previous results, plot small tables, change chart style, inspect files, and share downloads. The research function uses a no-tools extraction pass over bounded evidence. Generic plots check source links and that the cited page gives every figure, in digits or rounded. For a figure not found that way, such as one in words, the model copies the page's words without being told the figure, and then writes those words in digits. The chart is dropped unless the result matches. A figure can still be one the page gives for something else. Review label alignment and the underlying pages. An adapter for compatible US National Weather Service annual rainfall tables validates the station, year, all 12 months and published totals when present. Trace precipitation counts as zero. The chart uses a bundled Python renderer. The model can separately write and run new programs through workspace_shell.
- The model chooses actions from the current grants and available artifacts. It can call `find_tools` to expose more functions, including file operations. Treat this grant as trust in the model. It can misinterpret a comment as a request. The runtime does not infer permissions from words in a transcript.
- The model can supply a project path as the image reference. The host checks the bytes against the latest image digest when referencing that output. A completed picture or clip appears immediately. The model then looks at the picture and says one short line about it. With LITE_IMAGES set, a client that reports it can show live scenes also gets a tool for clips of a few seconds, through the same provider's videos/generations.
- The `sample_palette` tool requires a confirmed display and a workspace. It samples three to five colors with Python, checks the attachment digest and returns the swatches together. While this tool is available, the model cannot substitute arbitrary hex values through `show_palette`.
- Pictures, clips and drawing work without the workspace image; Lite then holds the last ones in memory for the call. Project tools require the locally built image. The container runs as a non-root user with a read-only root, no network, no host mounts and explicit CPU, memory, process and time limits. Its temporary filesystem is shared by commands in one call. A fresh call starts empty. The container expires after 20 minutes even if the parent dies. A client with a canvas shows it as one terminal: commands and files appear while the model writes them, and output as it is printed. The caller can stop a command with session/cancel_job. A command that is stopped, or talked over, ends alone and the files stay. One that cannot be ended takes the workspace with it. Export anything you want to keep before hanging up. Treat all downloads as untrusted.
- The browser can send a named upload under 3.7 MB using session/upload with a data object containing name and b64. The browser adapter handles the encoding and restricts extensions. Text, pictures, CSVs and PDFs can be inspected in the call. Files never grant host access. The tool user can read any file uploaded to their own project.
- Extended voice turns allow seven model rounds and seven tool calls within 30 seconds. One research, chart or image job may run concurrently after confirmation. Research and plotting have a 55 second deadline and image jobs have 95 seconds. session/update carries lite_job progress, done, error, display or cancelled events independently of the current turn. session/displayed confirms rendering by id. session/spoken releases the result into context. Cancel with session/cancel_job, or close the process to abort work. Provider-side compute may finish even after cancellation. Results cannot initiate another goal.

## Distribution

Apache License 2.0. The package contains the source, license and this guide. Avatar media, model weights, caller data and full Runtime code are outside the package.

### Conversation and latency

Q4 receives the Studio persona, prior turns and current tool state. It writes all spoken content, including any comment it chooses to make while a tool runs. It may also work silently. A complete first `comment` argument in the structured stream can reach speculative speech while Q4 is still writing the remaining arguments. Only the complete validated call can execute, after turn confirmation. Errors remain visible as tool status even when the model cannot speak.

Replies start without silent thinking, because every silent token is time the caller waits. There is no preliminary routing request.

On a client whose presentation lists `tones`, an answer that has to be worked out is the exception. The word in front of every reply is then `[think]` instead of a feeling, so a turn that needs no thought pays nothing for the choice. The avatar says a short reaction at once and thinks for up to 128 tokens while that is heard, then goes on from what it already said. In a draft this starts before the turn is confirmed. Such an avatar does its own sums, and is not offered `calculate`.

To let the model think first, pass `--thinking-tokens=10` after `acp` on the Lite command line or set `maxThinkingTokens: 10` when constructing an Agent. Use an integer from 0 through 28. Warmup shares the same setting, tool continuations skip thinking and reasoning fields stay private. For a route registered in SparkLive, changing the command requires updating its registration. These settings grant no access to full Runtime, additional tools or durable notes.

### Manner

The way an avatar talks belongs to its pack. In the presentation of a registered call, `avatar.persona` says who it is, and `avatar.manner` how it comes across: `like` in a few words ("a close friend", "a gruff old skipper"), and `talk` as a paragraph of direction, with sample lines if they help. An avatar without a manner talks naturally and briefly, in the character its persona describes. Tool grants, memory and the lifetime of the call are the same for all.

### Autonomic delivery

This is how SparkLive runs Lite, and it needs interactive Q4 Bank 2 support on the engine. Q4 writes dialogue on Bank 0. The autonomic model chooses delivery in parallel. The gateway freezes the available vote for staged playback and can choose a gesture from the active pack or leave the avatar idle. The tool opening marker `enntity/toolOpening` separates the opening from a later result. It never specifies a mood.

An avatar pack from SparkLive carries its calibrated delivery policy. Leave SPARKLIVE_LITE_REGISTERS unset so the bridge discovers the references from the voice bank. For a custom avatar, only set an explicit override when you have built those named references. The speaker stays anchored to the default voice between directed lines.

### Following a live conversation

A caller who goes on before hearing any of the reply is still making one
request, so both parts are read together. When a reply is cut off partway,
the conversation keeps what was heard of it and the next turn is told where
it stopped. The client says how much that was with `sparklive/heard` in the
metadata of `session/cancel`. Unconfirmed drafts leave nothing behind.

Chart requests with supplied figures need matching labels and values.
The host checks them before announcing a job, computes rank and margin
for single-series comparisons, and keeps source values available for
follow-ups. A command exit code matters. A tool opening means the agent
is attempting the task. A job receipt reports the outcome.
