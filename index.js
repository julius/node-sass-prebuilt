const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');

let _sasscCmd = null;
function getSassc() {
  if (_sasscCmd) return _sasscCmd;
  const cmd = process.env.SASSC_PATH || 'sassc';
  const res = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
  if (res.status === 0) { _sasscCmd = cmd; return cmd; }
  const hint = process.platform === 'darwin' ? 'brew install sassc' : 'sudo apt install sassc';
  const msg = res.error ? res.error.message : (res.stderr || res.stdout || 'sassc not found');
  const e = new Error(`sassc CLI not found. Install it first:\n  ${hint}\nDetail: ${msg}`);
  e.code = 'SASSC_NOT_FOUND';
  throw e;
}

function toStyle(s) {
  // node-sass values: nested|expanded|compact|compressed
  if (!s) return 'nested';
  const ok = new Set(['nested','expanded','compact','compressed']);
  return ok.has(s) ? s : 'nested';
}

function render(options, cb) {
  const p = (async () => {
    const {
      file,
      data,
      includePaths = [],
      outputStyle,
      sourceMap = false,
      outFile
    } = options || {};

    if (!file && typeof data !== 'string') {
      throw new Error('Provide either options.file or options.data');
    }

    const exe = getSassc();
    const args = [];
    includePaths.forEach(p => { args.push('-I', p); });
    args.push('-t', toStyle(outputStyle));

    const start = Date.now();

    if (sourceMap) {
      args.push('-m');
      const tmpDir = outFile ? null : await fsp.mkdtemp(path.join(os.tmpdir(), 'sassc-'));
      const cssPath = outFile ? outFile : path.join(tmpDir, 'out.css');

      const fullArgs = args.concat(['-o', cssPath, file ? file : '-s']);
      console.log(exe, fullArgs.join(" "));
      const child = spawn(exe, fullArgs, { stdio: ['pipe', 'inherit', 'pipe'] });

      const stdinBuf = !file ? Buffer.from(data, 'utf8') : null;
      let stderr = '';
      child.stderr.on('data', c => { stderr += String(c); });

      const done = new Promise((resolve, reject) => {
        child.on('close', async code => {
          try {
            if (code !== 0) return reject(new Error(stderr || `sassc exit ${code}`));
            const css = await fsp.readFile(cssPath);
            let map = null;
            try { map = await fsp.readFile(cssPath + '.map'); } catch (_) {}
            resolve({ css, map });
          } catch (e) { reject(e); }
          finally {
            if (!outFile && tmpDir) { try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch (_) {} }
          }
        });
      });

      if (stdinBuf) child.stdin.end(stdinBuf);
      const { css, map } = await done;

      const end = Date.now();
      return {
        css: Buffer.from(css),
        map: map ? Buffer.from(map) : null,
        stats: {
          start, end, duration: end - start,
          entry: file || 'data',
          includedFiles: file ? [file] : []
        }
      };
    } else {
      const fullArgs = args.concat([file ? file : '-s']);
      const child = spawn(exe, fullArgs, { stdio: ['pipe', 'pipe', 'pipe'] });

      const stdinBuf = !file ? Buffer.from(data, 'utf8') : null;
      let out = Buffer.alloc(0), err = '';
      child.stdout.on('data', c => { out = Buffer.concat([out, c]); });
      child.stderr.on('data', c => { err += String(c); });

      const done = new Promise((resolve, reject) => {
        child.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `sassc exit ${code}`)));
      });

      if (stdinBuf) child.stdin.end(stdinBuf);
      const css = await done;

      const end = Date.now();
      return {
        css: Buffer.from(css),
        map: null,
        stats: {
          start, end, duration: end - start,
          entry: file || 'data',
          includedFiles: file ? [file] : []
        }
      };
    }
  })();

  if (typeof cb === 'function') p.then(r => cb(null, r), e => cb(e));
  else return p; // optional promise API
}

module.exports = { render, info: "node-sass" };
