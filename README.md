# Enntity Runtime Lite

A small, local voice agent for a user-initiated conversation. Lite speaks a subset of the Agent Client Protocol (ACP) over stdio. It follows the Runtime pattern of a model requesting tools, receiving their results and continuing the answer. This is a standalone implementation with no dependency on the full Runtime or an entity's private state.

**Status** · 0.5.0-rc.1 preview for a trusted single-user host. Node.js 22.13 or later with built-in SQLite. The Node runtime uses built-ins. Optional workspace tools use a separate container. Model, speech recognition, voice and video are supplied separately.

## Registered calls and shared core

This preview ships the versioned call contract and turn helpers in `packages/runtime-core`. The standalone command needs no other repository. For SparkLive, the trusted launcher supplies an owner-only `ENNTITY_CALL_BINDING` file for the registered character. A missing or incompatible credential fails before a caller notebook opens. Only explicit notes may outlive the session. Use a separate deployment account with no access to another runtime's data.

Version 0.2.0 also shares the streaming chat reader, HTTP deadlines, web gateway requests, image generation and edit formats, function discovery, argument checks, attachment descriptions and child process output collection. The host selects the route, grants, catalog and limits. The process helper receives a child that the host has already authorized and started. It cannot choose a command or mount a workspace.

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

Use one Agent per caller and avatar. The model endpoint must be an HTTP IPv4 or IPv6 loopback literal. Redirects are disabled. Command execution, project files, image generation and public web access are disabled by default. The built-in tools are arithmetic, a random die, local time by IANA zone, note lookup and an optional display of three to five RGB swatches. Without a tool host, each turn allows up to four generation steps and four tool calls with a 20-second deadline. With a tool host, Lite allows seven steps and seven tool calls with a 30-second deadline. The last step is reserved for an answer. A model that keeps calling tools can exhaust the turn even when its commands succeed.

## How a turn works

1. The client sends initialize, then session/new. Presentation metadata can specify a display name, pack ID, available gestures and support for a color palette.
2. The client sends session/prompt with sessionId and an array of text blocks in prompt. The runtime streams session/update notifications. Clients speak agent_message_chunk content only. The optional enntity/avatarAction and enntity/liteTool metadata describe presentation requests and tool outcomes. Tool arguments, model reasoning fields and raw note results are excluded from the tool events.
3. For tentative microphone input, supply a fresh enntity/turnId string and boolean enntity/draft in _meta. Buffer all draft output privately. The enntity/speechComplete marker lets a client prepare the last clause early. Send session/commit or session/cancel with the same sessionId and _meta turn ID. A different ID cannot approve a pending turn. A normal prompt is already confirmed. A cancelled draft never runs a tool, appends history or changes saved notes. Cancellation after confirmation does not undo an already completed operation.
4. A session/warm request can prime the model prefix. It generates no reply. Close stdin when the call ends. Use a fresh process for the next call.

A single process accepts one session with one active turn. It has no heartbeat, autonomous planning cycle, self-maintained identity, background goal queue, scheduled wake-up, outbound contact or unattended tool runner. The host owns media rendering, user authentication, conversation boundaries and permission to use the microphone. These are software constraints. They provide no test of subjective awareness.

## Working and saved memory

Short-term dialogue lives in memory for the current call. Lite keeps at most 12 exchanges, trimming four at a time. Saved memory uses explicit English commands from the caller, independent of any tool request made by the model.

- “Remember that my boat is named Juniper.” saves a note.
- “What's my boat called?” can retrieve it.
- “Forget that my boat is named Juniper.” deletes the matching note. Matching ignores case and punctuation.
- “Clear my saved notes.” deletes this profile's notes for this avatar.

A forget command also clears working history. Matching is lexical. Similar but differently worded statements may coexist. Each scope keeps the newest 64 unique notes, up to 300 characters each. Five matches at most are included in a prompt. Explicit recall may return recent notes when keywords do not match. The model can still make mistakes. Verify important information.

Persistence requires both a private SQLite file path in LITE_MEMORY and a stable random 32-byte caller capability encoded as 64 lowercase hex characters in _meta under enntity/profile. Pass that same value with every prompt. Create the parent directory with mode 0700. A missing path or capability gives session-only memory. The CLI sets a restrictive umask. It stores a hash of the avatar and capability, the note and normalized key, source and time. Notes are plaintext. Protect the database, host logs and backups. No transcript is written by Lite. The model and the host receive caller content and may have their own logging policies.

Do not expose stdio, the model server or a shared media gateway directly to untrusted callers. Browser storage on a shared device represents one profile. Losing the capability loses access to its notes, so clear notes before clearing site data. Speech recognition can mishear a memory command. Use typed commands for sensitive corrections. Operators must provide authenticated access, media isolation and a retention and deletion policy before hosting this for others.

