import { VERSION } from "./version.js";

export const MAIN_HELP = `roor ${VERSION}: make pictures, video, audio and 3D with roor.

Sign in
  roor login [--device] [--no-browser]   sign in (--device: with a code, from any device)
  roor logout                            sign out and end this computer's connection
  roor whoami                            the account, balance and default workspace

Make
  roor image "<prompt>" [flags]          pictures
  roor video "<prompt>" [flags]          a video
  roor audio speak|sound|dub|split …     speech, sound, dubbing, stems
  roor 3d "<prompt>" -m <model> [flags]  a 3D model
  roor upscale <take|file> --to 4K       a sharper copy
  roor final <draft take> --to 1080p|4K  a draft video made final
  roor cost <kind> …                     the price of any of the above, nothing spent

Look
  roor models [--kind image|video|audio|3d|upscale]   roor model <id>
  roor voices                            voices for roor audio speak
  roor takes [--kind] [--status] [--limit]
  roor take <id> [--wait] [-o <dir>]     roor cancel <id>
  roor upload <file>...                  roor assets [--kind]
  roor workspace list | use <id> | clear
  roor mcp                               connect roor to Claude, Cursor, Codex and others

On anything that makes a take
  -o, --output <dir>   wait, then save the files there
  --async              print the take id and return at once (pictures still
                       wait up to 40 s on roor's side first)
  --dry-run            show the price only; nothing is spent
  --timeout <s>        how long to wait (default 600)
  --workspace <id>     charge a workspace's wallet
  --json               print roor's answer as JSON on stdout

Exit codes: 0 done · 1 error · 2 usage · 3 sign-in needed · 4 not enough credits
            5 take failed or refused · 6 timed out while the take still runs

Run roor <command> --help for a command's flags. ROOR_MCP_URL picks another roor server.`;

export const HELP: Record<string, string> = {
  login: `roor login [--device] [--no-browser]

Signs this computer in to your roor account. Opens roor in your browser;
approve there. --device prints an address and a code to enter on any
device (use it over SSH or on a server). --no-browser prints the address
instead of opening it.`,
  logout: `roor logout

Ends this computer's connection to roor (the sign-in stops working
everywhere it was copied) and deletes the saved sign-in.`,
  whoami: `roor whoami [--json]`,
  image: `roor image "<prompt>" [flags]

  -m, --model <id>          a model from roor models --kind image
  --size <1K|2K|4K>         a size the model sells
  --width <px> --height <px>  an exact size, where the model allows it
  --aspect <16:9>           a shape the model offers
  -n, --count <1-4>         independent takes
  --ref <file|url|id>       a reference picture (repeat for more; @image1… in the prompt)
  --transparent             a transparent background, where offered
  --set <1-15>              one request for several related pictures
  --seed <n>
  --project <id>            file it under one of your films
  plus -o, --async, --dry-run, --timeout, --workspace, --json`,
  video: `roor video "<prompt>" [flags]

  -m, --model <id>          a model from roor models --kind video
  --resolution <720p>       480p, 720p, 1080p or 4K, as the model offers
  --duration <5|auto>       seconds, or auto where the model decides
  --aspect <16:9>
  --start <file|url|id>     the first frame
  --end <file|url|id>       the last frame
  --ref <file|url|id>       a reference (repeat; @image1, @video1, @audio1 in the prompt)
  --audio / --no-audio      sound on or off, where the model makes sound
  --format <mp4|mov>
  --extend <take>           continue one of your videos
  --edit <take>             change one of your videos
  --draft                   a cheap 480p draft; make it final with roor final
  --negative "<text>"       what to keep out
  --camera-fixed  --seed <n>  --project <id>
  plus -o, --async, --dry-run, --timeout, --workspace, --json`,
  audio: `roor audio speak "<script>" [--voice <id|file>]... [--direction "<how>"] [--language en]
roor audio sound ["<what it sounds like>"] [--picture <ref>] [--video <ref>] [--length <s>]
roor audio dub <video> --to <language> [--srt <file>] [--glossary "src=dst"]... [--return-video]
roor audio split <clip> [--part speech|music|effects|other[:what]]...

Voices come from roor voices; a file or address uses your own sample.
All take -m, --format and the common flags (-o, --async, --dry-run, --timeout, --workspace, --json).`,
  "3d": `roor 3d ["<prompt>"] -m <model> [--image [front|back|left|right=]<ref>]... [flags]

  --format <glb>  --quality <q>  --detail <d>  --material <m>  --mesh-mode <m>
  --faces <n>  --texture-size <s>  --hd-texture  --keep-alpha  --t-pose  --no-texture  --seed <n>
  plus -o, --async, --dry-run, --timeout, --workspace, --json`,
  upscale: `roor upscale <take|file|url|id> [--to 4K|1080p|2x] [-m <model>] [--version <v>] [--fps <n>]
  plus -o, --async, --dry-run, --timeout, --json`,
  final: `roor final <draft take> [--to 1080p|4K] [--format mp4|mov]
  plus -o, --async, --dry-run, --timeout, --json`,
  cost: `roor cost image|video|audio|3d|upscale|final <the same arguments and flags as the command>

Prints the price and your balance. Nothing is spent.
Example: roor cost video "a red kite" --resolution 1080p --duration 5`,
  models: `roor models [--kind image|video|audio|3d|upscale] [--json]`,
  model: `roor model <id> [--json]   sizes, lengths, shapes and prices of one model`,
  voices: `roor voices [--json]`,
  takes: `roor takes [--kind image|video|audio|3d] [--status queued|running|completed|failed|cancelled] [--limit n] [--cursor c] [--json]`,
  take: `roor take <id> [--wait] [-o <dir>] [--timeout <s>] [--json]

Shows a take. --wait follows it until it is finished; -o waits and saves its files.`,
  cancel: `roor cancel <id> [--json]`,
  upload: `roor upload <file>... [--json]   adds files to your library and prints their ids`,
  assets: `roor assets [--kind image|video|audio|3d] [--limit n] [--cursor c] [--json]`,
  workspace: `roor workspace list            your workspaces and their wallets
roor workspace use <id>        charge that workspace by default
roor workspace clear           back to your own wallet`,
  mcp: `roor mcp   prints how to connect roor to Claude, ChatGPT, Cursor, Claude Code and Codex`,
};
