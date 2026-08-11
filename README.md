# SRT‑08 · Audible Sorting Unit

A sorting algorithm visualizer built as a piece of vintage bench equipment: amber CRT scope,
dot‑matrix counters, an analog VU meter, and machined dials — with every comparison and write
voiced through the Web Audio API.

**[Open the instrument →](https://oddurs.github.io/srt-08/)**

## What it does

- **Nine programs** — bubble, insertion, selection, shell, merge, quick, heap, radix (LSD base‑4),
  and your own script.
- **Audible feedback** — pitch follows element value. Five voices: sine, triangle, square, saw, and a
  synthesized piano that snaps notes to a major pentatonic scale so runs sound melodic rather than
  siren‑like.
- **Custom programs** — write a sort in **JavaScript or Python** against a small array API
  (`n`, `compare`, `swap`, `get`, `set`). Your code runs in a sandboxed Web Worker against a copy of
  the array, records an operation tape, and the scope plays that tape back at tempo. Python runs on
  Pyodide, lazy‑loaded from CDN only when selected.
- **Verification sweep** — every run ends by checking neighbors in order. A wrong result halts on the
  offending bar in red with a FAULT status and a buzzer.

## Controls

| Control | Behavior |
| --- | --- |
| Dials | Drag up/right to increase · scroll to step · shift‑drag for fine adjust · double‑click to reset |
| Latch rows | Click, or focus and use arrow keys like a rotary selector |
| Clock | 10 – 5,000 ops/s, adjustable live mid‑sort |

## Running locally

No build step and no dependencies. Open `index.html` directly, or serve the folder:

```sh
python3 -m http.server 3366
```

Guard rails on custom programs: 2,000,000‑operation cap, a 15‑second wall‑clock timeout that
terminates a hung worker, and bounds‑checked indexes.

Built with [Claude Code](https://claude.com/claude-code).