## SparkLive

The [SparkLive releases](https://github.com/Enntity/sparklive/releases) include a matching local demo with Mira. For a custom install, use a bridge with the Runtime Lite adapter installed. Select Runtime in the avatar's mind, leaving the remote URL empty. Configure only that avatar on the gateway host. For example, a shell can set these variables before starting the gateway.

    export SPARKLIVE_LITE_AVATAR=sample
    export SPARKLIVE_LITE_CMD="node /opt/runtime-lite/src/cli.js acp"
    export LITE_MEMORY=/var/lib/runtime-lite/notes.sqlite

Use an absolute Node path when launching as a service. The bridge supplies the local engine address and sends the caller's delivery cues with the turn. The web SDK supplies a random per-origin profile on same-host secure connections, including loopback. Other supported connections can use session-only memory. A call-scoped process exits when the caller disconnects. The SparkLive renderer may still animate, and a local model may remain loaded. An explicitly requested task can finish during the call while the caller keeps talking.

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

- The agent can discover functions, search, read a public page, check URL routing, inspect previous results, plot small tables, change chart style, inspect files, and share downloads. The research function uses a no-tools extraction pass over bounded evidence. Generic plots check source links and numeric presence. Review label alignment and the underlying pages. An adapter for compatible US National Weather Service annual rainfall tables validates the station, year, all 12 months and published totals when present. Trace precipitation counts as zero. The chart uses a bundled Python renderer. The model can separately write and run new programs through workspace_shell.
- Explicit edits of a displayed image narrow the available tools to the image editor and require the displayed reference. A text-only answer gets one retry within the existing turn budget. A structured call and turn confirmation are still required. If the requested edit is unavailable, Lite declines to sample the original in its place.
- When you ask for Python to sample an image and show its palette, Lite checks each displayed hex value against the last successful shell output for that turn. It keeps intermediate tool commentary out of speech. This check confirms the values came from the command. The sampling method still depends on the program the model wrote.
- Project tools require the locally built image. The container runs as a non-root user with a read-only root, no network, no host mounts and explicit CPU, memory, process and time limits. Its temporary filesystem is shared by commands in one call. A fresh call starts empty. The container expires after 20 minutes even if the parent dies. A command timeout can invalidate the workspace. Export anything you want to keep before hanging up. Treat all downloads as untrusted.
- The browser can send a named upload under 3.7 MB using session/upload with a data object containing name and b64. The browser adapter handles the encoding and restricts extensions. Text, pictures, CSVs and PDFs can be inspected in the call. Files never grant host access. The tool user can read any file uploaded to their own project.
- Extended voice turns allow seven model rounds and seven tool calls within 30 seconds. One research, chart or image job may run concurrently after confirmation. Research and plotting have a 55 second deadline and image jobs have 95 seconds. session/update carries lite_job progress, done, error, display or cancelled events independently of the current turn. session/displayed confirms rendering by id. session/spoken releases the result into context. Cancel with session/cancel_job, or close the process to abort work. Provider-side compute may finish even after cancellation. Results cannot initiate another goal.

## Distribution

Apache License 2.0. The package contains the source, license and this guide. Avatar media, model weights, caller data and full Runtime code are outside the package.

### Casual delivery

Set `SPARKLIVE_LITE_DELIVERY=casual` on the SparkLive gateway alongside its existing Lite avatar selection. The bridge sends `liteDelivery: "casual"` in the ACP presentation. This selects shorter conversational phrasing with less explicit voice direction. The bridge can pair this with an everyday voice reference and keep short clauses together. Tool grants, memory and the lifetime of the call are unchanged. Omit the setting for the original delivery.

### Autonomic delivery

Use `SPARKLIVE_LITE_DELIVERY=autonomic` on the gateway with a Glitter build supporting interactive Q4 Bank 2 decisions. The bridge requests casual phrasing with `liteAutonomic: true` in the ACP presentation. Lite reacts to details in the story and leaves space for another turn. It can still receive a short, transient social hint from the caller’s voice or face.

SparkLive requests vocal color while Lite drafts its words. Lite labels a prepared tool opening with `enntity/toolOpening` on the text update. The bridge combines the words, the role of that line and any timely Q4 decision before staging speech. The result gets its own delivery. Playback reuses the staged decision even when Q4 finishes late. Only confirmed turns can update the recent mood. That hint expires after 12 seconds and clears with the call. This setting adds no tool permissions, durable notes or activity outside the call.

The conversation.4 Mira pack carries its calibrated delivery policy. Leave SPARKLIVE_LITE_REGISTERS unset so the bridge discovers the references from the voice bank. For a custom avatar, only set an explicit override when you have built those named references. The speaker stays anchored to the default voice between directed lines.
