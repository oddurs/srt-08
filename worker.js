"use strict";

/*
 * Runs a user sorting program against a copy of the array and records
 * an operation tape. No DOM access here; the main thread enforces a
 * wall-clock timeout by terminating the worker.
 */

const OP_LIMIT = 2_000_000;
const PYODIDE_CDN = "https://cdn.jsdelivr.net/pyodide/v0.26.4/full/";

let pyodidePromise = null;

function makeApi(arr, events) {
  const n = arr.length;
  function idx(i, name) {
    if (!Number.isInteger(i) || i < 0 || i >= n) {
      throw new Error(`${name}: index ${i} out of range 0..${n - 1}`);
    }
  }
  function push(ev) {
    events.push(ev);
    if (events.length > OP_LIMIT) {
      throw new Error(`op limit exceeded (${OP_LIMIT.toLocaleString()} ops) — runaway loop?`);
    }
  }
  return {
    n,
    compare: (i, j) => {
      idx(i, "compare"); idx(j, "compare");
      push({ t: "c", i, j });
      return Math.sign(arr[i] - arr[j]);
    },
    swap: (i, j) => {
      idx(i, "swap"); idx(j, "swap");
      const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
      push({ t: "s", i, j });
    },
    get: (i) => {
      idx(i, "get");
      push({ t: "r", i });
      return arr[i];
    },
    set: (i, v) => {
      idx(i, "set");
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error("set: value must be a finite number");
      }
      arr[i] = v;
      push({ t: "w", i, v });
    },
  };
}

async function runPython(code, api, token) {
  if (!pyodidePromise) {
    postMessage({ type: "status", text: "LOADING PY", token });
    importScripts(PYODIDE_CDN + "pyodide.js");
    pyodidePromise = loadPyodide({ indexURL: PYODIDE_CDN });
  }
  const py = await pyodidePromise;
  const ns = py.globals.get("dict")();
  ns.set("n", api.n);
  ns.set("compare", api.compare);
  ns.set("swap", api.swap);
  ns.set("get", api.get);
  ns.set("set", api.set);
  try {
    py.runPython(code, { globals: ns });
  } finally {
    ns.destroy();
  }
}

onmessage = async (e) => {
  const { code, lang, array, token } = e.data;
  const events = [];
  const api = makeApi(array.slice(), events);
  try {
    if (lang === "python") {
      await runPython(code, api, token);
    } else {
      const fn = new Function("compare", "swap", "get", "set", "n", `"use strict";\n${code}`);
      fn(api.compare, api.swap, api.get, api.set, api.n);
    }
    postMessage({ type: "trace", events, token });
  } catch (err) {
    postMessage({ type: "error", message: err && err.message ? err.message : String(err), token });
  }
};
