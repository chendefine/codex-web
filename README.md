# codex-web

a browser frontend for codex desktop, running on a machine you control.

> Forked from [0xcaff/codex-web](https://github.com/0xcaff/codex-web) and independently maintained by [@chendefine](https://github.com/chendefine).

https://github.com/user-attachments/assets/0a33cbd8-741c-412c-9e75-46dfe9324596

## motivation

the agents were never meant to stay trapped in a terminal window for long.
codex desktop brought the power of agents to your local computer, where your
files, credentials, and tools already live.

codex-web brings codex desktop to the browser while keeping the backend on a
machine you control (a linux box in the cloud, your home lab, or a desktop / mac
mini). agents keep running after your laptop closes. you can reconnect from any
device with a browser.

this project aims to be as thin a wrapper as possible to ensure upstream changes
to the codex desktop app can be integrated quickly.

## usage

`codex-web` serves the browser client and hosts the desktop-side bridge. by
default, it listens on `127.0.0.1:8214`.

it will use `codex` from `PATH` if available, or `CODEX_CLI_PATH` if you set
it.

run it with `npx`:

```bash
npx --yes github:chendefine/codex-web
```

or build and run locally with Node.js >= 24 (reusing a cached upstream zip for offline/repeatable builds):

```bash
npm ci --omit=dev
CODEX_WEB_CACHE_DIR=/opt/codex-web/cache npm run build
npm start
```

You can also point directly at a pre-downloaded upstream archive with `HOSTED_CODEX_APP_ZIP=/path/to/ChatGPT-darwin-arm64-*.zip npm run build`, or enforce offline cache-only builds with `CODEX_WEB_OFFLINE=1`.

then open <http://127.0.0.1:8214> in a browser.

Electron shim call tracing is disabled by default. Set
`CODEX_WEB_DEBUG_SHIM=1` to enable bounded diagnostic traces; these can contain
request data. Application warnings and errors remain enabled.

### sign in

ensure the codex cli on the host machine is signed in before starting the
server.

```bash
codex login --device-auth
```

### proxying to app-server (advanced usage)

it’s often useful to run the app server separately, so a crash or restart of
codex-web doesn’t interrupt the codex process executing commands.

it's possible to hook codex-web up to an already-running app server using the
`codex_remote_proxy` script.

start a long-lived app server somewhere:

```bash
mkdir -p /tmp/codex-app-server
cd /tmp/codex-app-server
codex app-server --listen unix://codex-app-server.sock
```

then run `codex-web` with the proxy helper (requires `websocat` and `codex` in `PATH`, or `WEBSOCAT_BIN` / `CODEX_REAL_BIN` set):

```bash
export CODEX_UNIX_SOCKET=/tmp/codex-app-server/codex-app-server.sock
export CODEX_CLI_PATH="$(pwd)/scripts/codex_remote_proxy"
npm start
```

`codex app-server proxy --sock ...` is a raw stdio protocol bridge for another
program to use; when run directly in a terminal it will wait for protocol input
rather than opening an interactive prompt.

## security

run `codex-web` only on trusted networks. treat anyone who can reach the
`codex-web` server as someone who can operate codex on the host machine as the
same user running the server.

if you need authn or authz, implement it outside of `codex-web`: proxy it through
wireguard, tailscale, or an ssh tunnel and put an authentication gateway or
reverse proxy in front.

someone with access to the web ui may be able to:

- run commands on the host, limited only by the permissions of the `codex-web`
  server process.
- read or modify files, environment variables, credentials, ssh keys, and other
  local resources that are accessible to that process.
- use the codex / chatgpt account already signed in on the host. this may
  consume usage quota or billing credits, and may expose account metadata shown
  by the app or cli, such as name or email address.

## features

- hostable on macOS, Linux (and anything codex cli + node will run on)
- reachable from the browser
- thin wrapper, so updates should land fast
- working today:
  - subagents
  - inline images
  - editor sidepanel
  - transcription
  - browser visualizations (opt-in)

### browser visualizations

Interactive visualizations need a separate hostname for their sandbox. Set
`CODEX_WEB_PUBLIC_ORIGIN` to the browser-facing Codex Web origin (or a
comma-separated list of allowed origins; `CODEX_WEB_ALLOWED_ORIGINS` can also
supply additional allowed origins) and `CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN`
to the sandbox origin. For a hosted deployment, route both HTTPS origins to the
same Codex Web server and have the reverse proxy preserve the incoming `Host`
header. Use a dedicated sandbox hostname that shares no application or
reverse-proxy authentication cookies with Codex Web. The sandbox hostname
serves only the visualization runtime (cached in memory and on disk under
`CODEX_WEB_VISUALIZATION_SANDBOX_CACHE_DIR`, defaulting to
`$CODEX_WEB_CACHE_DIR/visualization-sandbox` or the system temp directory; set
`CODEX_WEB_VISUALIZATION_SANDBOX_CACHE_DIR=off` for memory-only caching).

When `CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN` is not set, browser visualization
proxying and inline config injection stay disabled with no extra startup
requests.

For local use, use `localhost` for the chat and `127.0.0.1` for the sandbox:

```bash
CODEX_WEB_PUBLIC_ORIGIN=http://localhost:8214 \
CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN=http://127.0.0.1:8214 \
npm start
```

Open <http://localhost:8214> to use the app.

## roadmap

some parts of the desktop experience are not wired up yet:

- browser panel support, likely rebuilt around iframes
- computer use on linux, which could become a very powerful feature
- terminal support
- git worker integration
- whatever else people find and file issues for

## issues & contact

if something is broken, missing, or rough around the edges, please file an
issue in [chendefine/codex-web](https://github.com/chendefine/codex-web/issues).

for questions, feedback, or tailored setups, reach out to
[@chendefine](https://github.com/chendefine) at <chendefine@gmail.com>.

## credits

this repository is an independently maintained fork of
[0xcaff/codex-web](https://github.com/0xcaff/codex-web), originally created by
martin ([@0xcaff](https://github.com/0xcaff)).

## alternatives

* [davej/pocodex](https://github.com/davej/pocodex) i used this until the wheels fell off. i needed subagents
  and an inline image viewer. this didn't have them and was having a hard time
  keeping up with upstream codex updates.
* the native codex remote feature (behind a feature flag) is great for
  connecting to remote codex hosts over ssh to manage long running tasks but
  this only works if you have codex desktop on your client device. this means it
  doesn't work on mobile.
* upcoming first party mobile app from openai. `codex-web` exists and works
  today. i can't wait for the mobile app but judging by the other openai mobile
  apps, i'm a little bit skeptical about the quality of the mobile experience.
  time will tell.
