# Ollama

The Ollama provider runs a coding agent built into the app on models served by
[Ollama](https://ollama.com). Prompts, code and command output go only to the Ollama
server you choose, so nothing leaves your machine when Ollama runs on it. There is no
account to sign in to and no separate agent to install.

## Set up Ollama

1. Install Ollama on the machine that runs your environment, or on one it can reach.
2. Pull a model that can use tools, such as `ollama pull qwen3:8b`.
3. Open **Settings → Providers**, add or enable **Ollama**, and refresh the provider.

If Ollama runs on this machine, the provider card says whether it is missing or only
stopped. Start it from the Ollama app or with `ollama serve`, then refresh the provider.

The model picker lists the pulled models that can use tools. Models without tool
support, such as embedding models, are left out. After pulling another model, refresh
the provider.

**Ollama URL** defaults to `http://localhost:11434`. On a remote environment,
`localhost` means that machine, not yours.

## Context window

**Context window** sets how many tokens the model keeps in mind, 32,768 by default. The
app sends it with every request, so Ollama's own context setting does not apply. A
larger window remembers more of a long task but needs more memory; if Ollama runs out
of memory, lower it or pick a smaller model.

When a conversation nears the end of the window, the agent summarizes its older part
and keeps going; long tool results are cut to fit. Details from early in a long thread
can be lost in the summary, so restate what still matters.

## Slow first replies

The first reply in a thread can take minutes. Before the model writes anything,
Ollama loads it into memory and reads the whole first prompt, which includes the
app's instructions and tool descriptions. The app waits as long as that takes; stop
the turn if you want to give up.

To make it faster:

- Keep the model loaded. Ollama unloads a model after 5 idle minutes; set
  `OLLAMA_KEEP_ALIVE` on the Ollama server (for example `-1` to keep it loaded) to
  avoid reloading it.
- Lower **Context window**. A smaller window loads faster and needs less memory.
- Pick a smaller model.

If a turn fails, the error says why, such as when the app could not reach Ollama or
Ollama reported a problem with the model.

## What the agent can do

The agent reads files, lists folders, searches the project, edits and writes files, and
runs shell commands in the project directory. Edits and commands follow the thread's
[permission mode](./permission-modes.md): in supervised mode each one waits for your
approval, which you can also give for the rest of the session. If the project has an
`AGENTS.md` or `CLAUDE.md`, the agent follows it.

The agent can also use the app's own tools, such as reading other threads or opening a
preview. Tools that only read run directly; the others ask like edits do.

Images attached to a message reach the model only if it supports vision, such as
`gemma3`. Other models are told an image was attached but cannot see it.

Thread titles and commit messages can use an Ollama model too: pick it as the text
generation model in settings.

Small models follow instructions and use tools less reliably than large hosted ones.
If a model loops or ignores its tools, try a larger or more recent one.

Sometimes a model writes a tool call Ollama cannot read, and Ollama stops the reply
with an error such as `XML syntax error … closed by </parameter>`. The agent asks the
model to try again, up to twice in a row. If the turn still fails with that error,
send your message again or pick another model.

One reply may use at most a quarter of **Context window**, so a model that starts
repeating itself stops instead of filling the context. When a reply reaches that limit,
the agent asks the model to continue in smaller steps, also up to twice. For large
files, raise **Context window** or ask for the work in several smaller files.
